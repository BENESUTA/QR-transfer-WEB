// Lumen's worker owns the WASM instance, its scratch storage and scanner.
// Input is either an 8-bit grey frame, or sampled bits in module order.
#include "quirc_internal.h"
#include <stddef.h>

// Reserve fixed scanner state and one grow-only area, reused across ROI sizes.
_Static_assert(!QUIRC_PIXEL_ALIAS_IMAGE, "16-bit region plane required");
static struct quirc scanner;
static struct quirc_flood_fill_vars flood[8192];
extern unsigned char __heap_base;
static struct quirc_code code;
static struct quirc_data result;


#define API(name) __attribute__((export_name(#name)))
API(input) uint8_t *input(int w, int h) {
    if (w < 1 || h < 1 || w > 8192 || h > 8192 || w * h > 16777216)
        return NULL;
    uintptr_t end = (uintptr_t)&__heap_base + w * h * (1 + sizeof(quirc_pixel_t));
    size_t pages = (end + 65535) >> 16;
    size_t have = __builtin_wasm_memory_size(0);
    if (pages > have && __builtin_wasm_memory_grow(0, pages - have) == (size_t)-1)
        return NULL;
    scanner.w = w;
    scanner.h = h;
    scanner.pixels = (quirc_pixel_t *)&__heap_base;
    scanner.image = (uint8_t *)(scanner.pixels + w * h);
    scanner.num_flood_fill_vars = h;
    scanner.flood_fill_vars = flood;
    return quirc_begin(&scanner, NULL, NULL);
}

API(grid) uint8_t *grid(void) { return code.cell_bitmap; }
API(payload) uint8_t *payload(void) { return result.payload; }
API(corners) struct quirc_point *corners(void) { return code.corners; }
API(version) int version(void) { return result.version; }

API(decode) int decode(int version) {
    if (version < 1 || version > 40)
        return 0;
    code.size = 17 + 4 * version;
    if (quirc_decode(&code, &result) != QUIRC_SUCCESS ||
        result.data_type != QUIRC_DATA_TYPE_BYTE)
        return 0;
    return result.payload_len;
}

API(scan) int scan(void) {
    if (!scanner.w) return 0;
    quirc_end(&scanner);
    for (int i = 0; i < scanner.num_grids; ++i) {
        quirc_extract(&scanner, i, &code);
        if ((code.size - 17) % 4) continue;
        int len = decode((code.size - 17) / 4);
        if (len) return len;
    }
    return 0;
}
