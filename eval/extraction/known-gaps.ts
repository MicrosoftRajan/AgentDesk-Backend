/* Plans 86 and 87: where our own parser or contract differs from the labels, found when dataset 1.0.0 was first
run. The labels stay as they are. test/eval-extraction-run.test.ts requires these lists to match exactly,
so a new gap and a fixed one are both noticed.

- asks:   with a perfect model reply, the contract asks although it needn't, or asks something else. Safe.
- unsafe: when the model wrongly picks an action, the contract accepts it. Plan 87 fixed the
          ten that were listed here. The contract is connected for development since plan 93, so a new one
          keeps LOCAL_DRAFTS_CAN_BE_SENT false until it is fixed. */
export type KnownGap = { id: string; effect: "asks" | "unsafe"; what: string };

const asks = (what: string, ...ids: string[]): KnownGap[] => ids.map((id) => ({ id, effect: "asks", what }));

export const KNOWN_GAPS: readonly KnownGap[] = [
  ...asks("a corrected date or time is asked again, not understood", "en-corrected-001", "en-corrected-002", "hi-corrected-001", "hl-corrected-002", "mx-corrected-001", "mx-corrected-002"),
  ...asks("a correction without a visit word: asks for the action", "hl-corrected-001"),
  ...asks("\"quarter past\" and \"quarter to\" aren't read", "en-part_hours-002", "en-part_hours-003"),
  ...asks("dedh and dhai (1:30 and 2:30) aren't read", "hi-part_hours-004", "hl-part_hours-004"),
  ...asks("\"two days later\" isn't read as a date", "hi-hindi_datetime-011"),
  ...asks("a day of the month written as a word isn't read", "hi-number_words-006"),
  ...asks("short forms and misspellings from chat or speech-to-text aren't known", "en-informal_noisy-003", "en-informal_noisy-004", "hi-informal_noisy-002", "hi-informal_noisy-003", "hl-informal_noisy-002", "hl-informal_noisy-003"),
  ...asks("\"needs\" and \"wants an appointment\" aren't known as a booking", "en-regression-001", "hl-mixed_language-004", "mx-mixed_language-004"),
  ...asks("a time range makes it ask for the date too", "en-multiple_candidates-004"),
  ...asks("a move without a verb and with an unclear time: asks for the action", "hi-ambiguous_time-004", "hi-multiple_candidates-004"),
  ...asks("plan 94: \"book karo X ko\" isn't known as a way to book somebody, so X is offered to tap", "mx-mixed_language-007"),
  ...asks("plan 92: whoever only said something isn't taken as the patient without words such as \"her visit\"", "hl-hinglish_expressions-012"),
];
