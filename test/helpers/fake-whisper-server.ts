/* Plan 79, Stage 6: a fake whisper-server that copies the concurrency behaviour of whisper.cpp
c331e9ca (examples/server/server.cpp + httplib.h), so the backend's "never abandon an upstream
connection" rule can be tested in seconds. Test-only; it never runs a model.

What it copies (plan 79, "Persistent inference", findings 1–7):
- ONE blocking model lock for /inference. A request waiting for it is NOT told when its client
  disconnects (findings 2–4): it keeps waiting until it gets the lock.
- After the lock: `preAbortMs` of work with no check (WAV read, mel spectrogram), then the client
  connection is checked every `abortCheckMs` while "decoding". A closed connection stops the
  request there (whisper-server answers 499 to nobody).
- A pool of `threads` (8) worker threads. Each connection holds one thread for its whole life,
  including keep-alive idle time (`keepAliveMs`, 5 s upstream). Extra connections wait in an
  UNLIMITED queue and are not read at all. /health has no lock but uses the same pool (finding 6).
- The reply is written after the lock is released (finding 7).
Not copied: the real lock is unfair; this one is first-come, first-served.

Requests may carry `x-fake-client: <name>` (the test's own raw clients) and `x-fake-inference-ms`.
Requests without the header come from the backend's adapter and are recorded as client "backend". */
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

export type FakeWhisperOptions = {
  threads?: number;
  /** Time a request holds the model lock. */
  inferenceMs?: number;
  /** Work after the lock and before the first disconnect check. */
  preAbortMs?: number;
  abortCheckMs?: number;
  keepAliveMs?: number;
  transcript?: string;
  language?: string;
};

export type InferenceRecord = {
  id: number;
  client: string;
  state: "waiting" | "running" | "replied" | "aborted";
  /** The client's connection closed while this request was waiting for the lock. */
  closedWhileWaiting: boolean;
};

class FifoLock {
  private held = false;
  private queue: (() => void)[] = [];
  lock(): Promise<void> {
    if (!this.held) {
      this.held = true;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.queue.push(resolve));
  }
  unlock(): void {
    const next = this.queue.shift();
    if (next) next();
    else this.held = false;
  }
  get isHeld(): boolean {
    return this.held;
  }
}

export type FakeWhisperServer = Awaited<ReturnType<typeof startFakeWhisperServer>>;

export async function startFakeWhisperServer(options: FakeWhisperOptions = {}) {
  const config = {
    threads: options.threads ?? 8,
    inferenceMs: options.inferenceMs ?? 100,
    preAbortMs: options.preAbortMs ?? 30,
    abortCheckMs: options.abortCheckMs ?? 10,
    transcript: options.transcript ?? "book an appointment for tomorrow",
    language: options.language ?? "english",
    /** The next N backend replies are this many bytes of valid JSON (over the 1 MB limit). */
    oversizedReplies: 0,
    /** Plan 81: while true, a request from the test's own raw clients keeps the lock past its time, so a
    test can release it once everything it needs is waiting, however slow the machine is. */
    holdOthers: false,
    oversizedBytes: 2 * 1024 * 1024,
  };
  const lock = new FifoLock();
  const records: InferenceRecord[] = [];
  const peaks = { backendInference: 0, allInference: 0, pendingSockets: 0 };
  const counts = { health: { backend: 0, other: 0 } };
  let busyThreads = 0;
  const pending: Socket[] = [];
  const closed = new WeakSet<Socket>();

  const openInference = (client?: string) =>
    records.filter((r) => (r.state === "waiting" || r.state === "running") && (client === undefined || r.client === client)).length;
  const notePeaks = () => {
    peaks.backendInference = Math.max(peaks.backendInference, openInference("backend"));
    peaks.allInference = Math.max(peaks.allInference, openInference());
    peaks.pendingSockets = Math.max(peaks.pendingSockets, pending.length);
  };

  /* A thread takes the connection: only now does the HTTP server start reading it. */
  function giveThread(socket: Socket) {
    busyThreads++;
    server.emit("connection", socket);
    socket.resume();
    socket.once("close", () => {
      busyThreads--;
      // A freed thread takes the next queued connection that is still there.
      for (let next = pending.shift(); next; next = pending.shift()) {
        if (next.destroyed) continue;
        giveThread(next);
        break;
      }
    });
  }

  async function inference(req: IncomingMessage, res: ServerResponse) {
    for await (const _chunk of req); // the whole multipart body is read before the handler runs
    const client = String(req.headers["x-fake-client"] ?? "backend");
    const holdMs = Number(req.headers["x-fake-inference-ms"] ?? config.inferenceMs);
    const record: InferenceRecord = { id: records.length + 1, client, state: "waiting", closedWhileWaiting: false };
    records.push(record);
    notePeaks();
    const socket = req.socket;
    socket.once("close", () => {
      closed.add(socket);
      if (record.state === "waiting") record.closedWhileWaiting = true;
    });

    await lock.lock(); // blocking, no timeout, never woken by a disconnect
    record.state = "running";
    await sleep(config.preAbortMs); // no abort check yet
    for (let spent = config.preAbortMs; ; spent += config.abortCheckMs) {
      if (closed.has(socket)) {
        record.state = "aborted"; // "client disconnected, aborted processing" (499)
        notePeaks();
        lock.unlock();
        return;
      }
      if (spent >= holdMs && !(client !== "backend" && config.holdOthers)) break;
      await sleep(config.abortCheckMs);
    }

    const oversized = client === "backend" && config.oversizedReplies > 0;
    if (oversized) config.oversizedReplies--;
    const body = oversized
      ? Buffer.from(JSON.stringify({ text: "a".repeat(config.oversizedBytes) }))
      : Buffer.from(JSON.stringify({ text: config.transcript, language: config.language, segments: [{ text: config.transcript }] }));
    record.state = "replied";
    notePeaks();
    lock.unlock(); // released before the reply is written (finding 7)
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length });
    res.end(body);
  }

  const server: Server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      counts.health[req.headers["x-fake-client"] ? "other" : "backend"]++;
      res.writeHead(200, { "Content-Type": "application/json" }).end('{"status":"ok"}');
      return;
    }
    if (req.method === "POST" && req.url === "/inference") {
      void inference(req, res);
      return;
    }
    res.writeHead(404).end();
  });
  server.keepAliveTimeout = options.keepAliveMs ?? 200;
  /* Connections are accepted here, unread (pauseOnConnect), and handed to the HTTP server only when a
  thread is free. (socket.pause() would not do: Node's HTTP parser reads the socket natively.) */
  const listener = createNetServer({ pauseOnConnect: true }, (socket) => {
    if (busyThreads < config.threads) return giveThread(socket);
    pending.push(socket); // queued: not read until a thread is free
    notePeaks();
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;

  return {
    url,
    config,
    records,
    peaks,
    counts,
    lock,
    openInference,
    busyThreads: () => busyThreads,
    pendingSockets: () => pending.filter((s) => !s.destroyed).length,
    backend: () => records.filter((r) => r.client === "backend"),
    /** Waits until every recorded inference has replied or been aborted. */
    async settled(ms = 10_000) {
      const end = Date.now() + ms;
      while (openInference() > 0) {
        if (Date.now() > end) throw new Error("fake whisper-server: inference still open");
        await sleep(10);
      }
    },
    async close() {
      server.closeAllConnections();
      for (const s of pending) s.destroy();
      listener.close();
      await once(listener, "close");
    },
  };
}
