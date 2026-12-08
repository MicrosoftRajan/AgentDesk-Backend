/* The web origins allowed to call the API. Used by the CORS middleware in app.ts and by the
live WebSocket's origin check, so both always agree. Native apps send no Origin header. */
export const ALLOWED_ORIGINS: readonly string[] = ["http://localhost:8081", "http://127.0.0.1:8081"];
