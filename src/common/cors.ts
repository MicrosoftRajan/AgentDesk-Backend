/* The web origins allowed to call the API. Used by the CORS middleware in app.ts and by the
live WebSocket's origin check, so both always agree. Native apps send no Origin header. */
export const ALLOWED_ORIGINS: readonly string[] = ["http://localhost:8081", "http://127.0.0.1:8081"];

/* Plan 64. The fixed list plus EXTRA_WEB_ORIGINS from the environment (already validated by
config/env.ts), without duplicates. index.ts passes the result to both CORS and the WebSocket. */
export function withExtraOrigins(extra: readonly string[]): readonly string[] {
  return Object.freeze([...new Set([...ALLOWED_ORIGINS, ...extra])]);
}
