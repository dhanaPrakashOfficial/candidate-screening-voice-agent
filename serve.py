"""Local server and conversation proxy for the candidate screening voice agent.

Serves the web/ folder and proxies two APIs. The proxy is the whole reason this
is a server: the keys stay here, in the server's environment, and the browser
only ever talks to the local endpoints — it never sees a key.

    POST /api/chat     the conversation      -> Groq        (GROQ_API_KEY)
    POST /api/tts      cloud speech output   -> Fish Audio  (FISH_API_KEY)
    GET  /api/health   which of those are configured

    python serve.py        # then open http://localhost:8000

Needs GROQ_API_KEY in the environment (or a .env file). Free key at
https://console.groq.com. FISH_API_KEY is optional — without it the browser's
system voice still works; see .env.example.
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

# Fish Audio — cloud TTS. Needs FISH_API_KEY; a specific voice can be pinned
# with FISH_VOICE (a reference_id from the fish.audio playground), else the
# service's default voice is used. The free model tier keeps demos cheap.
FISH_TTS_URL = "https://api.fish.audio/v1/tts"
FISH_MODEL = "s2.1-pro-free"

# Fish invents a fresh speaker for every request that doesn't name one, so an
# unpinned agent sounds like a different person on each reply — and on each
# resumed reply after an interruption. Pinning a reference_id keeps one voice
# for the whole call. FISH_VOICE overrides this.
DEFAULT_FISH_VOICE = "ca1c77bf09ee4497ac5cd97c5db1f6d5"  # "Indian", en

# One reply is a sentence or two. A cap well above that is enough to stop a
# runaway loop turning into a long, billable synthesis request.
MAX_TTS_CHARS = 1000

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


def fish_voice():
    """The reference_id to speak with — FISH_VOICE, else the pinned default.

    Never returns None: a request without a voice gets a random speaker, which
    is exactly what the pin exists to prevent.

    A reference_id is an opaque id from the fish.audio playground. An "sk-"
    prefix means an API key was pasted into FISH_VOICE by mistake: sending that
    on as a voice fails every request, and it would reach the logs of both this
    server and Fish. Drop it rather than forward it.
    """
    voice = (os.environ.get("FISH_VOICE") or "").strip()
    return DEFAULT_FISH_VOICE if not voice or voice.startswith("sk-") else voice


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
        if self.path == "/api/chat":
            self.handle_chat()
        elif self.path == "/api/tts":
            self.handle_tts()
        else:
            self.send_error(404)

    def do_GET(self):
        if self.path == "/api/health":
            # Which keys the server actually has, so the page can say so during
            # its checks instead of failing halfway through a call. Reports
            # presence only — a key is never sent to the browser.
            self.reply_json({
                "ok": True,
                "chat": bool(os.environ.get("GROQ_API_KEY")),
                "tts": bool(os.environ.get("FISH_API_KEY")),
            })
        else:
            super().do_GET()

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

    def handle_tts(self):
        api_key = os.environ.get("FISH_API_KEY")
        if not api_key:
            self.reply_json({"error": "FISH_API_KEY is not set on the server"}, 503)
            return

        try:
            length = int(self.headers.get("Content-Length", 0))
            payload = json.loads(self.rfile.read(length) or b"{}")
            text = (payload.get("text") or "").strip()
        except (ValueError, json.JSONDecodeError):
            self.reply_json({"error": "request body was not valid JSON"}, 400)
            return

        if not text:
            self.reply_json({"error": "no text provided"}, 400)
            return
        if len(text) > MAX_TTS_CHARS:
            self.reply_json({"error": f"text is longer than {MAX_TTS_CHARS} "
                                      "characters"}, 400)
            return

        # "balanced" starts generating sooner than the default "normal" at a
        # cost in quality small enough not to hear on a phone call.
        # reference_id is always sent — that is what keeps the voice the same
        # from one reply to the next.
        body = {"text": text, "format": "mp3", "latency": "balanced",
                "reference_id": fish_voice()}

        request = urllib.request.Request(
            FISH_TTS_URL,
            data=json.dumps(body).encode("utf-8"),
            headers={"Authorization": f"Bearer {api_key}",
                     "Content-Type": "application/json",
                     "model": FISH_MODEL},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                audio = response.read()
            self.send_response(200)
            self.send_header("Content-Type", "audio/mpeg")
            self.send_header("Content-Length", str(len(audio)))
            self.end_headers()
            self.wfile.write(audio)
        except urllib.error.HTTPError as error:
            detail = error.read().decode("utf-8", "replace")[:500]
            self.reply_json({"error": f"fish audio returned {error.code}: {detail}"}, 502)
        except urllib.error.URLError as error:
            self.reply_json({"error": f"could not reach fish audio: {error.reason}"}, 502)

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

    if (os.environ.get("FISH_VOICE") or "").strip().startswith("sk-"):
        print("WARNING: FISH_VOICE looks like an API key, not a voice — ignoring it.")
        print("  The key belongs in FISH_API_KEY; FISH_VOICE takes a reference_id")
        print("  from the fish.audio playground. Clear it with:  setx FISH_VOICE \"\"")

    if os.environ.get("FISH_API_KEY"):
        voice = fish_voice()
        source = "pinned" if voice == DEFAULT_FISH_VOICE else "from FISH_VOICE"
        print(f"cloud voice: Fish Audio {FISH_MODEL}, voice {voice} ({source})")
    else:
        print("cloud voice: off (no FISH_API_KEY) — the system voice still works.")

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
