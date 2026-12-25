#!/usr/bin/env python3
"""Serve Lumen only on this computer. No transfer data is sent to this process."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit
import argparse
import webbrowser

ROOT = Path(__file__).resolve().parent / 'dist'
FILES = {'index.html': 'text/html; charset=utf-8', 'sw.js': 'text/javascript; charset=utf-8',
         'manifest.webmanifest': 'application/manifest+json', 'icon.svg': 'image/svg+xml',
         'Lumen.html': 'text/html; charset=utf-8'}


class Local(BaseHTTPRequestHandler):
    def do_GET(self):
        name = urlsplit(self.path).path[1:] or 'index.html'
        if name not in FILES:
            self.send_error(404)
            return
        data = (ROOT / name).read_bytes()
        self.send_response(200)
        self.send_header('Content-Type', FILES[name])
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-cache')
        self.send_header('Permissions-Policy', 'camera=(self), microphone=(self)')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'DENY')
        self.end_headers()
        self.wfile.write(data)


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--port', type=int, default=8765)
    cli.add_argument('--no-open', action='store_true')
    args = cli.parse_args()
    with ThreadingHTTPServer(('127.0.0.1', args.port), Local) as server:
        url = f'http://127.0.0.1:{server.server_port}/'
        print(f'Lumen  {url}  (Ctrl+C to stop)', flush=True)
        if not args.no_open:
            webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
