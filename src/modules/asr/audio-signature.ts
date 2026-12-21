/* Plan 79, Stage 4: which audio container the upload really is, from its first bytes (the "magic number"),
never from a file name. Pure, so it's unit-tested. The same idea as plan 49b's file-signature.ts.

The client's Content-Type and the bytes must agree:
- a Content-Type outside the list below → unsupported type (415);
- a listed Content-Type whose bytes are another container, or none we know → mismatch. */

export type AudioKind = "wav" | "mp4" | "webm" | "ogg";

/** Accepted Content-Types (parameters such as `;codecs=opus` are ignored). */
export const AUDIO_CONTENT_TYPES: Readonly<Record<string, AudioKind>> = {
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/vnd.wave": "wav",
  "audio/mp4": "mp4",
  "audio/m4a": "mp4",
  "audio/x-m4a": "mp4",
  "audio/webm": "webm",
  "audio/ogg": "ogg",
};

/** The FFmpeg demuxer each kind is forced to, so FFmpeg never guesses the format from the bytes. */
export const FFMPEG_DEMUXER: Readonly<Record<AudioKind, string>> = {
  wav: "wav",
  mp4: "mov",
  webm: "matroska",
  ogg: "ogg",
};

const ascii = (bytes: Uint8Array, at: number, text: string) =>
  bytes.length >= at + text.length && [...text].every((ch, i) => bytes[at + i] === ch.charCodeAt(0));

/** The container the bytes really are, or null when they are none of the four. */
export function detectAudioKind(bytes: Uint8Array): AudioKind | null {
  if (ascii(bytes, 0, "RIFF") && ascii(bytes, 8, "WAVE")) return "wav";
  if (ascii(bytes, 4, "ftyp")) return "mp4";
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "webm";
  if (ascii(bytes, 0, "OggS")) return "ogg";
  return null;
}

/** The kind a Content-Type header names, or null when it isn't accepted. */
export function kindForContentType(header: string | undefined): AudioKind | null {
  if (!header) return null;
  const type = header.split(";")[0]!.trim().toLowerCase();
  return Object.hasOwn(AUDIO_CONTENT_TYPES, type) ? AUDIO_CONTENT_TYPES[type]! : null;
}

/** The accepted Content-Types, for express.raw({ type }) in Stage 5. */
export const AUDIO_CONTENT_TYPE_LIST: readonly string[] = Object.keys(AUDIO_CONTENT_TYPES);
