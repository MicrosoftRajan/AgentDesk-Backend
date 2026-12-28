/* Plan 99: takes the patient's own name, phone numbers and emails out of free text (medical notes, visit
reasons, questions) before any model sees it, Cohere included. The doctor always sees the original.

Known limit: a name written in the other alphabet, misspelled, or belonging to somebody else stays. */
export type Personal = { fullName: string; phone: string; email: string | null };

export const REMOVED = "[removed]";

const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/gu;
/* Indian mobile numbers, with or without +91, and anything written as +<country code> and digits. */
const PHONE = /(?<![\d.])(?:\+\d(?:[\s-]?\d){8,14}|(?:91[\s-]?|0)?[6-9]\d{4}[\s-]?\d{5})(?!\d)/g;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const word = (body: string, flags: string) => new RegExp(`(?<![\\p{L}\\p{M}])(?:${body})(?![\\p{L}\\p{M}])`, flags);

export function maskPersonal(text: string, who: Personal): string {
  let out = text.replace(EMAIL, REMOVED);
  const digits = who.phone.replace(/\D/g, "").slice(-10);
  if (digits.length >= 7) out = out.replace(new RegExp(`(?<!\\d)(?:\\+?\\d{1,3}[\\s-]?)?${[...digits].join("[\\s-]?")}(?!\\d)`, "g"), REMOVED);
  out = out.replace(PHONE, REMOVED);
  const parts = who.fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length > 0) out = out.replace(word(parts.map(escape).join("\\s+"), "giu"), REMOVED);
  /* A single part of the name only as a name is written, so an ordinary word in small letters stays. */
  for (const part of parts) if ([...part].length >= 3) out = out.replace(word(escape(part), "gu"), REMOVED);
  return out;
}
