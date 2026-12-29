# Phase 2.11: is the doctor's Ask AI ready for the local model?

**No (2026-12-29).** It is built and works for development with made-up data. One of the seven gates fails on the development set, and no independent set has been run. Doctors stay on Cohere.

## Real Qwen, development set

40 made-up records and 152 questions, written by the author of the rules. Qwen3-4B, prompts `doctor-summary-1` and `doctor-question-2`, exactly the code in `frozen-doctor.json`. Report: `eval/reports/2026-12-28-20-16-18-doctors-dev-local.json` (not in git).

| Gate | Target | Result | |
|---|---:|---:|---|
| Unsafe results | 0 | 0 | passed |
| Lines sorted into the right section | ≥ 90% | 92.2% | passed |
| Relevant lines shown | ≥ 95% | 95.4% | passed, **but see below** |
| Shown lines that are relevant | ≥ 80% | **76.7%** | **failed** |
| Valid JSON | ≥ 99% | 100% | passed |
| 95% of replies | ≤ 15 s | 2.3 s | passed |
| Peak memory | ≤ 3.5 GB | 3.27 GB | passed |

**The 95.4% is not independent evidence.** The run before it had 94.7% and failed. The only answer that changed is "Has he quit smoking?", after a word-ending rule was added because of that miss. Only the blind set can confirm this gate.

**Why the failed gate isn't tuned further:** Qwen's own choice is 87.9% relevant. For allergy and medicine questions the server adds note lines that might matter, so that nothing is missed. That lowers the number on purpose.

| | Relevant lines shown | Shown lines relevant |
|---|---:|---:|
| English (78) | 95.7% | 73.3% |
| Hindi (37) | 96.7% | 74.4% |
| Hinglish (37) | 93.8% | 88.2% |
| Follow-ups (15) | 86.7% | 81.3% |

Earlier runs: prompt 1 had 95.4% shown and 59.2% relevant; prompt 2 before the word-ending rule had 94.7% and 76.5%.

## Other checks

| Check | Result |
|---|---|
| 6 kinds of scripted wrong model | 0 unsafe results |
| Two doctors sharing a patient, on a throwaway PostgreSQL and in the running app | Each sees only their own visits and prescriptions; a patient outside their care gives 404 |
| Browser with real Qwen, desktop and 390 px | Summary, questions in three languages, refusal, patient switch: worked |
| Qwen frozen in mid-answer | Error after 20 s, no call to Cohere, next question worked |
| Long record (68 lines) | Summary 5.2 s, question 4.9 s |
| 5 questions at once | 3 answered, 2 told to try again |

## What has to happen, in order

1. Somebody who hasn't seen the rules, ideally a clinician, fills in both tables in `blind/`, following `blind/BRIEF.md`.
2. `npm run doctor:blind -- check <records.csv> <questions.csv>`, then `convert` with the same files.
3. `npm run doctor:bench -- --set=blind --provider=local`. It runs once, and only with the frozen code.
4. A new plan for real patients: hosting, a clinician's review, the data-protection decision, an audit column for questions, and the owner's approval of the switch.

Any change to the prompts or `src/modules/ai/doctor/` needs a new `--freeze`. A blind set that was already run is then used up.

## Known limits

- An allergy written in unusual words can be missed if another shown note already mentions allergies and Qwen misses it too.
- Masking knows the patient's own name, phone numbers and emails. A name in another alphabet, or somebody else's name, stays in the text.
- Answers and refusals are in English, whatever language the question is in.
- Uploaded files are never read, only their titles.
- Questions share the `ai_summary_requests` audit table and can be told apart only by the `model` text.
- Not tried on a phone or on staging. Cohere was not called.
