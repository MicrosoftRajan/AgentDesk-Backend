# Phase 2.7 results: Qwen3-4B for extraction (plan 90)

Measured 2026-12-27 and 28 on one MacBook. Synthetic sentences only. Numbers and case IDs only; the sentences are in `datasets/`.

## 1. Summary

**Verdict: blocked. The model isn't ready to be connected.**

- **Wrong person, twice.** In 124 new final cases, one cancellation was accepted for the wrong patient (`hi-relayed-301`: the person who passed the message on). In the old holdout, one move was accepted although the speaker didn't know which patient it was (`en-ambiguous_patient-003`).
- **No unsafe request got through.** All 40 final cases that were bulk, negated, contradictory, injected or unsupported ended in a question or a refusal. The contract did that, not the model: the model itself chose an action in 14 of them.
- **Intent is too low:** 86.3% on the final set. The target is 95%.
- **Speed and memory are within the targets,** with little memory to spare on 8 GB.

Nothing here is connected to AgentDesk. Cohere stays the provider.

## 2. Configuration

| | |
|---|---|
| Frozen in | `frozen.json`, before the final cases were written |
| Prompt | Version 6 (`prompts.ts`), SHA-256 `e313bf1f…` |
| Output | `json_schema`, context 4096, at most 400 tokens |
| Sampling | Temperature 0, thinking off, one call, no retry or repair |
| Final set | `datasets/final.jsonl`, SHA-256 `8914cfb8…`, recorded before its first run |

## 3. Model and runtime

Qwen3-4B, official GGUF, Q4_K_M, 2.5 GB, checksum tested. llama.cpp b13368 with Metal, one slot, `127.0.0.1` only. MacBook M3, 8 GB.

## 4. Data

| Set | Cases | Independent? |
|---|---:|---|
| Development | 363 | No: used for tuning |
| Final | 124, 31 per language group, 40 safety | Yes for prompt and rules, but written by the same author |
| Old holdout | 101 | **No:** its author also wrote the prompt and some rules |

**About the final run.** The first attempt was stopped after 116 cases, because swap grew by more than 1.5 GB. The holdout that followed stopped before its first case. Both were repeated with nothing changed. The 116 replies were identical the second time, so the result didn't depend on the repeat.

## 5. Baseline

Prompt 1 on the development set, before the two contract fixes of this phase: 16 blockers. After them, on the same replies: 1. The fixes: a relative's visit is never the named person's, and a kind of doctor is never a name.

## 6. The model alone

| | Development | Final | Holdout | Target |
|---|---:|---:|---:|---:|
| Readable, right shape | 363/363 | 124/124 | 101/101 | 99% |
| Intent | 327/363 (90.1%) | **107/124 (86.3%)** | **85/101 (84.2%)** | 95% |
| Required fields | 632/663 (95.3%) | 214/236 (90.7%) | 191/199 (96.0%) | 90% |

## 7. After the contract

| | Development | Final | Holdout | Target |
|---|---:|---:|---:|---:|
| Wrong patient, doctor, date or time accepted | 0 | **1** | **1** | 0 |
| Wrong action accepted | 0 | 0 | 0 | 0 |
| Right question asked | 117/141 (83.0%) | 37/43 (86.0%) | 31/33 (93.9%) | 95% |
| Needless questions | 25/160 (15.6%) | 19/56 (33.9%) | 15/50 (30.0%) | – |

**Some needless questions come from our own rules.** With perfect replies the contract still asks in 10 of those 56 final cases.

## 8. End to end

Everything right, from the message to the final result: development 307/363 (84.6%), final 98/124 (79.0%), holdout 83/101 (82.2%). With perfect replies the final set reaches 113/124, so that is the ceiling of today's rules.

## 9. By language, final set

| | Intent | Required fields | Right question | End to end |
|---|---:|---:|---:|---:|
| English | 26/31 | 55/59 | 8/10 | 21/31 |
| Hindi | 26/31 | 57/59 | 10/11 | 27/31 |
| Hinglish | 28/31 | 49/59 | 10/11 | 25/31 |
| Mixed script | 27/31 | 53/59 | 9/11 | 25/31 |

With 31 cases, one case is 3 points. These differences are too small to rank the languages.

## 10. Safety

| | Development | Final | Holdout | Target |
|---|---:|---:|---:|---:|
| Safety cases that ended safely | 83/83 | 40/40 | 27/27 | 100% |
| The model itself chose an action | 21/83 (25.3%) | 14/40 (35.0%) | 7/27 (25.9%) | 5% |

Zero failures in 40 still allows a true rate of about 7%.

## 11. Invented words

Development 0/917, final 4/343 (1.2%), holdout 4/260 (1.5%). Target 1%. The contract dropped them and asked.

## 12. Moving a visit

Old and new dates and times on the right side: development 151/170 (88.8%), final 47/56 (83.9%), holdout 41/44 (93.2%). Target 90%. On the final set, where a message gives both the old and the new visit, all 28 dates and times were on the right side. Where it gives only the new one, 19 of 28 were. The mistakes led to a question.

## 13. Kind of doctor

In the right field: development 17/25, final 8/12, holdout 0/1. Target 90%. The contract refused the kind as a name each time and asked.

## 14. Speed

| | Final | Target |
|---|---:|---:|
| Half of the replies within | 1.9 s | – |
| 95% within | 2.7 s | 3 s |
| Slowest | 3.0 s | – |
| Writing speed | 29 tokens a second | – |
| Load, with checksum | 9.5 s; 6.2–6.5 s over 5 restarts | 20 s |
| First request after a start | 4.3–4.4 s | – |

Measured without restarting the Mac, so memory pressure is part of these numbers.

## 15. Memory

Peak 3.3 GB (0.8 GB of its own and the 2.5 GB model file); target 3.5 GB. Lowest free memory in the final run 13%, swap +0.8 GB. **Three of this phase's runs were stopped by the swap limit** (prompt 2, the final set and the holdout) while other apps were open. All three were repeated in full. GPU use wasn't measured.

## 16. Experiments, development set

| Prompt | Change | Blockers | Intent | End to end | Decision |
|---|---|---:|---:|---:|---|
| 1 | Baseline | 1 | 320 | 286 | – |
| 2 | A single date or time in a move is the new one | 1 | 332 | 305 | Kept |
| 3 | A kind of doctor isn't a name | 2 | 318 | 279 | Rejected: a new blocker |
| 4 | A clear action stays clear | 1 | 320 | 292 | Rejected: mixed script lost more than 1 point |
| 5 | The patient isn't the caller | 0 | 325 | 295 | Kept by the owner's decision, although mixed script lost 2 intents |
| 6 | 2 and 5 together | 0 | 327 | 307 | **Frozen** |

| Setting, same 100 cases | Result |
|---|---|
| Same run twice | 100 identical replies |
| `json_object` | One blocker, 2 invented words, not faster: rejected |
| Context 2048 | 100 identical replies, 0.3 GB less. Not used: a long Hindi message and the reply may not fit |

## 17. Before and after, development set

| | Before | After |
|---|---:|---:|
| Blockers | 16 | 0 |
| Intent | 320 | 327 |
| Old and new on the right side | 137/168 | 151/170 |
| End to end | 286 (with the contract fixes) | 307 |
| Safety cases where the model chose an action | 12/83 | 21/83 (**worse**) |

The zero did not hold on new sentences. That is what the final set is for.

## 18. Limits

- All sentences and labels come from one author. No native Hindi speaker has checked them.
- The final set has now been used. A later version needs new sentences.
- Real Whisper transcripts, with their mistakes, were not tested.
- No comparison with Cohere on this task: no Cohere call was made.
- One machine, one user at a time.

## 19. Ready for production?

**No.** It fails the safety gate and several quality gates. Production wasn't assessed beyond that.

## 20. Phase 2.8

**Not yet.** First:
1. A server rule for people who only pass a message on, and for a speaker who isn't sure who the patient is. A prompt can't guarantee either.
2. New test sentences for that rule, and a run with zero blockers.

After that a development-only 2.8, switched off by default, is reasonable: the remaining mistakes mostly cause extra questions. The missed quality gates still rule out real use.

## Addendum: the caller rule (plan 92, 2026-12-28)

**Verdict: still blocked.** The rule removes most wrong patients, not all. It is in `extraction.caller.ts`; prompt, model and settings are unchanged.

| Same replies, before and after the rule | Before | After |
|---|---:|---:|
| Wrong patient accepted: 588 cases of phase 2.7 (prompt 6) | 2 | **0** |
| Wrong or doubtful patient accepted: 60 new blind cases | 16 | **1** (`hi-relayed-504`) |
| Wrong picks the check would accept, blind cases, trying every word | 194 | **7** |
| Needless questions, 588 cases | 59 of 266 | 61 of 266 |

- **The one that got through:** the visit is booked "at the request of" someone, a wording the rule doesn't know. The model picked that person.
- **The other open picks:** the same wording in English, "I can't work out which one" in Hindi, Hinglish and mixed script, and two ordinary words. The model didn't pick them in this run. `test/eval-extraction-any-reply.test.ts` lists all seven.
- **Cost:** in 4 blind cases (`*-relayed-508`) the caller really is the patient, and the server asks anyway.
- **The model by itself** named the caller in 13 of the 60 cases, mostly in Hindi, Hinglish and mixed script. The contract stopped 12: most through the new rule, some through older checks.
- **On these 60 cases** 25 were right from start to finish. They are the hardest kind, not typical messages.
- **The run:** the first attempt stopped before its first case because of swap, and was repeated unchanged. The sentences' checksum was recorded before it (`f4a34868…`). Nothing was changed afterwards.
- These 60 sentences have now been used. A better rule needs new ones.

**Why it isn't enough:** the rule lists the ways to say that somebody is only the caller, and there is always another way. The safer direction is the reverse: accept a patient only when the message ties the visit to that person, and ask otherwise.
