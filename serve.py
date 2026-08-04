"""Local server for the candidate screening voice agent.

This runs as a server rather than a plain file on disk because browsers block
microphone access and ES module imports on file:// pages. Later it also proxies
the conversation API, so the key stays on this machine and never reaches the
browser.

    python serve.py        # then open http://localhost:8000
"""

import argparse
import http.server
from functools import partial
from pathlib import Path

# Resolved from this file rather than the working directory, so the server can
# be started from anywhere.
WEB_ROOT = Path(__file__).parent / "web"


class Handler(http.server.SimpleHTTPRequestHandler):

    def end_headers(self):
        # The page is a live control surface, not a document. Serving a stale
        # copy after an edit costs more time than the caching saves.
        self.send_header("Cache-Control", "no-store")

        # Speech recognition runs as multithreaded WebAssembly, and threads
        # need SharedArrayBuffer, which browsers only expose on a
        # cross-origin-isolated page. These two headers provide that isolation.
        #
        # "credentialless" rather than "require-corp" on purpose: require-corp
        # would block the model files and the library itself, since neither CDN
        # sends a Cross-Origin-Resource-Policy header. Where it isn't supported
        # the page simply falls back to single-threaded WASM — slower, still
        # working.
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "credentialless")

        super().end_headers()


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--host", default="127.0.0.1",
                        help="bind address (default: %(default)s, so nothing "
                             "else on the network can reach this)")
    args = parser.parse_args()

    handler = partial(Handler, directory=str(WEB_ROOT))

    # Threaded because the browser opens several connections at once for the
    # page, its stylesheets and its modules; a single-threaded server turns
    # that into a stall.
    httpd = http.server.ThreadingHTTPServer((args.host, args.port), handler)
    with httpd:
        print(f"serving {WEB_ROOT}")
        print(f"http://localhost:{args.port}   (ctrl-c to stop)")
        httpd.serve_forever()


if __name__ == "__main__":
    main()
