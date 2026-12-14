/* Plan 75: browser origins for CORS come only from CORS_ALLOWED_ORIGINS (parsed in config/env.ts,
passed to createApp as allowedOrigins). There is no built-in list. */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { createApp } from "../src/app";

type Request = { method?: string; origin?: string; requestMethod?: string };

async function call(allowedOrigins: readonly string[] | undefined, request: Request): Promise<Response> {
  const server = createApp(allowedOrigins ? { allowedOrigins } : {}).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  try {
    const { port } = server.address() as AddressInfo;
    const headers: Record<string, string> = {};
    if (request.origin !== undefined) headers.Origin = request.origin;
    if (request.requestMethod !== undefined) headers["Access-Control-Request-Method"] = request.requestMethod;
    return await fetch(`http://127.0.0.1:${port}/api/v1/health`, { method: request.method ?? "GET", headers });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function preflight(allowedOrigins: readonly string[] | undefined, origin: string): Promise<string | null> {
  const response = await call(allowedOrigins, { method: "OPTIONS", origin, requestMethod: "POST" });
  return response.headers.get("access-control-allow-origin");
}

describe("CORS origins (plan 75)", () => {
  it("allows a single configured origin", async () => {
    assert.equal(await preflight(["https://app.example.com"], "https://app.example.com"), "https://app.example.com");
  });

  it("allows each of several configured origins", async () => {
    const origins = ["http://localhost:8081", "http://127.0.0.1:8081", "https://app.example.com"];
    for (const origin of origins) assert.equal(await preflight(origins, origin), origin);
  });

  it("refuses an origin that is not configured", async () => {
    const origins = ["http://localhost:8081"];
    for (const origin of ["https://evil.example", "http://localhost:8082", "https://localhost:8081", "http://192.168.1.8:8081"]) {
      assert.equal(await preflight(origins, origin), null, origin);
    }
  });

  it("with no list, allows no browser origin at all, not even localhost", async () => {
    assert.equal(await preflight(undefined, "http://localhost:8081"), null);
    assert.equal(await preflight([], "http://localhost:8081"), null);
  });

  it("never answers with a wildcard", async () => {
    const origins = ["http://localhost:8081"];
    assert.equal(await preflight(origins, "*"), null);
    const response = await call(origins, { origin: "http://localhost:8081" });
    assert.notEqual(response.headers.get("access-control-allow-origin"), "*");
  });

  it("serves requests with no Origin (native apps, server-to-server) as before, without CORS headers", async () => {
    const response = await call(["http://localhost:8081"], {});
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(response.headers.get("access-control-allow-origin"), null);
  });

  it("answers an OPTIONS preflight with 204 and the same methods and headers as before", async () => {
    const response = await call(["http://localhost:8081"], { method: "OPTIONS", origin: "http://localhost:8081", requestMethod: "PATCH" });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), "http://localhost:8081");
    assert.equal(response.headers.get("access-control-allow-methods"), "GET,POST,PATCH,DELETE,OPTIONS");
    assert.equal(response.headers.get("access-control-allow-headers"), "Authorization,Content-Type");
  });

  it("does not allow credentials (unchanged: the app sends a bearer token, not cookies)", async () => {
    const response = await call(["http://localhost:8081"], { method: "OPTIONS", origin: "http://localhost:8081", requestMethod: "POST" });
    assert.equal(response.headers.get("access-control-allow-credentials"), null);
    const simple = await call(["http://localhost:8081"], { origin: "http://localhost:8081" });
    assert.equal(simple.headers.get("access-control-allow-credentials"), null);
  });
});
