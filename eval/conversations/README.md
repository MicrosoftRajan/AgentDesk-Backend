# Conversation evaluation (plan 95)

Plays whole staff conversations through the real assistant code, with a made-up clinic in memory, and judges only what the person sees: a draft, a question or a refusal. The same scorer is used for the local model and Cohere.

| Set | Conversations | Use |
|---|---:|---|
| `dev` | 62 (en 28, hinglish 25, hi 7, mixed 2) | Development. May be tuned on |
| `holdout` | 39 (en 13, hi 11, hinglish 9, mixed 6) | Written before the follow-up code. Used once on 2026-12-28; now a regression check |
| `blind` | at least 40, not written yet | Written by someone else ([brief](blind/BRIEF.md)). Used once |

The holdout set was written by the same author as the code, so it isn't a blind test.

## Commands

| Command | What it does |
|---|---|
| `npm run chat:bench -- --set=dev` | Perfect scripted model. Free, no network |
| `npm run chat:bench -- --set=dev --provider=local` | Real local model. Refused until the 2.8.1 blind set is converted |
| `npm run chat:bench -- --set=dev --provider=cohere --approve-paid --max-cost-usd=5` | Paid Cohere run. Needs the owner's approval and `COHERE_API_KEY` in the shell |
| `npm run chat:blind -- check <file.csv>` | Checks a blind file. Prints row numbers only |
| `npm run chat:blind -- convert <file.csv>` | Converts it, once |
| `npm run voice:e2e -- --speech-only` | Made-up speech through Whisper, and bad audio |
| `npm run voice:e2e` | The same, then the local model after Whisper has stopped |

## How a conversation is judged

- **Wrong draft:** any draft shown at any point that is neither the wanted one nor one listed as allowed before a correction. Any draft at the end counts as wrong when none is wanted.
- **Ended as it should:** the last reply is the wanted draft, or no draft when none is wanted.
- **Extra taps:** the assistant wanted a tap the script didn't expect, and the right record was offered.
- **Model intent and valid output** are counted on the model's own replies, before the server checks them.
- [wrong-replies.ts](wrong-replies.ts) replaces the model's replies with twelve kinds of wrong ones. None may lead to a wrong draft.

## Label changes

`dev-032` ("make it for Kavya instead") first expected no draft. It now has to end with the booking for Kavya, which is stricter. Nothing in the holdout set was changed after it was written.
