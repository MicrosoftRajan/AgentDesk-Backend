/* Plan 79, Stage 3: the whisper-server adapter, against a fake whisper-server on 127.0.0.1.
Nothing here loads a model or reads a real recording. Text is made-up (fictitious names). */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { AsrError, type AsrErrorCode } from "../src/services/asr/provider";
import { ASR_REPLY_MAX_BYTES, createWhisperServerProvider } from "../src/services/asr/whisper-server.adapter";

const MIB = 1_048_576;
const SLACK_LIMIT = 1.2 * MIB; // "fewer than 1.2 MB written" (plan 79, case 14)
const WAV = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x41, 0x56, 0x45, 9, 8, 7]);
const SECRET_TEXT = "डॉ. शर्मा paracetamol 500 mg"; // must never appear in a log

type Stats = { written: number; socketClosed: boolean; requests: number; body?: Buffer; headers?: IncomingMessage["headers"]; method?: string; url?: string };
type Handler = (req: IncomingMessage, res: ServerResponse, stats: Stats) => void | Promise<void>;

async function fakeWhisper(handler: Handler) {
  const stats: Stats = { written: 0, socketClosed: false, requests: 0 };
  const server = createServer(async (req, res) => {
    stats.requests++;
    req.socket.on("close", () => (stats.socketClosed = true));
    res.on("error", () => undefined);
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    stats.body = Buffer.concat(parts);
    stats.headers = req.headers;
    stats.method = req.method;
    stats.url = req.url;
    await handler(req, res, stats);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    stats,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, "close").catch(() => undefined);
    },
  };
}

/* Writes chunks with backpressure and a small pause, stopping once the client has gone. */
async function streamOut(res: ServerResponse, stats: Stats, chunks: Buffer[], pauseMs = 2) {
  const closed = new Promise<void>((resolve) => res.once("close", () => resolve()));
  for (const chunk of chunks) {
    if (res.destroyed || stats.socketClosed) return;
    const flushed = res.write(chunk);
    stats.written += chunk.byteLength;
    if (!flushed) await Promise.race([new Promise<void>((resolve) => res.once("drain", () => resolve())), closed]);
    if (pauseMs) await sleep(pauseMs);
  }
  if (!res.destroyed) res.end();
}

function chunked(bytes: Buffer, size = 64 * 1024): Buffer[] {
  const out: Buffer[] = [];
  for (let i = 0; i < bytes.byteLength; i += size) out.push(bytes.subarray(i, i + size));
  return out;
}

const json = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8");
const reply = (body: Buffer, status = 200): Handler => (_req, res) => {
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": body.byteLength });
  res.end(body);
};

async function rejectsWith(promise: Promise<unknown>, code: AsrErrorCode) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof AsrError, String(error));
    assert.equal(error.code, code);
    return true;
  });
}

/* Any buffered body read (arrayBuffer/json/text/blob) fails the test while `guard.on` is set. */
const guard = { on: false };
let logs: string[] = [];
beforeEach(() => {
  logs = [];
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    mock.method(console, m, (...args: unknown[]) => void logs.push(args.map(String).join(" ")));
  }
  for (const name of ["arrayBuffer", "json", "text", "blob"] as const) {
    const original = Response.prototype[name] as (this: Response) => Promise<unknown>;
    mock.method(Response.prototype, name, function (this: Response) {
      if (guard.on) throw new Error(`buffered read used: ${name}`);
      return original.call(this);
    });
  }
  guard.on = true;
});
afterEach(() => {
  guard.on = false;
  mock.restoreAll();
  for (const line of logs) assert.match(line, /^\[asr\] whisper-server failed: [a-z0-9_]+$/, "logs carry the code only");
  assert.ok(!logs.join("\n").includes("शर्मा"), "a transcript reached a log");
});

describe("whisper-server adapter: request", () => {
  it("posts the WAV to /inference with fixed decoding settings and a fixed file name", async () => {
    const fake = await fakeWhisper(reply(json({ text: " Hello Doctor Testwal", language: "english" })));
    try {
      const asr = createWhisperServerProvider({ baseUrl: fake.url });
      const result = await asr.transcribe({ wav: WAV, language: "hi" });
      assert.equal(result.text, " Hello Doctor Testwal");
      assert.equal(result.language, "en");
      assert.ok(result.latencyMs >= 0);

      assert.equal(fake.stats.method, "POST");
      assert.equal(fake.stats.url, "/inference");
      assert.equal(fake.stats.headers?.["accept-encoding"], "identity");
      guard.on = false; // parse the captured request with the real Response API
      const form = await new Response(new Uint8Array(fake.stats.body ?? Buffer.alloc(0)), { headers: { "content-type": String(fake.stats.headers?.["content-type"]) } }).formData();
      const fields = Object.fromEntries([...form.entries()].filter(([k]) => k !== "file"));
      assert.deepEqual(fields, {
        response_format: "verbose_json",
        language: "hi",
        translate: "false",
        temperature: "0.0",
        beam_size: "1",
        best_of: "1",
        no_language_probabilities: "true",
      });
      const file = form.get("file") as File;
      assert.equal(file.name, "audio.wav");
      assert.equal(file.type, "audio/wav");
      assert.deepEqual(new Uint8Array(await file.arrayBuffer()), WAV);
    } finally {
      await fake.close();
    }
  });

  it("waits for a slow reply without aborting it (no client-side timeout)", async () => {
    const fake = await fakeWhisper(async (_req, res, stats) => {
      await sleep(400);
      assert.equal(stats.socketClosed, false, "the adapter closed the connection while waiting");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(json({ text: "ok", language: "english" }));
    });
    try {
      const result = await createWhisperServerProvider({ baseUrl: fake.url }).transcribe({ wav: WAV, language: "en" });
      assert.equal(result.text, "ok");
    } finally {
      await fake.close();
    }
  });
});

describe("whisper-server adapter: transcript integrity", () => {
  const run = async (body: Buffer | Buffer[], language: "auto" | "en" | "hi" = "auto") => {
    const fake = await fakeWhisper(async (_req, res, stats) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      await streamOut(res, stats, Array.isArray(body) ? body : [body], 20);
    });
    try {
      return await createWhisperServerProvider({ baseUrl: fake.url }).transcribe({ wav: WAV, language });
    } finally {
      await fake.close();
    }
  };

  it("keeps Devanagari and English terms byte for byte", async () => {
    const result = await run(json({ text: SECRET_TEXT, language: "hindi" }));
    assert.equal(result.text, SECRET_TEXT);
    assert.deepEqual(Buffer.from(result.text, "utf8"), Buffer.from(SECRET_TEXT, "utf8"));
    assert.equal(result.language, "hi");
  });

  it("decodes a character split across two chunks", async () => {
    const result = await run([Buffer.from([...Buffer.from('{"text":"'), 0xe0, 0xa4]), Buffer.from([0x95, ...Buffer.from('"}')])]);
    assert.equal(result.text, "क");
  });

  it("removes a UTF-8 byte-order mark", async () => {
    const result = await run(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), json({ text: "namaste" })]));
    assert.equal(result.text, "namaste");
  });

  it("maps whisper-server's language names to codes", async () => {
    assert.equal((await run(json({ text: "a", language: "hindi" }), "auto")).language, "hi");
    assert.equal((await run(json({ text: "a", language: "english" }), "auto")).language, "en");
    assert.equal((await run(json({ text: "a", language: "urdu" }), "auto")).language, "ur");
    assert.equal((await run(json({ text: "a", language: "klingon" }), "auto")).language, "other");
    assert.equal((await run(json({ text: "a" }), "en")).language, "en");
    assert.equal((await run(json({ text: "a", language: "auto" }), "auto")).language, "unknown");
  });

  it("rebuilds the transcript from segments, so a segment that starts inside a word doesn't split it", async () => {
    // The exact shape seen live on 2026-12-20: top-level text joins segments with "\n", and the second
    // segment starts with the vowel sign "े".
    const first = " रिया टेस्टवाल का कल चार बजे अपोइंटम";
    const second = "ेंट बुक कीजिये.";
    const result = await run(json({ text: `${first}\n${second}\n`, language: "hindi", segments: [{ text: first, id: 0 }, { text: second, id: 1 }] }));
    assert.equal(result.text, `${first}${second}`);
    assert.ok(result.text.includes("अपोइंटमेंट"));
    assert.ok(!result.text.includes("\n"));
    // English segments carry their own leading spaces.
    const english = await run(json({ text: " Book it\n tomorrow at 4 p.m.\n", segments: [{ text: " Book it" }, { text: " tomorrow at 4 p.m." }] }));
    assert.equal(english.text, " Book it tomorrow at 4 p.m.");
    // No segments: the top-level text is used as it is.
    assert.equal((await run(json({ text: "plain", segments: [] }))).text, "plain");
  });

  it("checks segment texts too: U+FFFD or the wrong shape inside a segment is refused", async () => {
    await rejectsWith(run(json({ text: "ok", segments: [{ text: "bu\uFFFDkhar" }] })), "text_malformed");
    await rejectsWith(run(json({ text: "ok", segments: [{ text: 5 }] })), "shape_invalid");
  });

  it("refuses a truncated multibyte sequence", async () => {
    await rejectsWith(run(Buffer.from([...Buffer.from('{"text":"'), 0xe0, 0xa4, ...Buffer.from('"}')])), "utf8_invalid");
  });

  it("refuses an overlong encoding", async () => {
    await rejectsWith(run(Buffer.from([...Buffer.from('{"text":"'), 0xc0, 0xaf, ...Buffer.from('"}')])), "utf8_invalid");
  });

  it("refuses a lone surrogate written as a JSON escape", async () => {
    await rejectsWith(run(Buffer.from('{"text":"ab\\uD800cd"}')), "text_malformed");
  });

  it("refuses a literal U+FFFD (whisper-server's replacement for invalid model output)", async () => {
    await rejectsWith(run(json({ text: "bukhar \uFFFD hai" })), "text_malformed");
  });

  it("refuses invalid JSON and the wrong shape", async () => {
    await rejectsWith(run(Buffer.from('{"text": "unterminated')), "json_invalid");
    await rejectsWith(run(json({ text: 42 })), "shape_invalid");
    await rejectsWith(run(json(["text"])), "shape_invalid");
  });
});

describe("whisper-server adapter: reply size limit (1,048,576 bytes)", () => {
  /* {"text":" (9) + 349,521 × क (3 bytes each: 1,048,563) + extra ASCII + "} (2). */
  const exactJson = (extraAscii: string) =>
    Buffer.from(`{"text":"${"क".repeat(349_521)}${extraAscii}"}`, "utf8");

  it("accepts a valid JSON reply of exactly 1,048,576 bytes, sent in 64 KB chunks that split characters", async () => {
    const body = exactJson("aa");
    assert.equal(body.byteLength, 1_048_576);
    assert.equal(ASR_REPLY_MAX_BYTES, 1_048_576);
    assert.doesNotThrow(() => JSON.parse(body.toString("utf8")));
    assert.ok(chunked(body).some((c) => (c[0]! & 0xc0) === 0x80), "some chunk starts inside a character");

    const fake = await fakeWhisper(async (_req, res, stats) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      await streamOut(res, stats, chunked(body), 0);
    });
    try {
      const result = await createWhisperServerProvider({ baseUrl: fake.url }).transcribe({ wav: WAV, language: "hi" });
      assert.equal(result.text, `${"क".repeat(349_521)}aa`);
    } finally {
      await fake.close();
    }
  });

  it("refuses the same valid JSON with one more byte (1,048,577), only for its size", async () => {
    const body = exactJson("aaa");
    assert.equal(body.byteLength, 1_048_577);
    assert.doesNotThrow(() => JSON.parse(body.toString("utf8")));
    const fake = await fakeWhisper(async (_req, res, stats) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      await streamOut(res, stats, chunked(body), 0);
    });
    try {
      await rejectsWith(createWhisperServerProvider({ baseUrl: fake.url }).transcribe({ wav: WAV, language: "hi" }), "reply_too_large");
      assert.ok(fake.stats.written < SLACK_LIMIT);
    } finally {
      await fake.close();
    }
  });

  it("cuts off a 4 MB streamed reply with no Content-Length early", async () => {
    const fake = await fakeWhisper(async (_req, res, stats) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      await streamOut(res, stats, chunked(Buffer.alloc(4 * MIB, 0x61)));
    });
    try {
      await rejectsWith(createWhisperServerProvider({ baseUrl: fake.url }).transcribe({ wav: WAV, language: "en" }), "reply_too_large");
      await sleep(50);
      assert.ok(fake.stats.written < SLACK_LIMIT, `written ${fake.stats.written}`);
      assert.equal(fake.stats.socketClosed, true, "the connection was closed");
    } finally {
      await fake.close();
    }
  });

  it("refuses an honest Content-Length of 5 MB before reading the body", async () => {
    const fake = await fakeWhisper(async (_req, res, stats) => {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 5 * MIB });
      await streamOut(res, stats, chunked(Buffer.alloc(5 * MIB, 0x61)));
    });
    try {
      await rejectsWith(createWhisperServerProvider({ baseUrl: fake.url }).transcribe({ wav: WAV, language: "en" }), "reply_too_large");
      await sleep(50);
      assert.ok(fake.stats.written < SLACK_LIMIT, `written ${fake.stats.written}`);
    } finally {
      await fake.close();
    }
  });

  it("enforces the byte counter even when Content-Length claims less (100) than is sent (4 MB)", async () => {
    // In-process: over a real HTTP/1.1 socket the client frames the body by Content-Length, so a smaller
    // lie truncates instead. This checks the counter itself, independent of the header.
    let pulled = 0;
    let cancelled = false;
    const fetchImpl = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulled >= 4 * MIB) return controller.close();
          pulled += 64 * 1024;
          controller.enqueue(new Uint8Array(64 * 1024).fill(0x61));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, { status: 200, headers: { "Content-Type": "application/json", "Content-Length": "100" } });
    }) as unknown as typeof fetch;
    await rejectsWith(createWhisperServerProvider({ baseUrl: "http://127.0.0.1:9", fetchImpl }).transcribe({ wav: WAV, language: "en" }), "reply_too_large");
    assert.ok(pulled < SLACK_LIMIT, `pulled ${pulled}`);
    assert.equal(cancelled, true);
  });
});

describe("whisper-server adapter: availability", () => {
  it("maps a refused connection and 503 (model loading) to unavailable", async () => {
    const fake = await fakeWhisper(reply(json({ status: "loading model" }), 503));
    const closedUrl = fake.url;
    try {
      await rejectsWith(createWhisperServerProvider({ baseUrl: fake.url }).transcribe({ wav: WAV, language: "en" }), "unavailable");
    } finally {
      await fake.close();
    }
    await rejectsWith(createWhisperServerProvider({ baseUrl: closedUrl }).transcribe({ wav: WAV, language: "en" }), "unavailable");
  });

  it("maps other statuses to http_<status> without reading the body", async () => {
    for (const status of [400, 499, 500]) {
      const fake = await fakeWhisper(reply(json({ error: `provider said ${SECRET_TEXT}` }), status));
      try {
        await rejectsWith(createWhisperServerProvider({ baseUrl: fake.url }).transcribe({ wav: WAV, language: "en" }), `http_${status}`);
      } finally {
        await fake.close();
      }
    }
  });

  it("health is true only for 200, and never throws", async () => {
    const ok = await fakeWhisper(reply(json({ status: "ok" })));
    const loading = await fakeWhisper(reply(json({ status: "loading model" }), 503));
    try {
      assert.equal(await createWhisperServerProvider({ baseUrl: ok.url }).health(), true);
      assert.equal(ok.stats.url, "/health");
      assert.equal(ok.stats.method, "GET");
      assert.equal(await createWhisperServerProvider({ baseUrl: loading.url }).health(), false);
    } finally {
      await ok.close();
      await loading.close();
    }
    assert.equal(await createWhisperServerProvider({ baseUrl: ok.url }).health(), false);
  });
});
