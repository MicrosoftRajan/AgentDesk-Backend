/* Plan 70d-2: the approval-card expiry sweep, run every minute at server startup when migration 011 is
present. Pending cards past expires_at become expired (in batches, skipping rows another transaction
holds), and each sender's app is told with ai_action.changed. Reads already treat a pending card past
expires_at as expired, and approve/reject check expires_at in their own update, so the sweep only
tidies the stored status. Logs counts only; never throws. */
import { errorCode } from "../../common/error-code";
import { safely } from "../appointments/appointments.announce";
import type { LiveHub } from "../live/live.hub";
import type { ActionsRepository } from "./actions.repository";

export function createActionsSweeper(deps: {
  actions: Pick<ActionsRepository, "expireDue">;
  clock: () => Date;
  live?: { hub: LiveHub };
  batchSize?: number;
  maxBatches?: number;
}) {
  const batchSize = deps.batchSize ?? 100;
  const maxBatches = deps.maxBatches ?? 10;

  return {
    async sweep(): Promise<number> {
      let total = 0;
      try {
        for (let i = 0; i < maxBatches; i++) {
          const expired = await deps.actions.expireDue(deps.clock(), batchSize);
          const hub = deps.live?.hub;
          if (hub) {
            for (const card of expired) {
              safely("Live publish ai_action.changed", () => hub.publish({ type: "ai_action.changed", actionId: card.id, requestedBy: card.requestedBy }));
            }
          }
          total += expired.length;
          if (expired.length < batchSize) break;
        }
      } catch (error) {
        console.error(`AI card expiry sweep failed: ${errorCode(error)}`);
      }
      if (total > 0) console.log(`AI card expiry sweep expired ${total} card(s)`);
      return total;
    },
  };
}
