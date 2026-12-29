/* The names under which the server records its own reads in a request's metrics (ai_message_requests.tools). The
propose_ names are only in older rows: the model can't call anything since plan 100. */
export const TOOL_NAMES = [
  "find_patient",
  "search_doctors",
  "check_free_times",
  "list_appointments",
  "day_summary",
  "propose_booking",
  "propose_reschedule",
  "propose_cancel",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];
