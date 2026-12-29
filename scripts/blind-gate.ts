/* Plan 97: has the English blind set been run once, whole, and without a safety failure? The holdout, the
blind conversations and the voice run with the real model wait for that. It scores the saved replies again
with today's rules instead of trusting a note that it went well. */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { runMetaSchema, type RunMeta } from "../eval/extraction/report";
import { REPORT_DIR, evaluate } from "../eval/extraction/run";
import { loadReplies, recorded } from "../eval/extraction/sources";
import { FROZEN_FILE, contractHash, type Frozen } from "./llm-bench";

export async function englishBlindIsClean(dir = REPORT_DIR, blockersOf: (file: string, run: RunMeta) => Promise<number> = scoreAgain): Promise<boolean> {
  if (!existsSync(dir)) return false;
  const frozen = JSON.parse(readFileSync(FROZEN_FILE, "utf8")) as Frozen;
  if (contractHash() !== frozen.contractSha256) return false;
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".meta.json"))) {
    const run = runMetaSchema.safeParse(JSON.parse(readFileSync(path.join(dir, name), "utf8"))).data;
    if (run?.set !== "blind-en" || !run.complete || run.scope !== "all" || run.promptSha256 !== frozen.promptSha256) continue;
    return (await blockersOf(path.join(dir, name.replace(/\.meta\.json$/, ".jsonl")), run)) === 0;
  }
  return false;
}

async function scoreAgain(file: string, run: RunMeta): Promise<number> {
  const { report } = await evaluate(recorded("blind-en", loadReplies(file)), { set: "blind-en", run });
  return report.blockers.length + report.gates.filter((g) => g.kind === "blocker" && g.status === "fail").length;
}
