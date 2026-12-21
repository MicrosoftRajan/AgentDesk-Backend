/* Plan 79, Stage 4: removes ASR temp folders that a crash left behind.

prepareAudio removes its folder in `finally`, so a folder only survives if the process died mid-request.
The sweeper runs at startup and every 15 minutes (wired in Stage 5) and removes `agentdesk-asr-*`
folders older than 10 minutes. A live request holds its folder for at most the FFmpeg time limit (15 s),
so a live folder is never removed. It only touches real directories (not links) owned by this user.
It logs nothing. */
import { lstat, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ASR_TEMP_PREFIX } from "./audio-preprocess";

export const ASR_TEMP_MAX_AGE_MS = 10 * 60 * 1000;

export async function sweepStaleAsrTempDirs(options: { tmpRoot?: string; now?: () => number; maxAgeMs?: number } = {}): Promise<number> {
  const root = options.tmpRoot ?? tmpdir();
  const now = (options.now ?? Date.now)();
  const maxAgeMs = options.maxAgeMs ?? ASR_TEMP_MAX_AGE_MS;
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;

  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return 0;
  }

  let removed = 0;
  for (const name of names) {
    if (!name.startsWith(ASR_TEMP_PREFIX)) continue;
    const full = path.join(root, name);
    try {
      const info = await lstat(full);
      if (!info.isDirectory() || info.isSymbolicLink()) continue;
      if (uid !== undefined && info.uid !== uid) continue;
      if (now - info.mtimeMs < maxAgeMs) continue;
      await rm(full, { recursive: true, force: true });
      removed++;
    } catch {
      // Already gone (a request finished, or another sweep): nothing to do.
    }
  }
  return removed;
}
