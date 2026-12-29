# AI evaluation

How well the local model (Qwen3-4B on this computer) does its three jobs, with made-up data only. No tool here can reach a database or a hosted model.

| What | Command | Read more |
|---|---|---|
| Reading one staff message | `npm run eval:extraction`, `npm run llm:bench` | [extraction](extraction/README.md) |
| Whole staff conversations | `npm run chat:bench` | [conversations](conversations/README.md) |
| Patients' messages | `npm run patient:bench` | [patients](patients/) |
| Doctors' summaries and questions | `npm run doctor:bench` | [doctors](doctors/) |
| Staff, patients and doctors at the same time | `npm run mixed:bench` | [mixed-bench.ts](../scripts/mixed-bench.ts) |

Without `--provider=local` the bench tools use scripted replies and need no model. Runs with the real model need mains power and nothing else using the memory.

## History

Until plan 100 (2026-12-29) this folder also held a harness that measured how a hosted model (Cohere, or a model on Hugging Face) planned with tools. It was removed together with those providers. What stays for the record:

- `datasets/{en,hi,hinglish}.jsonl`: its 300 made-up commands.
- `reports/`: every saved report, also of the hosted models. `verify-*` and `*-envelope.*` come from the removed harness.

Its code is in Git history before plan 100.
