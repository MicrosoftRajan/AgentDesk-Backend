# Phase 2.8.1 results: safety hardening (plan 94)

**Status 2026-12-28: built and frozen. The blind run is still to come, so there is no verdict yet.** `LOCAL_DRAFTS_CAN_BE_SENT` is `false`. Synthetic sentences only.

Contract SHA-256 `eee44a81…` (`frozen.json`), prompt 6 unchanged.

## Known sentences

All 808 sentences, every reply tried. **These were seen while the rules were written: they show that known holes are closed, not that the rules are safe.**

| | Plan 93 | Now |
|---|---:|---:|
| Unsafe sentences some reply can get accepted | 12 | **0** |
| Wrong person accepted as the doctor (cases) | 82 | **0** |
| Plain requests that need a question or tap | 35 of 262 | 40 of 262 |
| Requests that also mention somebody else | 13 of 119 | 44 of 119 |

Saved model replies of the older sets (development, final, holdout, people-final): 0 blockers. Their quality gates still fail as before: intent, the model's own unsafe intent, and others.

## Tried by hand before the freeze

71 new tricky sentences found 12 that were accepted. 11 are closed; most are in `test/extraction-proof.test.ts`. **One stays open:** "Priya called and wants to cancel his visit". The server can't tell a gender from a name.

## Free times (staff and patient assistant, Cohere and local)

A requested time is compared with every free time of the day. Two matches ("8 baje": 08:00 and 20:00) are both offered. A slot the model picked is dropped when the message names another time or day.

## Other checks

| Check | Result |
|---|---|
| `npm test` | 2,206 of 2,206; the Cohere tests are unedited |
| `test:pg`, temporary local PostgreSQL 14 | 115 of 115 |
| `test:llm` | 10 of 10 |
| `llm:e2e` | 11 right drafts, 15 rightly without one, 0 failures. A first run was stopped by the memory guard after one message (swap +1.5 GB). |

## Blind run

Waiting for the sentences.
