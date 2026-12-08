/* Plan 49b: which file type the bytes really are, from their first bytes (the "magic number"),
never from the name or the Content-Type the client sent. Pure, so it's unit-tested. */
import type { MEDICAL_RECORD_MIME_TYPES } from "../../models/medical-records";

export type RecordMime = (typeof MEDICAL_RECORD_MIME_TYPES)[number];

const PDF = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];

const startsWith = (bytes: Uint8Array, magic: number[]) => bytes.length >= magic.length && magic.every((b, i) => bytes[i] === b);

/** The type the bytes really are, or null when they are none of the three allowed types. */
export function detectRecordMime(bytes: Uint8Array): RecordMime | null {
  if (startsWith(bytes, PDF)) return "application/pdf";
  if (startsWith(bytes, PNG)) return "image/png";
  if (startsWith(bytes, JPEG)) return "image/jpeg";
  return null;
}
