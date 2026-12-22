/* Plan 49b: the private Storage bucket, reached only from the server with the service-role key.
The key is read from backend env, sent only to Supabase, and never logged or returned. Plain fetch,
no extra library. Errors carry an HTTP status code only, never the key, the path or the file. */
import { AppError } from "../../common/http";
import { MEDICAL_RECORDS_BUCKET } from "../../models/medical-records";

export type RecordStorage = {
  /** Stores new bytes. Never overwrites: each record has its own random key. */
  put(key: string, bytes: Buffer, contentType: string): Promise<void>;
  /** Removes the object. An object that is already gone counts as removed. */
  remove(key: string): Promise<void>;
  /** A link that works for `seconds` seconds, then stops. */
  signedUrl(key: string, seconds: number): Promise<string>;
};

export class StorageError extends Error {
  constructor(readonly status: number) {
    super(`Storage request failed (${status})`);
    this.name = "StorageError";
  }
}

/* Plan 81: a storage call that never answers must not hold the request open. A timeout is a 504, which
means "unknown": the file may still have been stored. */
export const STORAGE_TIMEOUTS = { transferMs: 30_000, requestMs: 10_000 };
export const STORAGE_TIMED_OUT = 504;

/* Each path segment encoded on its own, so the key's "/" stays a folder separator. */
const encodeKey = (key: string) => key.split("/").map(encodeURIComponent).join("/");

export function createSupabaseStorage(settings: { url: string; serviceRoleKey: string; fetch?: typeof fetch; timeouts?: typeof STORAGE_TIMEOUTS }): RecordStorage {
  const base = `${settings.url.replace(/\/+$/, "")}/storage/v1`;
  const timeouts = settings.timeouts ?? STORAGE_TIMEOUTS;
  /* Runs one call, including reading its reply, under one time limit. */
  async function withTimeout<T>(ms: number, call: (send: typeof fetch) => Promise<T>): Promise<T> {
    const signal = AbortSignal.timeout(ms);
    try {
      return await call((url, init) => (settings.fetch ?? fetch)(url, { ...init, signal }));
    } catch (error) {
      if (signal.aborted) throw new StorageError(STORAGE_TIMED_OUT);
      throw error;
    }
  }
  const auth = { Authorization: `Bearer ${settings.serviceRoleKey}`, apikey: settings.serviceRoleKey };
  const object = (key: string) => `${base}/object/${MEDICAL_RECORDS_BUCKET}/${encodeKey(key)}`;

  return {
    put: (key, bytes, contentType) =>
      withTimeout(timeouts.transferMs, async (send) => {
        const r = await send(object(key), {
          method: "POST",
          headers: { ...auth, "Content-Type": contentType, "x-upsert": "false", "Cache-Control": "no-store" },
          body: new Uint8Array(bytes),
        });
        if (r.ok) return;
        // Supabase can answer an existing object with 400 + "Duplicate"; the caller needs to know it's a conflict.
        if (r.status === 400 && /duplicate|already exists/i.test(await r.text())) throw new StorageError(409);
        throw new StorageError(r.status);
      }),

    remove: (key) =>
      withTimeout(timeouts.requestMs, async (send) => {
        const r = await send(object(key), { method: "DELETE", headers: auth });
        if (r.ok || r.status === 404) return;
        // Supabase can answer a missing object with 400 + "not found"; any other 400 is a real failure.
        if (r.status === 400 && /not.?found/i.test(await r.text())) return;
        throw new StorageError(r.status);
      }),

    signedUrl: (key, seconds) =>
      withTimeout(timeouts.requestMs, async (send) => {
        const r = await send(`${base}/object/sign/${MEDICAL_RECORDS_BUCKET}/${encodeKey(key)}`, {
          method: "POST",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify({ expiresIn: seconds }),
        });
        if (!r.ok) throw new StorageError(r.status);
        const { signedURL } = (await r.json()) as { signedURL?: string };
        if (!signedURL || !signedURL.startsWith("/")) throw new StorageError(502);
        return `${base}${signedURL}`;
      }),
  };
}

/* Used when the server has no Storage settings yet: listing still works, file actions say why not. */
export const unavailableStorage: RecordStorage = {
  put: async () => {
    throw new AppError(503, "STORAGE_UNAVAILABLE", "File uploads aren't available yet");
  },
  remove: async () => {
    throw new AppError(503, "STORAGE_UNAVAILABLE", "File uploads aren't available yet");
  },
  signedUrl: async () => {
    throw new AppError(503, "STORAGE_UNAVAILABLE", "Opening files isn't available yet");
  },
};
