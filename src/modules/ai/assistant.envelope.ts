/* The tasks the assistant knows and the languages it answers in. (Until plan 100 this file also held the hosted
model's reply format, hence its name.) */
export const INTENTS = [
  "BOOK_APPOINTMENT",
  "RESCHEDULE_APPOINTMENT",
  "CANCEL_APPOINTMENT",
  "FIND_DOCTOR",
  "CHECK_AVAILABILITY",
  "LIST_APPOINTMENTS",
  "DAY_SUMMARY",
  "OUT_OF_SCOPE",
] as const;
export type Intent = (typeof INTENTS)[number];

export const LANGUAGES = ["en", "hi", "hinglish"] as const;
export type Language = (typeof LANGUAGES)[number];
