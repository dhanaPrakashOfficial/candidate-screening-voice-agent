"""Generate the background office chatter used by web/js/ambience.js.

    python tools/make_babble.py          # writes web/audio/babble/NN.mp3

Each line is synthesised by Fish Audio WITHOUT a reference_id, which makes Fish
pick a different random speaker per request — exactly what a room full of other
people should sound like, and exactly what the agent's own voice must not do.
The page plays them muffled, overlapped, at varied speed and far back in a
reverb, so no single sentence is ever intelligible; it only needs to read as
"other people on other calls".

Run once; the clips are static files after that. Needs FISH_API_KEY (from the
environment or .env, same as serve.py). Costs one short synthesis per line.
"""

import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))
import serve  # noqa: E402  (reuses its .env loader and connection pool)

OUT = HERE / "web" / "audio" / "babble"

# Other agents' halves of other calls. Indian-English call-centre register,
# varied in length and energy so the overlap doesn't fall into a rhythm.
LINES = [
    "Yes sir, I'll just check that for you, one moment please.",
    "Can you hold the line for two minutes? I'm checking with my team.",
    "Okay ma'am, your request has been raised, you'll get an email by today evening.",
    "No no, that is already done from our side, you can check once.",
    "Hello? Am I audible? Yes, okay, so as I was saying...",
    "Basically the process will take three to five working days only.",
    "Just give me your registered mobile number, I'll pull up the details.",
    "Sure sure, I'll share the link on WhatsApp right now itself.",
    "Thank you for calling, have a nice day.",
    "Actually the system is a bit slow today, please bear with me.",
    "Okay, so you want to reschedule it for Monday, correct?",
    "Let me transfer this to the concerned department, kindly stay on the line.",
]


def main():
    serve.load_dotenv(HERE / ".env")
    key = os.environ.get("FISH_API_KEY")
    if not key:
        sys.exit("FISH_API_KEY is not set")
    OUT.mkdir(parents=True, exist_ok=True)

    for n, line in enumerate(LINES, start=1):
        # No reference_id on purpose — see the module docstring.
        body = {"text": line, "format": "mp3", "latency": "balanced"}
        status, audio = serve.UPSTREAM.post(
            serve.FISH_TTS_URL, json.dumps(body).encode("utf-8"),
            {"Authorization": f"Bearer {key}",
             "Content-Type": "application/json",
             "model": serve.FISH_MODEL},
            timeout=60)
        if status != 200:
            sys.exit(f"line {n}: fish audio returned {status}: "
                     f"{audio.decode('utf-8', 'replace')[:200]}")
        path = OUT / f"{n:02}.mp3"
        path.write_bytes(audio)
        print(f"{path.relative_to(HERE)}  {len(audio) // 1024} KB  {line}")

    # The page reads this to know which clips exist.
    (OUT / "index.json").write_text(
        json.dumps([f"{n:02}.mp3" for n in range(1, len(LINES) + 1)]), "utf-8")


if __name__ == "__main__":
    main()
