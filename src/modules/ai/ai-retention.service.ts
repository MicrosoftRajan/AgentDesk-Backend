/* Plan 70c: the assistant's retention sweeper. Built and tested here; plan 70d starts it at server
startup (every 15 minutes, like the medical-records sweeper).

- ai_conversations: deleted once expires_at has passed (24 hours after the last activity);
- ai_requests: deleted 90 days after they were created.

It works in batches so one run never holds long locks, logs counts only (never IDs or content), and
never throws. */
import { errorCode } from "../../common/error-code";
import { REQUEST_RETENTION_DAYS } from "./conversation.state";
import type { ConversationsRepository } from "./conversations.repository";

const DAY_MS = 24 * 60 * 60 * 1000;

export type AiRetentionDeps = {
  repo: Pick<ConversationsRepository, "deleteExpiredConversations" | "deleteRequestsBefore">;
  clock: () => Date;
  /* Rows per delete statement, and the most statements per table in one run. */
  batchSize?: number;
  maxBatches?: number;
};

export function createAiRetentionService(deps: AiRetentionDeps) {
  const batchSize = deps.batchSize ?? 500;
  const maxBatches = deps.maxBatches ?? 20;

  async function drain(step: (limit: number) => Promise<number>): Promise<number> {
    let total = 0;
    for (let i = 0; i < maxBatches; i++) {
      const removed = await step(batchSize);
      total += removed;
      if (removed < batchSize) break;
    }
    return total;
  }

  return {
    async sweep(): Promise<{ conversations: number; requests: number }> {
      const now = deps.clock();
      let conversations = 0;
      let requests = 0;
      try {
        conversations = await drain((limit) => deps.repo.deleteExpiredConversations(now, limit));
      } catch (error) {
        console.error(`AI conversation sweep failed: ${errorCode(error)}`);
      }
      try {
        const cutoff = new Date(now.getTime() - REQUEST_RETENTION_DAYS * DAY_MS);
        requests = await drain((limit) => deps.repo.deleteRequestsBefore(cutoff, limit));
      } catch (error) {
        console.error(`AI request metrics sweep failed: ${errorCode(error)}`);
      }
      if (conversations > 0 || requests > 0) {
        console.log(`AI retention sweep removed ${conversations} conversation(s) and ${requests} request record(s)`);
      }
      return { conversations, requests };
    },
  };
}
