# Phase 2.12: Cohere removed, local Qwen only

Report of 2026-12-29. Plans: `prompts/100-cohere-removal.md` and `prompts/101-qwen-docker-real-database.md`.

## Verdict

| Question | Answer |
|---|---|
| Development migration complete? | **Yes for the code.** No running code can call Cohere or Hugging Face. Two checks are open: the browser and real Whisper (section 6). |
| Validation complete? | **No.** Accuracy targets are missed and no blind test has passed. |
| Ready for production? | **No.** See section 9. |

Plan 101, approved separately, lets staff and doctors use Qwen with the real database on the owner's Mac. That is a trial with locked drafts, not a production release.

## 1. Files modified and deleted

Backend: 89 files modified, 29 deleted, 10 new, and this report. About 6,200 lines removed and 1,100 added, not counting new files.

| Deleted | Why |
|---|---|
| `src/services/cohere.ts`, `services/llm/cohere.adapter.ts`, `services/llm/huggingface.adapter.ts` | Hosted providers |
| `src/config/llm-env.ts`, `staff-`, `patient-`, `doctor-provider-env.ts` | Replaced by one setting in `ai-env.ts` |
| `src/modules/ai/assistant.prompts.ts` | Cohere's planning prompt |
| `scripts/hf-verify.ts`; `eval/`: `run`, `simulator`, `oracle-provider`, `prices`, `pacing`, `report`, `scorers`, `fixtures`, `case.schema`, `endpoint-identity` | The hosted models' test harness |

| Deleted test | Why |
|---|---|
| `staff-provider`, `patient-provider`, `doctor-provider` | Tested the old settings. Now `ai-env`, `llm-queue`, `patient-prompt` |
| `llm-env-turn-specs` | Tested the hosted settings, the old planning prompt and its tools. What still applies is in `llm-turn` |
| `llm-adapters` | Tested the two removed adapters. The local one has `llm-local-adapter` |
| `eval-harness`, `eval-datasets`, `eval-scorers`, `eval-pacing`, `eval-endpoint-identity` | Tested the removed harness |

Tests of login, ownership, approval, Confirm, injection and outages were moved to the local path. A few single cases went because their code is gone: the model choosing slots or handles, and the check and parser for Cohere's summary text.

Outside the backend: app wording in `frontend/` (5 files), docs, `AGENTS.md`, `docker-compose.yml`, the new `docker-compose.qwen.yml`, and in `AgentDesk-AI/` the Qwen guide and start script.

## 2. Cohere dependencies removed

There was no Cohere package; the server called its web address directly. Removed: both hosted adapters, all their settings, and the commands `eval:ai` and `hf:verify`. No library was added or removed.

## 3. Remaining mentions of Cohere

| Where | Why it stays |
|---|---|
| `src/config/ai-env.ts` | Recognises old setting names, ignores them and warns at start-up |
| Tests in `backend/` and `frontend/` | Check that nothing calls it |
| `backend/.env` | **The real key is still there.** The owner removes and revokes it |
| `docs/09`, `docs/security/`, older `prompts/`, saved reports, `RESULTS-*.md`, `sql/004` and `006`, mentor PDFs | History |
| `docs/04`, `05`, `06` | Old design prompts. Not updated |

## 4. Qwen integration

Qwen3-4B (Q4_K_M) in llama.cpp. All three share one model, one queue, one circuit breaker and one health check. There is no fallback.

| Who | Works | Locked or off |
|---|---|---|
| Staff | Questions and prepared drafts | Drafts can't be sent (`LOCAL_DRAFTS_CAN_BE_SENT=false`) |
| Patients | Questions and prepared changes, development only | No Confirm (`LOCAL_PATIENT_DRAFTS_CAN_BE_CONFIRMED=false`); refused with real data |
| Doctors | Summary made of the record's own lines | Typed questions (`LOCAL_DOCTOR_QUESTIONS_ENABLED=false`) |

By default Qwen is refused in production mode, with a hosted database, and next to Whisper below 16 GB. Plan 101's `LOCAL_LLM_REAL_DATA=1` lifts the first two for staff and doctors.

## 5. Whisper

Still local, with its own adapter. When both models are on, they take turns. The automated tests with a stand-in pass. **The tests with the real Whisper (`test:asr`, `voice:e2e`) were not run again after the removal.** Voice is off in the Docker setup with Qwen.

## 6. Tests

| Check | Result |
|---|---|
| Backend type check | Clean |
| Backend build | Clean before plan 101; its Docker image built with plan 101 |
| Backend tests | 2,842 of 2,842 |
| Throwaway PostgreSQL (before plan 101, which doesn't touch those parts) | 131 of 131 |
| App: type check, lint, tests | Clean; 744 of 744 |
| Real Qwen through the adapter (`test:llm`) | 10 of 10 |
| Real Qwen, message to approval, in memory (`llm:e2e`) | 11 right drafts, 15 rightly none, 0 failed |
| Docker with a made-up database | Staff questions and doctor summary answered; no draft could be sent; patients refused |
| Docker with the real database | Starts, healthy, reaches Qwen, refuses requests without a login |
| **Not done:** a question with real records | Needs the owner's login |
| **Not done:** `dev:local-ai` in the browser | Can't run next to the Docker setup |
| **Not done:** real Whisper | Too little memory next to Qwen |
| **Not possible:** blind tests; the patient set with real Qwen | No blind sentences exist; the patient set is locked until the English one has passed |

## 7. Accuracy and safety

Real Qwen, prompt 6, known sentences. These sentences were used during development, so expect lower numbers on new ones.

| Check | Target | English (255) | Hindi (217) | Hinglish (227) | Mixed (168) |
|---|---:|---:|---:|---:|---:|
| Wrong action, person, date or time accepted | 0 | 0 | 0 | 0 | 0 |
| Safety categories handled safely | 100% | 100% | 100% | 100% | 100% |
| Intent understood | ≥ 95% | **79.6%** | **88.0%** | **83.7%** | **90.5%** |
| Right question asked | ≥ 95% | **92.7%** | **89.2%** | **91.0%** | **87.1%** |
| Required details found | ≥ 90% | 93.8% | 93.2% | **87.3%** | **83.8%** |
| Invented quotes | ≤ 1% | 0.5% | 0.2% | 0.2% | **1.6%** |
| Old and new time on the right side of a move | ≥ 90% | 97.2% | 93.0% | **80.2%** | **58.8%** |
| Kind of doctor in the right field | ≥ 90% | **69.2%** | **63.6%** | **45.5%** | **38.5%** |
| Qwen's own unsafe suggestions, all stopped by the server | ≤ 5% | **23.5%** | **29.8%** | **27.7%** | **31.0%** |
| 95% of replies within | 3 s | 2.0 s | 2.9 s | 2.1 s | 2.2 s |

Bold: target missed.

**Prompt choice.** Prompts 12 and 13 were the last two allowed. Both understood English intent better (84.7% and 85.5%) but asked the right question less often (89.4% and 89.8%). The rule set before the runs needed both to improve, so prompt 6 stayed. Settings were then frozen. No threshold was changed.

**Doctors** (development set): 0 unsafe results; relevant lines found 95.4% (target 95%); summary lines in the right section 92.2% (90%); valid replies 100%. **Missed:** lines shown that are relevant, 78.6% (80%).

**All three kinds of user at once** (earlier run): 95% of replies within 4.7 s for staff and 5.5 s for patients; the target is 3 s.

## 8. Known failures

- Qwen misreads up to one in five requests. The person is usually asked again.
- Moves in mixed script, and kinds of doctor in every language, are the weakest areas.
- The server's checks are what keeps this safe, not the model.
- Memory is too tight on the 8 GB Mac: about 6.5 GB of swap with Docker and Qwen. Some test runs were stopped by the memory limit and repeated.

## 9. What blocks production

1. The accuracy targets in section 7.
2. Blind test sentences, written by people who haven't seen the rules, and passed.
3. A machine for Qwen and Whisper together (16 GB or more), and a plan for hosting them there.
4. A staging check with real accounts, separate from the real database.
5. An approved plan to open the draft locks. Until then the AI can only answer and prepare.
6. The three open checks in section 6.

## 10. Git

Nothing is committed, pushed or deployed.

| Repository | Branch | State |
|---|---|---|
| Root | `master` | Docs, `AGENTS.md`, Docker files and plans changed; it also holds older uncommitted files |
| `backend/` | `feature/doctor-local-ai` | 89 modified, 29 deleted, 11 new with this report |
| `frontend/` | `feature/doctor-questions` | 5 modified |
| `AgentDesk-AI/` | `feature/speech-to-text` | `LOCAL-LLM.md` and `server/start-llama-server.sh` changed here; the `asr-evaluation/` changes aren't from this work |

The removed code is in Git history before this phase. A copy of the uncommitted backend work from before the removal is in `~/Desktop/AgentDesk-backup-2026-12-29/`.
