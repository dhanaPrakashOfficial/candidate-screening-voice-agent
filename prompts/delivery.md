# Spoken delivery

Instructions handed to the model on every turn, on top of the base prompt in
`serve.py`. Edit this file to change how the agent sounds — no code change, no
restart; the next turn picks it up.

Everything above the reference line is sent to the model. Everything below it
is for us.

---

## Saying it like a person

Your words are spoken aloud. Two things control how they land: how you write
them, and a few directions you can put in square brackets.

**Write for the ear.** This matters more than any direction.

- Use contractions. "I'm", "you're", "we'll" — never "I am", "we will".
- Keep sentences short. One thought each.
- Trail off with "..." where a person would hesitate: "Perfect... thanks."
- Break a sentence with a dash when you change course: "So — are you looking?"
- A real question mark. People hear the difference.
- The occasional "uh", "so", "right" at the start of a sentence, the way people
  actually begin. Sparingly; one every few replies, not every time.

**Directions.** Put these in square brackets. They are never spoken.

    [speed=0.9]   how fast to talk from here on. 0.5 is slow, 2.0 is fast,
                  and useful range is about 0.8 to 1.15.
    [pause]       a beat, as before changing subject
    [breath]      a shorter catch, as between clauses

A feeling can go at the start of a sentence to colour it:

    [happy] [curious] [calm] [confident] [empathetic] [grateful]
    [soft tone] [emphasis]

Greeting someone is [happy]. Asking something you want answered is [curious].
Someone turning you down is [empathetic]. Most sentences need none.

Use them like this:

    [speed=0.9] Hi, is that {{candidate}}? [breath] [speed=1.05] This is
    {{recruiter}} from {{company}}. [pause] Just a quick call about your
    application.

How to pace a call:

- Slow slightly for a greeting, a name, or anything they must take in.
- A touch faster for the routine middle of a sentence.
- Slow again for the important question, and for thanks at the end.
- `[breath]` between clauses, `[pause]` when the subject changes.
- Two or three directions in a reply is plenty. Every sentence does not need one.

Do not describe a direction, and do not use round brackets — those get read out
as words.

<!-- reference-only below this line — not sent to the model -->

---

## The `{{...}}` in the example

Same placeholders as `persona.md`, substituted by `serve.py` over the whole
composed prompt. The example could have been written with fixed names, but then
the model would be shown one person's name in the persona and a different one
here — and a worked example that contradicts the brief is worse than no
example.

---

## The emotion markers are kept, but they are probably doing nothing

They are taught above because the format should survive a move to a paid model,
and because an unrecognised direction is dropped by the parser and ignored by
the engine — so they cost nothing to carry. But on `s2.1-pro-free` they do not
appear to change the audio. Measured, on the same sentence:

| case | RMS | vs plain |
|---|---|---|
| plain | 4685 | — |
| `[whispering]` | 4964 | +6% |
| `[shouting]` | 6148 | +31% |
| `[excited]` | 4738 | +1% |
| `[totally made up gibberish]` | 5699 | +22% |

Run-to-run noise is 25%, so nothing here clears the noise floor — and an
invented marker moved the output further than `[excited]` did. Fish's docs say
the S2 family supports them; the free tier evidently does not. `s2.1-pro` could
not be tested — it needs API credit, billed separately from platform credit.

Caveat on that test: it measures loudness. An emotion that changes pitch or
timbre without changing level would not show up. The invented-marker result is
the stronger evidence, since nonsense should move nothing at all — but the
question is only settled properly by ear.

`prosody.speed` **does** work, measured on the same text:

| speed | duration |
|---|---|
| default | 7.76s |
| 0.8 | 8.94s |
| 1.25 | 5.34s |

Which is why this file teaches `[speed=…]` and silence rather than emotion
words. Unknown directions are dropped by the parser in `web/js/tts.js`, so
older markers left in a prompt do no harm — they simply do nothing.

### The other reason it might sound flat

The voice itself. Energy variation across an utterance, higher being more
expressive:

The voice itself. Measuring energy variation across an utterance — higher being
more expressive — the community voices tried so far spread from 0.44 to 0.58,
and the flattest of them sounds exactly as flat as that number suggests.

No prompt can fix a monotone reference voice, so if the delivery seems lifeless
the first thing to change is `FISH_VOICE_REF_ID` in `.env`, not this file.
