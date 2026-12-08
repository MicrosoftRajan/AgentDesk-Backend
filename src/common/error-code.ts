/* A short, safe identifier for an error, for logs: its code (e.g. the Postgres SQLSTATE "42P01")
or its name. Never the message, query or parameters, so nothing personal reaches the logs.

Drizzle wraps driver errors in a DrizzleQueryError whose own name is just "Error"; the Postgres
code is on `cause`. So the cause chain is followed (a few levels) before falling back to a name. */
export function errorCode(error: unknown): string {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") {
      if (String(code)) return String(code);
    }
    current = (current as { cause?: unknown }).cause;
  }
  return error instanceof Error ? error.name : "unknown";
}
