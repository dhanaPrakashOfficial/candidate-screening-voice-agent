"""Local server and conversation proxy for the candidate screening voice agent.

Serves the web/ folder and proxies two APIs. The proxy is the whole reason this
is a server: the keys stay here, in the server's environment, and the browser
only ever talks to the local endpoints — it never sees a key.

    POST /api/chat     the conversation      -> Gemini      (GEMINI_API_KEY, default)
                                             or Groq        (GROQ_API_KEY)
    POST /api/tts      cloud speech output   -> Fish Audio  (FISH_API_KEY)
    GET  /api/health   which of those are configured

    python serve.py        # then open http://localhost:8000

Needs GEMINI_API_KEY in the environment (or a .env file). Free key at
https://aistudio.google.com; GROQ_API_KEY (https://console.groq.com) adds the
faster but tightly rate-limited Groq models. FISH_API_KEY is optional — without it the browser's
system voice still works; see .env.example.
"""

import argparse
import concurrent.futures
import difflib
import http.client
import http.server
import json
import os
import re
import threading
import time
import urllib.parse
from functools import partial
from pathlib import Path

HERE = Path(__file__).parent
WEB_ROOT = HERE / "web"

# Where each provider's chat endpoint is and which key it needs. Both speak the
# OpenAI chat-completions format, so one request builder serves them both.
PROVIDERS = {
    "gemini": {"url": "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
               "key": "GEMINI_API_KEY"},
    "groq": {"url": "https://api.groq.com/openai/v1/chat/completions",
             "key": "GROQ_API_KEY"},
}

# Fish Audio — cloud TTS. Needs FISH_API_KEY, and the voice it speaks with
# comes from FISH_VOICE_REF_ID (see below). The free model tier keeps demos
# cheap.
FISH_TTS_URL = "https://api.fish.audio/v1/tts"
FISH_MODEL = "s2.1-pro-free"

# The voice comes from FISH_VOICE_REF_ID — a reference_id from the fish.audio
# playground, kept in .env. It matters more than it looks: Fish invents a fresh
# speaker for every request that doesn't name one, so without it the agent
# sounds like a different person on each reply. The server says so loudly at
# startup rather than letting that go unnoticed.

# One reply is a sentence or two. A cap well above that is enough to stop a
# runaway loop turning into a long, billable synthesis request.
MAX_TTS_CHARS = 1000

# Model -> provider. The client picks from these; anything else falls back to
# the default. Gemini Flash-Lite is the default because its free tier limits
# requests, not tokens: Groq's free tier allows ~7k input tokens a minute, and
# with a ~2.3k-token system prompt on every turn a call runs out after about
# four replies. Flash-Lite measured ~1.7s median against Groq's ~0.4s, but it
# holds a whole call. "-latest" is Google's alias: the pinned 3.5 Flash-Lite
# spiked to ~9s on a third of turns in testing, the alias did not.
DEFAULT_MODEL = "gemini-flash-lite-latest"
ALLOWED_MODELS = {
    "gemini-flash-lite-latest": "gemini",
    "qwen/qwen3.8-27b": "groq",
    "openai/gpt-oss-20b": "groq",
    "openai/gpt-oss-120b": "groq",
}

# Who the agent is (persona.md) and how it should sound (delivery.md), kept in
# files so the call can be retargeted and the voice tuned without touching code.
# Everything after the sentinel in either file is reference for us; sending the
# engine's whole marker catalogue to the model only invites overacting.
PROMPTS = HERE / "prompts"
REFERENCE_SENTINEL = "<!-- reference-only below this line"

# Used only when persona.md can't be read. Without a role there is still a call
# to hold, and these rules come from the medium rather than the persona.
NO_PERSONA = (
    "You are a friendly assistant having a spoken conversation. "
    "Keep every reply to one or two short sentences. "
    "Do not use lists, markdown, or emoji — your words are read aloud."
)

# Who is calling whom, about what. persona.md carries these as {{placeholders}};
# the page sends its own values with every turn, so trying a different scenario
# means filling in the form rather than editing the prompt. These defaults are
# what the form loads with, and what fills in for any field left blank.
CALL_DEFAULTS = {
    "recruiter": "Priya",
    "company": "NovaTech",
    "role": "Backend Engineer",
    "role_brief": "Python and Postgres, some AWS. Bangalore, hybrid — three "
                  "days a week in office. The team wants someone who can join "
                  "within 30 days.",
    "candidate": "Rahul",
    "candidate_brief": "Applied last week. Around three years at a Bangalore "
                       "product startup, mostly backend Python.",
    # What the call must come away with — one item per line. The agent may not
    # wrap up while any is still open (see finish_turn). Unlike the fields
    # above, line breaks matter here, so it is parsed by checklist_items.
    "checklist": "\n".join([
        # One fact per item: "the right person AND they applied" left a plain
        # "yes, tell me" answering half of it, so the note-taker noted neither.
        "Confirmed it is the right person",
        "Whether they are actively looking right now",
        "Whether this role interests them",
        "Current organization",
        "Total experience",
        "Notice period, or earliest joining date",
        "Okay with the location and the hybrid setup",
        "Any offers in hand",
    ]),
}

# Each field is pasted into the system prompt, which is re-sent on every turn.
# A cap keeps a runaway paste from crowding out the instructions around it.
MAX_FIELD_CHARS = 400
MAX_CHECKLIST_ITEMS = 12

# How a call ends when the caller keeps being abusive: the model answers the
# first incidents itself (persona.md, "When a caller turns abusive"); this many
# and the server ends the call with the line below, whatever the model said.
# Enforced in code because a model being baited is exactly when it shouldn't
# be the one deciding whether to stay on the line.
CONDUCT_LIMIT = 3
CONDUCT_CLOSING = ("[calm] I think it's not the right time to speak like this. "
                   "[pause] Our team will be in touch with you. Thank you.")

# The other way a call gets derailed: not abuse, but a caller who won't engage
# — "I like green colour", "I love barbecues" — turn after turn. Counted as a
# streak of consecutive off-topic replies (an on-topic one resets it), handled
# in the same three steps, and ended in code at the limit.
DRIFT_LIMIT = 3
DRIFT_CLOSING = ("[calm] I think this isn't the right time to talk. [pause] "
                 "Our team will be in touch with you over mail. Thank you.")

# How the model answers. JSON, because the page needs more than the words: what
# was learned for the checklist, whether the caller was abusive, and whether
# the call is over. Lives here rather than in prompts/ because finish_turn
# parses exactly this shape — edit one, edit the other.
#
# Only the words and whether the call ends. Note-taking (what was learned, and
# whether the caller was abusive) was in here once and the model dropped it as
# soon as the conversation got going — it returned empty notes for every turn
# after the fifth, so the checklist never filled and it re-asked answered
# questions. That job is now take_notes's, on its own call.
OUTPUT_CONTRACT = """\
## How you answer

Answer with a single JSON object and nothing else:

{"say": "...", "end_call": "no"}

- "say": exactly what you say aloud, directions in square brackets included.
- "end_call": "no" while the call goes on. When your "say" is your goodbye:
  "complete" once every checklist item is answered, "declined" if they are
  not interested or not looking, "later" if it is a bad time to talk,
  "conduct" if you are ending it because of abuse.

Before you ask anything, read their latest words: they may have just answered
an item the checklist still shows as open. Never ask for something they have
already told you on this call — an item marked answered is closed.

When they ask you something instead of answering, answer it and then carry on —
but never repeat your previous question word for word. Either move to a
different open item, or come back to it in fresh words ("And your total
experience would be...?"). A recruiter who asks the identical sentence twice
sounds like a machine.
"""

# The note-taker: a second, small call made at the same time as the reply.
# Narrow on purpose — one job, a short prompt, the last few lines of the call —
# which is what makes it reliable where the combined prompt wasn't. Runs on
# Groq Qwen: the most accurate model in testing, and with a prompt this short
# Groq's token-per-minute limit isn't a problem.
NOTES_MODEL = "qwen/qwen3.8-27b"
NOTES_CONTEXT = 6  # messages of the call the note-taker sees

NOTES_PROMPT = """\
You keep notes on a recruiter's phone screening call. You never speak to
anyone; you only read the call and record facts.

The checklist:
{items}

Already noted:
{noted}

Read the end of the call below and look at the candidate's LAST message. Return
a single JSON object and nothing else:

{{"learned": {{"4": "Infosys"}}, "conduct": "ok", "on_topic": true}}

"learned" — every checklist item their last message answers, by number, with a
short note of the answer in their own terms ("2 months", "5 years", "no offers",
"in Chennai, would relocate"). An item counts even if it wasn't the question
being asked, and a short reply counts in context: "yes" to "are you actively
looking?" answers that item, and "yes, tell me" to "am I speaking with X?"
confirms the right person. If they correct an earlier answer, record the new
one. Never record a guess or a non-answer ("not sure", "will tell later") —
leave the item out. Speech recognition garbles words: if the message only
makes sense as an answer by guessing what they meant ("I just go in here
today"), it answers nothing. {{}} when their last message answers nothing.

"on_topic" — false when their last message ignores the call entirely: random
statements about unrelated things ("I like green colour", "I love
barbecues"), nonsense, or rambling that doesn't respond to the recruiter at
all. True for everything that engages with the call, however briefly: answers,
"ok"/"yes"/"hmm", questions about the role, the company or who is calling,
asking them to repeat, saying it's a bad time, or a remark alongside an answer.

"conduct" — "abusive" if their last message insults or demeans the recruiter:
name-calling ("stupid", "idiot", "useless", "dumb bot"), "shut up", slurs,
mocking on purpose. "severe" for a threat of harm or anything sexual. "ok" for
everything else, including frustration, a swear word not aimed at the
recruiter, asking if it's a bot, or saying no.

Speech recognition wrote their words, so read them charitably.
"""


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
    """The reference_id from FISH_VOICE_REF_ID, or None if none is usable.

    An "sk-" prefix means an API key was pasted in by mistake: sending that on
    as a voice fails every request, and it would reach the logs of both this
    server and Fish. Drop it rather than forward it — a dropped voice costs
    consistency, a forwarded key costs the key.
    """
    voice = (os.environ.get("FISH_VOICE_REF_ID") or "").strip()
    return None if not voice or voice.startswith("sk-") else voice


def prompt_part(name):
    """The model-facing half of prompts/<name>, or "" if it isn't readable."""
    try:
        text = (PROMPTS / name).read_text(encoding="utf-8")
    except OSError:
        return ""
    return text.split(REFERENCE_SENTINEL)[0].strip()


def call_details(sent):
    """The scenario for this turn: what the page sent, with anything missing,
    blank or not a string falling back to the default. Every key in
    CALL_DEFAULTS always comes out filled, so the prompt never ends up with a
    dangling placeholder or an empty "you are calling ."
    """
    sent = sent if isinstance(sent, dict) else {}
    details = {}
    for key, fallback in CALL_DEFAULTS.items():
        if key == "checklist":
            continue
        value = sent.get(key)
        value = " ".join(value.split()) if isinstance(value, str) else ""
        details[key] = value[:MAX_FIELD_CHARS] if value else fallback
    details["checklist"] = (checklist_items(sent.get("checklist"))
                            or checklist_items(CALL_DEFAULTS["checklist"]))
    return details


def checklist_items(text):
    """One item per non-blank line, capped in count and length. A list, not a
    string: items are referred to by number between here and the page."""
    if not isinstance(text, str):
        return []
    items = [" ".join(line.split())[:MAX_FIELD_CHARS] for line in text.splitlines()]
    return [item for item in items if item][:MAX_CHECKLIST_ITEMS]


def progress_of(sent, checklist):
    """What the page says the call has gathered so far: answers keyed by item
    number ("1".."n"), and how many abusive turns there have been. The server
    keeps no state between turns, so this arrives with every request."""
    sent = sent if isinstance(sent, dict) else {}
    learned = sent.get("learned") if isinstance(sent.get("learned"), dict) else {}
    valid = {str(n) for n in range(1, len(checklist) + 1)}
    learned = {k: str(v)[:MAX_FIELD_CHARS] for k, v in learned.items()
               if k in valid and v}
    count = lambda v: v if isinstance(v, int) and v >= 0 else 0  # noqa: E731
    return {"learned": learned, "incidents": count(sent.get("incidents")),
            "drift": count(sent.get("drift"))}


def status_block(checklist, progress):
    """The call's state as of this turn, for the model: the checklist with what
    is already answered, and any warning about the caller's conduct."""
    lines = ["## Where the call is", "", "The checklist — what you must learn "
             "before you say goodbye. Ask for open items one at a time, in "
             "whatever order fits the conversation:", ""]
    for n, item in enumerate(checklist, start=1):
        answer = progress["learned"].get(str(n))
        lines.append(f"{n}. {item} — " + (f"answered: {answer}" if answer else "OPEN"))
    open_items = [n for n in range(1, len(checklist) + 1)
                  if str(n) not in progress["learned"]]
    lines.append("")
    lines.append("Still open: " + ", ".join(map(str, open_items)) if open_items
                 else "Everything is answered — thank them and say goodbye.")
    # Which of the three steps in "When a caller turns abusive" applies if this
    # turn is abusive — stated outright, because left to count for itself the
    # model skips the generous first step and goes straight to the boundary.
    step = {
        0: "No abuse so far. If their latest words are abusive, this is the "
           "first time: be generous — let it go lightly and carry on with your "
           "next question. No boundary yet.",
        1: "They have been abusive once already. If their latest words are "
           "abusive again, set the calm boundary, once: \"I'd like to keep this "
           "professional. Shall we continue?\"",
    }.get(progress["incidents"],
          f"They have been abusive {progress['incidents']} times already and "
          "you have set a boundary. If their latest words are abusive again, "
          "the call ends.")
    lines += ["", "Conduct: " + step]

    # Same idea for a caller who won't engage. Stated per step, since left to
    # itself the model answered six off-topic remarks in a row with "That's
    # nice" and the same question.
    drift = {
        0: "If their latest words have nothing to do with the call, acknowledge "
           "them in two or three words and bring them back with your question.",
        1: "Their last reply ignored the call. If this one does too, don't "
           "just ask again: check whether now is a good time — \"Is this a good "
           "time to talk, or shall we connect later?\"",
    }.get(progress.get("drift", 0),
          f"They have ignored the call {progress.get('drift', 0)} times in a "
          "row and you have asked whether it's a good time. If they do it "
          "again, the call ends.")
    lines += ["", "Engagement: " + drift]
    return "\n".join(lines)


def system_prompt(details, progress=None):
    """The persona followed by the delivery instructions, with the scenario
    filled in, then where the call stands and the answer format.

    Read per turn rather than cached: it costs nothing next to the API call
    that follows, and it means editing either file takes effect on the next
    reply instead of on the next restart. A missing delivery file just means
    the agent speaks without directions; a missing persona falls back to a
    plain assistant, which is wrong for the product but still holds a call.
    """
    persona = prompt_part("persona.md") or NO_PERSONA
    delivery = prompt_part("delivery.md")
    prompt = f"{persona}\n\n{delivery}" if delivery else persona
    for key, value in details.items():
        if isinstance(value, str):
            prompt = prompt.replace("{{" + key + "}}", value)
    progress = progress or {"learned": {}, "incidents": 0}
    status = status_block(details["checklist"], progress)
    return f"{prompt}\n\n{status}\n\n{OUTPUT_CONTRACT}"


END_REASONS = {"no", "complete", "declined", "later", "conduct"}


def parse_turn(text):
    """The model's JSON answer as {say, learned, conduct, end_call}. A model
    that ignores the format still gets its words spoken: anything unparseable
    is taken as plain speech with nothing learned."""
    raw = text.strip()
    if raw.startswith("```"):  # fenced despite being asked not to
        raw = raw.strip("`").removeprefix("json").strip()
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        start, end = raw.find("{"), raw.rfind("}")
        try:
            data = json.loads(raw[start:end + 1]) if start >= 0 < end else None
        except json.JSONDecodeError:
            data = None
    if not isinstance(data, dict):
        return {"say": text.strip(), "learned": {}, "conduct": "ok",
                "end_call": "no", "on_topic": True}
    learned = data.get("learned") if isinstance(data.get("learned"), dict) else {}
    end_call = data.get("end_call") if data.get("end_call") in END_REASONS else "no"
    conduct = data.get("conduct") if data.get("conduct") in ("abusive", "severe") else "ok"
    return {
        "say": str(data.get("say") or "").strip(),
        "learned": {str(k): str(v).strip() for k, v in learned.items()
                    if v and not NON_ANSWER.match(str(v).strip())},
        "conduct": conduct,
        "end_call": end_call,
        # Only an explicit false counts: a note-taker that dropped the field
        # mustn't start ending calls.
        "on_topic": data.get("on_topic") is not False,
    }


# Placeholders a model writes into "learned" for an item nobody answered. One
# of these ticking an item off would let the call end with the item unknown.
SEVERE = re.compile(
    r"\b(sexy|sex with|nude|naked|horny|what are you wearing|send (me )?(pics|"
    r"photos|nudes)|i('ll| will) (kill|hurt|find) you|kill yourself)\b",
    re.IGNORECASE)

NON_ANSWER = re.compile(r"^(n/?a|none given|unknown|not (yet )?(specified|"
                        r"mentioned|provided|known|sure|given|answered)\b.*)$",
                        re.IGNORECASE)


class UpstreamError(Exception):
    """A non-2xx reply from an upstream API, with its own message kept intact —
    it usually says exactly what is wrong."""

    def __init__(self, status, detail):
        super().__init__(f"{status}: {detail}")
        self.status = status
        self.detail = detail


class Connections:
    """Keeps HTTPS connections open between turns.

    A new TLS handshake to the speech API costs around 700ms, paid on every
    single reply — the largest saving available for the least risk. Idle
    connections are pooled per host and handed back after use.

    Servers close idle keep-alives whenever they like, so a request that fails
    on a reused connection is retried once on a fresh one. Only the retry can
    be trusted to mean the upstream is genuinely unreachable.
    """

    IDLE_LIMIT = 4  # per host; a call needs one or two at a time, not many

    def __init__(self):
        self._idle = {}
        self._lock = threading.Lock()

    def _take(self, host, timeout):
        with self._lock:
            waiting = self._idle.get(host)
            if waiting:
                return waiting.pop(), True
        return http.client.HTTPSConnection(host, timeout=timeout), False

    def _give_back(self, host, connection):
        with self._lock:
            waiting = self._idle.setdefault(host, [])
            if len(waiting) < self.IDLE_LIMIT:
                waiting.append(connection)
                return
        connection.close()

    def post(self, url, body, headers, timeout=30):
        """POST and return (status, body_bytes). Raises OSError if unreachable."""
        parts = urllib.parse.urlsplit(url)
        path = parts.path + (f"?{parts.query}" if parts.query else "")

        for attempt in (1, 2):
            connection, reused = self._take(parts.netloc, timeout)
            try:
                connection.request("POST", path, body=body, headers=headers)
                response = connection.getresponse()
                payload = response.read()
                status = response.status
            except (OSError, http.client.HTTPException):
                connection.close()
                # A reused connection can be closed underneath us; that is not
                # an outage. A fresh one failing is.
                if reused and attempt == 1:
                    continue
                raise
            self._give_back(parts.netloc, connection)
            return status, payload
        raise OSError("upstream connection could not be established")


UPSTREAM = Connections()


def ask_model(provider, api_key, messages, model, system, json_mode=True):
    """Send the conversation to the model's provider and return the reply text."""
    request = {
        "model": model,
        "messages": [{"role": "system", "content": system}, *messages],
        "temperature": 0.3,   # lower = more consistent, less made-up
        "max_tokens": 400,    # the JSON wrapper costs a few dozen over the words
    }
    # JSON mode stops the model wrapping the object in prose or a code fence.
    if json_mode:
        request["response_format"] = {"type": "json_object"}
    body = json.dumps(request).encode("utf-8")

    status, payload = UPSTREAM.post(
        PROVIDERS[provider]["url"], body,
        {"Authorization": f"Bearer {api_key}",
         "Content-Type": "application/json",
         # Groq sits behind Cloudflare, which blocks the default
         # "Python-urllib/x.y" agent with a 1010 error. A normal
         # User-Agent is enough to get through.
         "User-Agent": "candidate-screening-voice-agent/0.1"})

    if status != 200:
        raise UpstreamError(status, payload.decode("utf-8", "replace")[:500])
    return json.loads(payload)["choices"][0]["message"]["content"].strip()


# When a provider is overloaded (Gemini's free tier returns 503 under load) or
# rate-limited (Groq's 429), the same turn is asked of the other provider once.
# A slower reply from the backup beats a turn that fails mid-call.
#
# Groq's limits are per model, so the reply's backup is deliberately NOT the
# note-taker's model: sharing Qwen meant the notes had used up its allowance
# by the time Gemini needed a backup, and the turn failed on both.
FALLBACK_MODEL = {"gemini": "openai/gpt-oss-20b", "groq": "gemini-flash-lite-latest"}
RETRYABLE = {429, 500, 502, 503, 504}
# Gemini's 503s are usually momentary; one quick retry on Gemini itself is
# cheaper than a switch of provider.
OVERLOAD_RETRY_SECONDS = 0.4

# Said when no provider can answer at all, so the candidate hears a person on
# a bad line rather than silence and the call can carry on.
LINE_DROP = "Sorry, the line broke for a second — could you say that again?"


def ask_once(provider, messages, model, system):
    """ask_model in JSON mode — and if the provider rejects its own output as
    invalid JSON (Groq returns 400 "Failed to generate JSON"), once more
    without it. parse_turn and parse_notes both cope with plain text."""
    key = os.environ.get(PROVIDERS[provider]["key"])
    try:
        return ask_model(provider, key, messages, model, system)
    except UpstreamError as error:
        if error.status != 400 or "json" not in error.detail.lower():
            raise
        print(f"{model} produced invalid JSON; retrying without JSON mode")
        return ask_model(provider, key, messages, model, system, json_mode=False)


def ask_with_fallback(provider, messages, model, system):
    """ask_once, retried on the other provider if this one is busy."""
    try:
        return ask_once(provider, messages, model, system)
    except (UpstreamError, OSError) as error:
        if isinstance(error, UpstreamError) and error.status not in RETRYABLE:
            raise
        if isinstance(error, UpstreamError) and error.status == 503:
            time.sleep(OVERLOAD_RETRY_SECONDS)
            try:
                return ask_once(provider, messages, model, system)
            except (UpstreamError, OSError):
                pass  # still busy — on to the other provider
        backup = FALLBACK_MODEL[provider]
        backup_provider = ALLOWED_MODELS[backup]
        if not os.environ.get(PROVIDERS[backup_provider]["key"]):
            raise
        print(f"{provider} unavailable ({str(error)[:80]}); answering with {backup}")
        return ask_once(backup_provider, messages, backup, system)


def take_notes(messages, details, progress):
    """What the candidate's latest message answered, and their conduct, as
    {"learned": {...}, "conduct": ...}. Never raises: notes failing to arrive
    must not cost the candidate their reply — it just means nothing is ticked
    off this turn."""
    checklist = details["checklist"]
    items = "\n".join(f"{n}. {item}" for n, item in enumerate(checklist, start=1))
    noted = "\n".join(f"{n}. {answer}" for n, answer in progress["learned"].items()) or "nothing yet"
    # The call as a transcript in one message: the note-taker reads it, it
    # isn't a party to it, and as alternating turns it starts answering them.
    transcript = "\n".join(
        f"{'Recruiter' if m.get('role') == 'assistant' else 'Candidate'}: {m.get('content', '')}"
        for m in messages[-NOTES_CONTEXT:] if m.get("content") != "<the call has just connected>")
    if not transcript:
        return {"learned": {}, "conduct": "ok", "on_topic": True}
    system = NOTES_PROMPT.format(items=items, noted=noted)
    try:
        raw = ask_with_fallback(ALLOWED_MODELS[NOTES_MODEL],
                                [{"role": "user", "content": transcript}],
                                NOTES_MODEL, system)
    except (UpstreamError, OSError) as error:
        print(f"note-taker failed: {str(error)[:120]}")
        return {"learned": {}, "conduct": "ok", "on_topic": True}
    notes = parse_turn(raw)  # same tolerant JSON reading; "say" is ignored
    valid = {str(n) for n in range(1, len(checklist) + 1)}
    notes["learned"] = {k: v for k, v in notes["learned"].items() if k in valid}
    return notes


def spoken(text):
    """The words alone: no directions, no punctuation, lower case."""
    text = re.sub(r"\[[^\]\n]{1,30}\]", " ", text).lower()
    return " ".join(re.findall(r"[a-z0-9']+", text))


def repeats(say, messages, lookback=3, threshold=0.8):
    """Whether say nearly matches one of the agent's last few lines."""
    new = spoken(say)
    if len(new.split()) < 4:  # "Okay.", "Got it." — short lines may recur
        return False
    recent = [m.get("content", "") for m in messages if m.get("role") == "assistant"]
    return any(difflib.SequenceMatcher(None, new, spoken(old)).ratio() >= threshold
               for old in recent[-lookback:])


def take_turn(provider, api_key, messages, model, details, progress):
    """One reply, with the two rules the model doesn't get the last word on.

    Conduct: past CONDUCT_LIMIT abusive turns the call ends with a fixed line.
    Checklist: a goodbye with items still open is sent back once, with the
    open items named — the model ending early is the commonest way a screening
    call comes back with nothing in it. If it insists, the words are kept (it
    may be answering "I have to go") but the page is told not to hang up.
    """
    def ask(extra=""):
        system = system_prompt(details, progress) + extra
        return parse_turn(ask_with_fallback(provider, messages, model, system))

    # The reply and the notes at the same time, so taking notes costs no
    # latency. The reply sees the checklist as of the previous turn; the
    # contract tells it to read their latest words for anything newer.
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        notes_future = pool.submit(take_notes, messages, details, progress)
        turn = ask()
        notes = notes_future.result()
    turn["learned"], turn["conduct"] = notes["learned"], notes["conduct"]
    turn["on_topic"] = notes["on_topic"] or bool(notes["learned"])
    # Small models file a sexual remark under ordinary rudeness. The caller's
    # own words decide that case; the pattern is narrow on purpose, since a
    # false positive here hangs up on someone.
    last = next((m.get("content", "") for m in reversed(messages)
                 if m.get("role") == "user"), "")
    if isinstance(last, str) and SEVERE.search(last):
        turn["conduct"] = "severe"
    incidents = progress["incidents"] + (turn["conduct"] != "ok")
    if turn["conduct"] == "severe" or (turn["conduct"] == "abusive"
                                       and incidents >= CONDUCT_LIMIT):
        return {**turn, "say": CONDUCT_CLOSING, "end_call": "conduct"}

    drift = 0 if turn["on_topic"] else progress["drift"] + 1
    if drift >= DRIFT_LIMIT:
        return {**turn, "say": DRIFT_CLOSING, "end_call": "later"}

    # A word-for-word repeat of something said a moment ago is the clearest
    # tell of a machine ("Dell is quite popular", twice). Asked once more.
    if repeats(turn["say"], messages):
        again = ask("\nYou just said almost exactly that a moment ago. Say "
                    "something different: new words, and if you're asking "
                    "for an item, ask in a fresh way or move to another one.")
        if again["say"]:
            turn = {**turn, "say": again["say"], "end_call": again["end_call"]}

    learned = {**progress["learned"], **turn["learned"]}
    still_open = [str(n) for n in range(1, len(details["checklist"]) + 1)
                  if str(n) not in learned]
    if turn["end_call"] == "complete" and still_open:
        retry = ask("\nYou were about to say goodbye, but checklist items "
                    f"{', '.join(still_open)} are still open. Don't end the "
                    "call: ask for the next open item instead.")
        if retry["say"]:
            turn = {**retry, "learned": turn["learned"], "conduct": turn["conduct"]}
        if turn["end_call"] == "complete":
            turn["end_call"] = "no"
    if not turn["say"]:
        turn["say"] = "Sorry, could you say that again?"
    return turn


# Every turn, appended to logs/turns-YYYY-MM-DD.jsonl: what the candidate said
# (as transcribed), what the agent answered, and what was ticked off. The page's
# system log dies with the tab; this is how a bad call gets diagnosed after the
# fact. Local only, and gitignored — it holds what candidates said.
LOGS = HERE / "logs"
_log_lock = threading.Lock()


def log_turn(model, messages, progress, turn, started):
    last = messages[-1] if messages and isinstance(messages[-1], dict) else {}
    entry = {
        "at": time.strftime("%H:%M:%S"),
        "ms": round((time.perf_counter() - started) * 1000),
        "model": model,
        "turn": len(messages),
        "candidate": last.get("content") if last.get("role") == "user" else None,
        **({"had": progress["learned"], "incidents": progress["incidents"]}
           if progress else {}),
        **turn,
    }
    try:
        LOGS.mkdir(exist_ok=True)
        with _log_lock, open(LOGS / f"turns-{time.strftime('%Y-%m-%d')}.jsonl",
                             "a", encoding="utf-8") as f:
            f.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except OSError as error:
        print(f"could not write the turn log: {error}")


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
        if self.path == "/api/call":
            # What the form loads with. Served rather than written into the
            # page so the defaults live in one place, next to the prompt they
            # fill in.
            self.reply_json(CALL_DEFAULTS)
        elif self.path == "/api/health":
            # Which keys the server actually has, so the page can say so during
            # its checks instead of failing halfway through a call. Reports
            # presence only — a key is never sent to the browser.
            self.reply_json({
                "ok": True,
                "chat": any(os.environ.get(p["key"]) for p in PROVIDERS.values()),
                "tts": bool(os.environ.get("FISH_API_KEY")),
                "voice": bool(fish_voice()),
            })
        else:
            super().do_GET()

    def handle_chat(self):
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
        provider = ALLOWED_MODELS[model]
        key_name = PROVIDERS[provider]["key"]
        api_key = os.environ.get(key_name)
        if not api_key:
            self.reply_json({"error": f"{key_name} is not set on the server"}, 503)
            return

        started = time.perf_counter()
        try:
            details = call_details(payload.get("call"))
            progress = progress_of(payload.get("progress"), details["checklist"])
            turn = take_turn(provider, api_key, messages, model, details, progress)
            log_turn(model, messages, progress, turn, started)
            # "reply" stays the spoken text, so the page's contract only grows.
            self.reply_json({"reply": turn["say"], "learned": turn["learned"],
                             "conduct": turn["conduct"], "end_call": turn["end_call"],
                             "on_topic": turn.get("on_topic", True)})
        except (UpstreamError, OSError) as error:
            # Every provider failed, backups included. Rather than an error and
            # dead air, the agent asks them to repeat — what a person on a bad
            # line would do — and the call carries on. The real error goes to
            # the log and the console.
            print(f"turn failed on every provider: {str(error)[:200]}")
            log_turn(model, messages, None, {"error": str(error)[:300]}, started)
            self.reply_json({"reply": LINE_DROP, "learned": {}, "conduct": "ok",
                             "end_call": "no", "degraded": True})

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
        body = {"text": text, "format": "mp3", "latency": "balanced"}
        # Sending a reference_id is what keeps the voice the same from one
        # reply to the next. Without one Fish picks a new speaker each time.
        voice = fish_voice()
        if voice:
            body["reference_id"] = voice

        # Pace for this fragment, set by a [speed=...] direction in the reply.
        # Clamped to what the API accepts, so a hallucinated number can't turn
        # into a 400 halfway through a sentence.
        speed = payload.get("speed")
        if isinstance(speed, (int, float)):
            body["prosody"] = {"speed": max(0.5, min(2.0, float(speed)))}

        try:
            status, audio = UPSTREAM.post(
                FISH_TTS_URL, json.dumps(body).encode("utf-8"),
                {"Authorization": f"Bearer {api_key}",
                 "Content-Type": "application/json",
                 "model": FISH_MODEL})
        except OSError as error:
            self.reply_json({"error": f"could not reach fish audio: {error}"}, 502)
            return

        if status != 200:
            detail = audio.decode("utf-8", "replace")[:500]
            self.reply_json({"error": f"fish audio returned {status}: {detail}"}, 502)
            return

        self.send_response(200)
        self.send_header("Content-Type", "audio/mpeg")
        self.send_header("Content-Length", str(len(audio)))
        self.end_headers()
        self.wfile.write(audio)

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
    for name, provider in PROVIDERS.items():
        state = "on" if os.environ.get(provider["key"]) else f"off (no {provider['key']})"
        print(f"brain {name}: {state}")
    default_key = PROVIDERS[ALLOWED_MODELS[DEFAULT_MODEL]]["key"]
    if not os.environ.get(default_key):
        print(f"WARNING: {default_key} is not set — the default model "
              f"({DEFAULT_MODEL}) will not work.")
        print(f'  Set it with:  setx {default_key} "..."   (then reopen the terminal)')
        print("  or add it to .env.")

    if (os.environ.get("FISH_VOICE_REF_ID") or "").strip().startswith("sk-"):
        print("WARNING: FISH_VOICE_REF_ID looks like an API key, not a voice —")
        print("  ignoring it. The key belongs in FISH_API_KEY; this one takes a")
        print("  reference_id from the fish.audio playground.")

    if os.environ.get("FISH_API_KEY"):
        voice = fish_voice()
        if voice:
            print(f"cloud voice: Fish Audio {FISH_MODEL}, voice {voice}")
        else:
            print(f"cloud voice: Fish Audio {FISH_MODEL}, NO VOICE PINNED")
            print("  Every reply will be spoken by a different, randomly chosen")
            print("  speaker. Pick a voice in the fish.audio playground and put")
            print("  its reference_id in .env as FISH_VOICE_REF_ID.")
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
