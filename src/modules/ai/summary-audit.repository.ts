import { eq } from "drizzle-orm";
import type { Database } from "../../config/database";
import { aiSummaryRequests, type AiSummaryStatus } from "../../models";

/* Plan 39e: one audit row per summary request (sql/006). No summary text, notes or visit details. */
export interface SummaryAuditRepository {
  /* Inserted after authorization passes, before the model is asked. Returns the row id. */
  start(entry: { requestedBy: string; patientId: string; model: string }): Promise<string>;
  /* Records the outcome. */
  finish(id: string, status: Exclude<AiSummaryStatus, "requested">, at: Date): Promise<void>;
}

export function createDrizzleSummaryAuditRepository(db: Database["db"]): SummaryAuditRepository {
  return {
    async start(entry) {
      const [row] = await db
        .insert(aiSummaryRequests)
        .values({ requestedBy: entry.requestedBy, patientId: entry.patientId, model: entry.model })
        .returning({ id: aiSummaryRequests.id });
      if (!row) throw new Error("Audit row was not created");
      return row.id;
    },
    async finish(id, status, at) {
      await db.update(aiSummaryRequests).set({ status, completedAt: at }).where(eq(aiSummaryRequests.id, id));
    },
  };
}
