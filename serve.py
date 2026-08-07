"""Local server and conversation proxy for the candidate screening voice agent.

Serves the web/ folder and proxies POST /api/chat to Groq. The proxy is the
whole reason this is a server: the key stays here, in the server's environment,
and the browser only ever talks to /api/chat — it never sees the key.

    python serve.py        # then open http://localhost:8000

Needs GROQ_API_KEY in the environment (or a .env file). Free key at
https://console.groq.com.
"""

import argparse
import http.server
import json
import os
import urllib.error
import urllib.request
from functools import partial
from pathlib import Path

HERE = Path(__file__).parent
WEB_ROOT = HERE / "web"

GROQ_URL = "https://api.groq.com/openai/v1/chat/completions"

# The fastest Groq model — a fast plausible reply beats a slow perfect one on a
# call. The client picks from these; anything else falls back to the default.
DEFAULT_MODEL = "llama-3.1-8b-instant"
ALLOWED_MODELS = {
    "llama-3.1-8b-instant",
    "llama-3.3-70b-versatile",
    "openai/gpt-oss-20b",
    "qwen/qwen3.6-27b",
}

# No persona yet — just conversation. The rules are only practical: replies are
# read aloud, so keep them short and free of markdown.
SYSTEM_PROMPT = (
    "You are a friendly assistant having a spoken conversation. "
    "Keep every reply to one or two short sentences. "
    "Do not use lists, markdown, or emoji — your words are read aloud."
)


def load_dotenv(path):
    """Load .env into the environment without overriding existing variables, so
    a real env var (e.g. one set with setx) always wins over the file."""
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


def ask_groq(api_key, messages, model):
    """Send the conversation to Groq and return the reply text."""
    body = json.dumps({
        "model": model,
        "messages": [{"role": "system", "content": SYSTEM_PROMPT}, *messages],
        "temperature": 0.3,   # lower = more consistent, less made-up
        "max_tokens": 300,
    }).encode("utf-8")

    request = urllib.request.Request(
        GROQ_URL,
        data=body,
        headers={"Authorization": f"Bearer {api_key}",
                 "Content-Type": "application/json",
                 # Groq sits behind Cloudflare, which blocks the default
                 # "Python-urllib/x.y" agent with a 1010 error. A normal
                 # User-Agent is enough to get through.
                 "User-Agent": "candidate-screening-voice-agent/0.1"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        data = json.loads(response.read())
    return data["choices"][0]["message"]["content"].strip()


class Handler(http.server.SimpleHTTPRequestHandler):

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        # Cross-origin isolation, so multithreaded WASM can use SharedArrayBuffer.
        # "credentialless" rather than "require-corp" so the CDN files aren't
        # blocked; unsupported browsers fall back to single-threaded WASM.
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "credentialless")
        super().end_headers()

    def do_POST(self):
        if self.path != "/api/chat":
            self.send_error(404)
            return
        self.handle_chat()

    def handle_chat(self):
        api_key = os.environ.get("GROQ_API_KEY")
        if not api_key:
            self.reply_json({"error": "GROQ_API_KEY is not set on the server"}, 503)
            return

        try:
            length = int(self.headers.get("Content-Length", 0))
            payload = json.loads(self.rfile.read(length) or b"{}")
            messages = payload.get("messages")
        except (ValueError, json.JSONDecodeError):
            self.reply_json({"error": "request body was not valid JSON"}, 400)
            return

        if not messages:
            self.reply_json({"error": "no messages provided"}, 400)
            return

        # Only honour models on the allowlist; anything else uses the default,
        # so the client can't send an arbitrary model string.
        model = payload.get("model")
        if model not in ALLOWED_MODELS:
            model = DEFAULT_MODEL

        try:
            self.reply_json({"reply": ask_groq(api_key, messages, model)})
        except urllib.error.HTTPError as error:
            # Pass Groq's own error through — usually it says exactly what is
            # wrong (bad model name, rate limit, malformed request).
            detail = error.read().decode("utf-8", "replace")[:500]
            self.reply_json({"error": f"groq returned {error.code}: {detail}"}, 502)
        except urllib.error.URLError as error:
            self.reply_json({"error": f"could not reach groq: {error.reason}"}, 502)

    def reply_json(self, obj, status=200):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--host", default="127.0.0.1",
                        help="bind address (default: %(default)s, so nothing "
                             "else on the network can reach this)")
    args = parser.parse_args()

    load_dotenv(HERE / ".env")
    if not os.environ.get("GROQ_API_KEY"):
        print("WARNING: GROQ_API_KEY is not set — the conversation will not work.")
        print('  Set it with:  setx GROQ_API_KEY "gsk_..."   (then reopen the terminal)')
        print("  or copy .env.example to .env and add your key.")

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
