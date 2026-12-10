/* Plan 64: browser origins for CORS. The fixed list always applies; EXTRA_WEB_ORIGINS adds to it. */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { createApp } from "../src/app";
import { ALLOWED_ORIGINS, withExtraOrigins } from "../src/common/cors";

async function preflight(allowedOrigins: readonly string[] | undefined, origin: string): Promise<string | null> {
  const server = createApp(allowedOrigins ? { allowedOrigins } : {}).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/health`, {
      method: "OPTIONS",
      headers: { Origin: origin, "Access-Control-Request-Method": "POST" },
    });
    return response.headers.get("access-control-allow-origin");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("withExtraOrigins", () => {
  it("keeps the fixed list first and drops duplicates", () => {
    assert.deepEqual(withExtraOrigins([]), ALLOWED_ORIGINS);
    assert.deepEqual(withExtraOrigins(["http://localhost:8081", "http://192.168.1.7:8081"]), [
      ...ALLOWED_ORIGINS,
      "http://192.168.1.7:8081",
    ]);
    assert.ok(Object.isFrozen(withExtraOrigins([])));
  });
});

describe("CORS origins", () => {
  it("without extra origins, allows only the fixed list (same as before plan 64)", async () => {
    assert.equal(await preflight(undefined, "http://localhost:8081"), "http://localhost:8081");
    assert.equal(await preflight(undefined, "http://192.168.1.7:8081"), null);
  });

  it("allows an extra origin, keeps the fixed list, and still refuses others", async () => {
    const origins = withExtraOrigins(["http://192.168.1.7:8081"]);
    assert.equal(await preflight(origins, "http://192.168.1.7:8081"), "http://192.168.1.7:8081");
    assert.equal(await preflight(origins, "http://localhost:8081"), "http://localhost:8081");
    assert.equal(await preflight(origins, "http://192.168.1.8:8081"), null);
  });
});
