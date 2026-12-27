<div align="center">

# candidate-screening-voice-agent

**A lightweight voice agent for first-contact screening calls.**

Natural conversation&nbsp; ·&nbsp; low latency&nbsp; ·&nbsp; runs on an ordinary laptop

<br/>

![status](https://img.shields.io/badge/status-early-F5A623?style=flat-square)
![python](https://img.shields.io/badge/python-3.12+-3776AB?style=flat-square&logo=python&logoColor=white)
![gpu](https://img.shields.io/badge/GPU-not%20required-2EA043?style=flat-square)
![build](https://img.shields.io/badge/build%20step-none-6E7681?style=flat-square)

</div>

---

The short call a recruiter makes once an application arrives — to confirm they
have the right person, find out whether the candidate is actively looking, and
gauge whether they're interested in the role.

## The problem

First-contact screening is repetitive work. The same four or five questions,
call after call, and a fair share of them end with the candidate saying they
aren't looking right now. It still has to sound human, though — the candidate
on the other end is forming a first impression of the company.

Most voice bots handle this badly. They deliver long scripted blocks, ignore
interruptions, and leave an obvious pause before every reply. Candidates
usually work out within two sentences that nobody is there.

The common fix is to throw resources at the problem: a frontier model on every
turn, cloud speech services, GPU infrastructure behind all of it. That works,
but it makes the result expensive to run, slow to start, and impossible to hand
to anyone else without handing over a bill as well.

## What this is trying to prove

That a voice agent can sound genuinely human without any of that.

> Naturalness comes from the pipeline and the prompt, not from model size.
> A small model that answers in a few hundred milliseconds, in short pieces,
> and knows when to stop talking will feel more human than a large one that
> delivers a flawless paragraph two seconds later.

Everything below is measured against that.

## Focus

**Natural conversation.** Short pieces with room for the other person to
respond, the way real phone conversations actually move — not one long block of
speech. Handles interruptions, and tells a genuine interruption apart from a
candidate saying "yeah" while the agent is still talking.

**Low delay.** A voice call is unforgiving. Silence where a person would have
answered reads as broken, however good the answer turns out to be.

**Lightweight.** Runs on an ordinary laptop. No GPU server, no frontier model,
no build step. Speech recognition and speech output happen locally in the
browser; only the conversation itself leaves the machine.

**Adaptable.** Who is calling whom, about what, is filled in on the page before
the call — candidate, recruiter, company, role, and a short brief on each side.
Everything underneath that is text, not code: `prompts/persona.md` for how the
call is conducted, `prompts/delivery.md` for how it sounds. Pointing this at a
different kind of call means editing prose, not rewriting the system.

## Intended shape

```mermaid
flowchart LR
  mic([Microphone]) --> stt[Speech recognition]
  stt --> turn{{Turn logic}}
  turn --> proxy[Local proxy]
  proxy --> llm[LLM]
  llm --> turn
  turn --> tts[Speech output]
  tts --> spk([Speaker])
  spk -. interruption .-> mic

  style stt fill:#2EA043,stroke:none,color:#fff
  style tts fill:#2EA043,stroke:none,color:#fff
  style llm fill:#8957E5,stroke:none,color:#fff
  style proxy fill:#1F6FEB,stroke:none,color:#fff
```

Green runs in the browser, free and private. Blue never leaves the machine and
holds the API key. Only the purple box costs anything.

## Rough approach

- Browser-based to begin with. Real telephony later, if at all.
- Small local speech models instead of cloud speech services — free, private,
  and no network round trip on every turn.
- A small local server holds the API key and proxies the conversation, so the
  browser never sees it.
- An LLM carries the whole conversation. No dialogue tree, no state machine —
  it reads the transcript so far and writes the next thing a caller would say.

## Running it

The conversation needs a free Groq API key — get one at
[console.groq.com](https://console.groq.com). Set it as an environment
variable:

```
setx GROQ_API_KEY "gsk_your_key"     # Windows; reopen the terminal afterwards
```

or copy `.env.example` to `.env` and paste it there.

For a natural voice instead of the robotic built-in one, add a free
[fish.audio](https://fish.audio) key — optional, and the only other thing that
leaves the machine:

Add both to `.env`:

```
FISH_API_KEY=your_key                # then pick "Fish Audio" in the Speech dropdown
FISH_VOICE_REF_ID=reference_id       # the voice it speaks with
```

The reference_id comes from the fish.audio playground. Without one, Fish picks
a new speaker for every reply and the agent changes person mid-call, so the
readiness checks warn when it's missing.

Then:

```
python serve.py
```

It prints which of the two are configured. Open <http://localhost:8000>, run
the checks, load the model, and hold the button — or the spacebar — to talk.

No `pip install`, no build step — the server is pure standard library. Speech
recognition runs in the browser, and so does speech output unless you choose
the cloud voice. The speech model is downloaded once on first use and cached.

## Status

Early, but the whole loop runs, and it now runs as a screening call: the agent
opens, works through the questions in small pieces, and can be interrupted
mid-sentence. What's missing is the end of it — nothing decides when the call
is over, and nothing is written down afterwards. Those are next.
