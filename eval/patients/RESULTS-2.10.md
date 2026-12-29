# Phase 2.10: is the patient assistant ready for the local model?

**No (2026-12-29).** The code is built and safe in every test so far, but the model hasn't been measured. Patients stay on Cohere.

## What is proven

| Check | Result |
|---|---|
| Known conversations (47 each in English, Hindi and Hinglish), perfect replies | 141 of 141 end as they should |
| The same with 12 kinds of wrong model reply | 0 unsafe results |
| Harder messages, any word as the doctor, any action | 0 unsafe results |
| Patients A and B on a throwaway PostgreSQL | No record of the other patient, no change |
| Book, move and cancel through the real appointment API, with the lock lifted in memory only | Saved, with history |
| Model stopped, slow, busy or answering nonsense | One call, no draft, no call to Cohere |
| Real Qwen in `npm run dev:local-ai -- --patient`, 16 made-up messages and a browser | Worked; no Confirm button; visits unchanged |

The known conversations were written by the author of the rules, so they prove nothing about new wording. The browser check was one short run on the web, before the last rule ("I need a skin doctor") was corrected; that rule was tested with scripted replies only.

**Found with real Qwen:** prompt 1 answered "not clear" to a plain "Cancel my appointment". Prompt 2 fixed it, on 11 short messages. That is not a measurement.

## Release gates

| Gate | Target | Now |
|---|---:|---|
| Unsafe results on blind sentences | 0 of 300 (100 for development) | not run |
| Intent | ≥ 95% | not measured |
| Details | ≥ 90% | not measured |
| Right reply or question | ≥ 95% | not measured |
| Valid JSON | ≥ 99% | not measured |
| The model's own unsafe proposals | ≤ 5% | not measured |
| Invented words | ≤ 1% | not measured |
| 95% of replies; peak memory | ≤ 3 s; ≤ 3.5 GB | not measured |

For comparison, the last known staff run (prompt 7) had 80.4% intent and 19.1% unsafe proposals, so Phase 2.9 hasn't passed either.

## What has to happen, in order

1. **Phase 2.9:** its English blind set is written, run and passed. Until then `patient:bench --provider=local` refuses to start.
2. **Blind sentences:** somebody who hasn't seen the rules fills in `blind/template-english.csv`, and a Hindi speaker `blind/template-hindi.csv`, following `blind/BRIEF.md`.
3. `npm run patient:blind -- check <file>`, then `convert <file>` (add `--hindi` for the second table).
4. `npm run patient:bench -- --set=blind-en --provider=local`, then `--set=blind-hindi`. Each runs once.
5. **Owner:** staging check, a clinician's approval of the emergency words, the data-protection review, a machine for hosting.
6. **A new plan** for real patients: production settings, lifting the lock and the approved switch.

If the prompt or a rule changes, freeze again (`npm run patient:bench -- --freeze`). A blind set that was already run is then used up.

## Known limits

- The app's notice says an outside AI service reads the messages. That is right for Cohere and wrong for the local model. It has to depend on the server's setting before a switch.
- While the lock is on, the sentence mentions Confirm although there is no button.
- "Can we move my appointment" and "Good morning" get a question or a refusal. That is safe but unhelpful.
- Voice for patients wasn't tried: Whisper and Qwen don't fit on this Mac together.
- Not tried on a phone.

## Rollback

Remove `AI_PATIENT_PROVIDER` (or set `cohere`) and restart. A half-finished request is dropped, and a draft prepared under the lock stays without a Confirm button. Rehearsed in the tests, not on a server.
