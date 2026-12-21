/* Plan 79, Stage 5 follow-up: closeServerGracefully (server.ts) closes keep-alive connections that
become idle after close() started, and always clears its repeating interval. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request, Agent, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { closeServerGracefully } from "../src/server";

/* Records every interval created and cleared while a test runs. */
const realSet = globalThis.setInterval;
const realClear = globalThis.clearInterval;
let created: unknown[] = [];
let cleared: unknown[] = [];
beforeEach(() => {
  created = [];
  cleared = [];
  globalThis.setInterval = ((...args: Parameters<typeof realSet>) => {
    const handle = realSet(...args);
    created.push(handle);
    return handle;
  }) as typeof setInterval;
  globalThis.clearInterval = ((handle?: Parameters<typeof realClear>[0]) => {
    cleared.push(handle);
    realClear(handle);
  }) as typeof clearInterval;
});
afterEach(() => {
  globalThis.setInterval = realSet;
  globalThis.clearInterval = realClear;
});

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

describe("closeServerGracefully", () => {
  it("closes a keep-alive connection soon after its in-flight request ends, and clears the interval", async () => {
    let finish!: () => void;
    const server = createServer((_req, res) => {
      finish = () => res.end("ok");
    });
    const port = await listen(server);
    const agent = new Agent({ keepAlive: true, keepAliveMsecs: 60_000 });
    const reply = new Promise<string>((resolve, reject) => {
      request({ host: "127.0.0.1", port, agent }, (res) => {
        let text = "";
        res.on("data", (c: Buffer) => (text += c.toString()));
        res.on("end", () => resolve(text));
      })
        .on("error", reject)
        .end();
    });
    await sleep(50); // the request is now in flight

    let closedAt = 0;
    const closing = closeServerGracefully(server, 50).then(() => (closedAt = Date.now()));
    await sleep(100);
    const endedAt = Date.now();
    finish();
    assert.equal(await reply, "ok");
    await closing;
    agent.destroy();

    assert.ok(closedAt - endedAt < 300, `closed ${closedAt - endedAt} ms after the response (client keep-alive would hold it far longer)`);
    assert.equal(created.length, 1);
    assert.deepEqual(cleared, created, "the interval it created is the one cleared");
    assert.equal(server.listening, false);
  });

  it("creates no interval for a server that isn't listening", async () => {
    await closeServerGracefully(createServer());
    assert.equal(created.length, 0);
  });

  it("clears the interval when close() reports an error", async () => {
    const server = createServer();
    await listen(server);
    const realClose = server.close.bind(server);
    server.close = ((callback?: (error?: Error) => void) => {
      realClose();
      queueMicrotask(() => callback?.(new Error("close failed")));
      return server;
    }) as Server["close"];
    await assert.rejects(closeServerGracefully(server, 50), /close failed/);
    assert.equal(created.length, 1);
    assert.deepEqual(cleared, created);
  });
});
