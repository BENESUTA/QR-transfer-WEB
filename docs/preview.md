# 検証済みの受信ファイルを開く

受信側に「SHA-256 一致」と表示されると、カメラと応答 QR の下に「プレビュー」が現れます。**送信側に完了が表示されるまで、応答 QR を送信側に見せてください。** プレビューは自動でスクロールしたり、応答 QR に重なったりしません。全画面への切り替えやスクロールで応答 QR が見えなくなった場合は、元の表示に戻してください。

「受信ファイル」の「ダウンロード」で元ファイルを保存できます。受信画面から移動したり、リセットしたりする前に保存してください。SHA-256 の一致は、受信した内容が送信元のダイジェストと一致することを示します。送信者の身元やファイルを実行したときの安全性までは保証しません。

## 対応形式と操作

| 種類 | 使い方と制限 |
| --- | --- |
| PNG、JPEG、GIF、WebP、AVIF | 寸法をピクセルで表示します。幅を表示枠に合わせた状態が 100% です。縦横比を保って拡大・縮小し、枠内をスクロールできます。「全画面」は Fullscreen API を使い、利用できない端末では画面内に広げます。 |
| MP4、WebM など | 再生時間を表示します。ブラウザのプレーヤーで再生、一時停止、シーク、音量調整、全画面表示ができます。速度は 0.5〜2 倍から選べます。 |
| MP3、WAV、OGG、M4A など | 再生時間とブラウザのプレーヤーを表示します。動画と音声はどちらも自動再生しません。音量は端末のボタンで調整する場合があります。 |
| TXT、CSV、JSON、XML、ソースコードなど | UTF-8 を基本とし、BOM 付きの UTF-16 や Shift_JIS のテキストも判別します。文字化けしたときは文字コードを変更してください。1 回に最大 64 KiB を読み込みます。「前へ」「次へ」で移動し、「表示部分をコピー」でそのページをコピーできます。クリップボードが利用できない場合は本文を選択します。 |
| PDF | 「PDF を表示」を押すと端末内で 1 ページずつ描画します。「前へ」「次へ」で移動できます。パスワードの入力、フォーム、リンク、注釈、添付ファイル、スクリプトには対応していません。 |
| その他・非対応形式 | 「ファイルの詳細」にファイル名、拡張子、申告された MIME タイプ、バイト数、SHA-256 を表示します。空ファイルや再生できないコーデックでも保存できます。 |

映像・音声の対応コーデックやプレーヤーの操作は OS とブラウザに依存します。基本的なファイル署名を確認して開くため、対応形式でも特殊なヘッダーを持つファイルなどは表示できない場合があります。自動の文字コード判別は推定です。

## データの扱い

- `src/transport.js` の `Receiver.finish` がファイル全体を検証した後、`src/app.js` が先に COMPLETE を表示し、`FilePreview.show(rx.file, rx.m)` に復元済みの Blob を渡します。未受信、欠損中、検証失敗時には表示しません。プレビューは転送プロトコルや応答処理に変更を加えません。
- 署名を確認したメディアのみを `img`、`video`、`audio` に渡します。必要に応じて `Blob.slice` で MIME タイプを指定し、ローカルの Object URL を使います。拡張子と申告された MIME タイプは補助情報です。HTML、SVG、JavaScript、XML などの内容とメタデータは `textContent` で文字として表示します。ダウンロード用の URL は `application/octet-stream` です。
- 画像は最大 32 MiB、2,400 万画素、長辺 16,384 px とし、寸法を確認できない画像は開きません。署名や寸法の読取りは通常先頭 64 KiB 以内、JPEG では最大 1 MiB です。動画・音声には `preload="metadata"` を指定します。テキストはページの開始位置を覚え、全ページのデコード結果を保持しません。
- PDF は 16 MiB 以下に限り、表示要求時にバイト配列を取得して Worker に渡します。描画先は長辺 2,800 px、約 300 万画素以内の Canvas 1 枚です。PDF 内の画像には 800 万画素の上限があります。ファイルサイズだけから描画時のメモリ消費は保証できません。極端に複雑なファイルは保存して別途確認してください。
- リセット、画面切り替え、次のプレビューで `FilePreview.clear()` がメディアの再生を止め、描画を中止し、不要な Object URL と Worker を解放します。先行する非同期読取りの結果は新しい表示に反映しません。

## PDF.js の組み込みと再現手順

[Mozilla PDF.js](https://github.com/mozilla/pdf.js) の [pdfjs-dist 6.5.438](https://www.npmjs.com/package/pdfjs-dist/v/6.5.438) を使用します。配布ライセンスは Apache-2.0 です。`vendor/LICENSE-pdfjs.txt` と各 JS 内のライセンス表示を HTML に含めます。

| 元ファイル | 配布用入力 | サイズ |
| --- | --- | ---: |
| `legacy/build/pdf.min.mjs` | `vendor/pdf-main.gz` | 155,523 B |
| `legacy/build/pdf.worker.min.mjs` | `vendor/pdf-worker.gz` | 394,466 B |

`node build.cjs` は同梱ファイルのみからビルドできます。2 ファイルの格納量は圧縮後で計 549,989 B、HTML 内の UTF-8 表現で計 1,099,978 B です。アプリの起動時には展開しません。`DecompressionStream('gzip')` と Blob モジュールの動的インポートに対応しない環境でも、ファイルの転送と保存は引き続き利用できます。

単体 HTML の `file://` でも Worker を起動できるように、Worker のエクスポートと `import.meta.url` を classic Worker 向けに変更しました。付加コーデックの動的インポートと Worker の `fetch` は無効です。変更点をスクリプトの先頭に明記しています。PDF は URL を渡さず、`getDocument({data, worker, ...})` で読み込みます。外部の補助資源取得を無効にし、ビューアーや JavaScript 実行機能を組み込まず、Canvas だけを描画します。CSP の緩和は不要です。追加の CMap、フォント、画像コーデックを必要とする文書は、文字や画像が欠ける場合があります。

同梱ファイルを再作成するときだけ、リポジトリのルートで以下を実行します。パッケージの取得時にはネットワークが必要です。GNU gzip 1.13、Python 3.12.16、zlib 1.4、npm 11.21.3 の Linux 環境で元と同一バイト列になることを確認しました。圧縮ツールのバージョンによって gzip の出力が変わる場合があります。

```sh
set -eu
mkdir -p vendor
work=$(mktemp -d)
npm pack pdfjs-dist@6.5.438 --ignore-scripts --pack-destination "$work" --silent
archive="$work/pdfjs-dist-6.5.438.tgz"
echo "7461aefcd27c4ef0dd76f9ca5760f09466eb6b3f934432670c12132e7b3d6faa  $archive" | sha256sum -c -
tar -xzf "$archive" -C "$work"
cp "$work/package/LICENSE" vendor/LICENSE-pdfjs.txt
legacy="$work/package/legacy/build"
gzip -9n < "$legacy/pdf.min.mjs" > vendor/pdf-main.gz
python3 - "$legacy/pdf.worker.min.mjs" <<'PY'
import gzip
from pathlib import Path
import sys

s = Path(sys.argv[1]).read_text(encoding="utf8")
export = "export{WorkerMessageHandler};"
assert s.endswith(export) and s.count("import.meta.url") == 2 and s.count("import(") == 1
start = s.index("import(")
end = s.index(")", start) + 1
assert "_noWasmFilename" in s[start:end]
s = s[:start] + "Promise.reject(new Error('Offline PDF engine'))" + s[end:]
s = s.replace("import.meta.url", "self.location.href").removesuffix(export)
s = """/* Modified for Lumen: classic worker, no network or external codec imports. */
'use strict';
self.fetch = () => Promise.reject(new Error('Offline PDF engine'));
""" + s
Path("vendor/pdf-worker.gz").write_bytes(gzip.compress(s.encode(), compresslevel=9, mtime=0))
PY
sha256sum vendor/pdf-*.gz vendor/LICENSE-pdfjs.txt
node build.cjs
```

照合用の SHA-256 を示します。

```text
610feb4dce8f9085e495789ac5fdeba48cf2a0a7a815ca47443c20cecf8af0f4  vendor/pdf-main.gz
d165ea7b6617b3bf5a027bfe85db39fd7ad42f3665d9f2f89d84357e6bd627cb  vendor/pdf-worker.gz
0d542e0c8804e39aa7f37eb00da5a762149dc682d7829451287e11b938e94594  vendor/LICENSE-pdfjs.txt
```

## 自動テスト

```sh
node build.cjs
python3 tests/preview.py
```

Python、Playwright、Chromium を使用します。Playwright 管理外の Chromium は `CHROMIUM=/path/to/chromium python3 tests/preview.py` で指定します。動画・音声・AVIF の試料は FFmpeg で一時変換します。Debian の標準サンプルを使用し、必要に応じて環境変数で手元のファイルに差し替えられます。

| 環境変数 | 既定の入力 |
| --- | --- |
| `LUMEN_TEST_AUDIO` | `/usr/share/sounds/freedesktop/stereo/audio-channel-front-left.oga` |
| `LUMEN_TEST_VIDEO` | `/usr/share/texlive/texmf-dist/tex/latex/mwe/example-movie.mp4` |
| `LUMEN_TEST_IMAGE` | `/usr/share/texlive/texmf-dist/tex/latex/mwe/example-image.jpg` |

試料や FFmpeg がない場合、該当項目は `SKIP` になります。全項目の再現には libvpx-vp9、libaom-av1、MP3、Vorbis、AAC のエンコーダーを備えた FFmpeg を使用してください。サンプルファイルは配布物に含めません。

Chromium 149.0.7827.0、Playwright 1.62.0、FFmpeg 7.1.6 で `dist/Lumen.html` を `file://` から開き、ブラウザの通信をオフラインに設定して次の結果を得ました。いずれも物理カメラを使用していません。

- QR 画像を生成して「QR画像を開く」と同じ入口へ入力しました。未受信時、途中、SHA-256 不一致時は表示と保存が無効でした。一致後は応答 QR を維持し、HTML と未知のバイナリの両方で保存した内容が一致しました。リセットで表示も消えました。
- プレビュー単体の試験では PNG、JPEG、GIF、WebP、AVIF の寸法、拡大・縮小、全画面と代替表示を確認しました。MP4 と WebM は VP9 を使いました。WAV、MP3、OGG、M4A を含め、自動再生なし、シーク、ミュート再生、一時停止、音量変更を確認しました。動画では再生速度も変更しました。
- UTF-8、Shift_JIS、UTF-16、CSV、JSON、XML、HTML、SVG、JavaScript の表示と、100 MiB 超の合成 Blob での部分読取り、文字境界、コピーを確認しました。コピー先はテスト用に置き換えています。巨大なテキストを QR で転送した試験ではありません。
- 2 ページの PDF で画素、ページ切り替え、OpenAction の不実行を確認しました。ZIP、未知のバイナリ、空ファイル、過大な画像寸法、過大・不正な PDF、不正な MP4、誤った MIME タイプ、途中リセット、Object URL の解放も確認しました。HTTP / HTTPS リクエストと未処理のページ例外はともに 0 件でした。
- iPhone、iPad、Android の実機、Safari、Firefox、端末固有のメディア操作、各形式の全コーデック、すべての PDF 文書の表示は未検証です。
