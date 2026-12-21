/* Plan 79, Stage 5: the one-at-a-time queue. A running backend never abandons a whisper-server
request: a timed-out caller is answered, but the slot stays taken until the job itself settles. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { AsrHttpError } from "../src/modules/asr/asr.errors";
import { createAsrQueue, type AsrJob } from "../src/modules/asr/asr.queue";

/** A job the test finishes by hand. */
function controlled<T = string>() {
  let finish!: (value: T) => void;
  let fail!: (error: unknown) => void;
  let signal: AbortSignal | undefined;
  let started = false;
  const done = new Promise<T>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  const job: AsrJob<T> = (s) => {
    started = true;
    signal = s;
    return done;
  };
  return {
    job,
    finish: (value: T) => finish(value),
    fail: (error: unknown) => fail(error),
    get started() {
      return started;
    },
    get signal() {
      return signal;
    },
  };
}

function isAsr(code: string, status: number, retryAfter?: number) {
  return (error: unknown) => {
    assert.ok(error instanceof AsrHttpError, String(error));
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    assert.equal(error.retryAfterSeconds, retryAfter);
    return true;
  };
}

const tick = () => sleep(5);

describe("ASR queue", () => {
  it("runs one job, keeps two waiting and refuses the fourth with ASR_BUSY", async () => {
    const queue = createAsrQueue({ timeoutMs: 10_000, log: () => {} });
    const jobs = [controlled(), controlled(), controlled(), controlled()];
    const results = jobs.slice(0, 3).map((j) => queue.run(j.job));
    await assert.rejects(queue.run(jobs[3]!.job), isAsr("ASR_BUSY", 503, 5));
    assert.equal(jobs[3]!.started, false);
    await tick();
    assert.deepEqual(jobs.map((j) => j.started), [true, false, false, false]);

    jobs[0]!.finish("one");
    assert.equal(await results[0], "one");
    await tick();
    assert.deepEqual(jobs.map((j) => j.started), [true, true, false, false]);
    jobs[1]!.finish("two");
    await tick();
    jobs[2]!.finish("three");
    assert.deepEqual(await Promise.all(results), ["one", "two", "three"]);
  });

  it("never has more than one job running, even under a burst", async () => {
    const queue = createAsrQueue({ timeoutMs: 10_000, maxWaiting: 50, log: () => {} });
    let active = 0;
    let peak = 0;
    const runs = Array.from({ length: 20 }, () =>
      queue.run(async () => {
        active++;
        peak = Math.max(peak, active);
        await sleep(2);
        active--;
        return "ok";
      }),
    );
    await Promise.all(runs);
    assert.equal(peak, 1);
  });

  it("a request still waiting at its deadline gets 503 ASR_UNAVAILABLE and never runs", async () => {
    const queue = createAsrQueue({ timeoutMs: 60, log: () => {} });
    const first = controlled();
    const second = controlled();
    const r1 = queue.run(first.job);
    const r2 = queue.run(second.job);
    await Promise.all([
      assert.rejects(r2, isAsr("ASR_UNAVAILABLE", 503, 15)),
      assert.rejects(r1, isAsr("ASR_TIMEOUT", 504)),
    ]);
    first.finish("late");
    await tick();
    assert.equal(second.started, false);
  });

  it("a running job past its deadline: 504 at once, slot held until it settles, late result dropped", async () => {
    const queue = createAsrQueue({ timeoutMs: 50, log: () => {} });
    const slow = controlled();
    const next = controlled();
    const r1 = queue.run(slow.job);
    await assert.rejects(r1, isAsr("ASR_TIMEOUT", 504));
    assert.equal(slow.signal?.aborted, true, "FFmpeg (or the not-yet-sent upstream call) is told to stop");
    assert.equal(queue.overdue(), true);

    // A new request arrives: it must wait, because the old upstream request is still open.
    const r2 = queue.run(next.job, Date.now() + 10_000);
    await sleep(80);
    assert.equal(next.started, false, "the slot stays taken while the upstream request is open");

    slow.finish("dropped"); // whisper-server finally answers
    await tick();
    assert.equal(queue.overdue(), false);
    assert.equal(next.started, true);
    next.finish("fresh");
    assert.equal(await r2, "fresh");
  });

  it("a request whose deadline already passed (slow upload) is refused and never starts, even on an empty queue", async () => {
    const queue = createAsrQueue({ timeoutMs: 400, log: () => {} });
    const job = controlled();
    await assert.rejects(queue.run(job.job, Date.now() - 400), isAsr("ASR_UNAVAILABLE", 503, 15));
    await tick();
    assert.equal(job.started, false);
    // Arrived 300 ms ago: only the remaining 100 ms are left.
    const late = controlled();
    const started = Date.now();
    const result = queue.run(late.job, Date.now() - 300);
    await assert.rejects(result, isAsr("ASR_TIMEOUT", 504));
    assert.ok(Date.now() - started < 250, "the deadline counts from arrival, not from run()");
    late.finish("x");
  });

  it("logs ASR_RUNTIME_STUCK once for a job open too long", async () => {
    const lines: string[] = [];
    const queue = createAsrQueue({ timeoutMs: 20, stuckAfterMs: 60, log: (l) => lines.push(l) });
    const job = controlled();
    void queue.run(job.job).catch(() => {});
    await sleep(150);
    job.finish("x");
    await tick();
    assert.deepEqual(lines, ["[asr] ASR_RUNTIME_STUCK"]);
  });

  it("a job that throws synchronously frees the slot", async () => {
    const queue = createAsrQueue({ timeoutMs: 1000, log: () => {} });
    await assert.rejects(queue.run(() => {
      throw new Error("boom");
    }), /boom/);
    assert.equal(await queue.run(async () => "after"), "after");
  });
});

describe("ASR queue shutdown", () => {
  it("waiting and new requests get 503 at once; a running job finishing inside the grace keeps its result", async () => {
    const queue = createAsrQueue({ timeoutMs: 10_000, log: () => {} });
    const running = controlled();
    const waiting = controlled();
    const r1 = queue.run(running.job);
    const r2 = queue.run(waiting.job);
    await tick();
    const closed = queue.close(1000);
    await assert.rejects(r2, isAsr("ASR_UNAVAILABLE", 503, 10));
    await assert.rejects(queue.run(controlled().job), isAsr("ASR_UNAVAILABLE", 503, 10));
    running.finish("done");
    assert.equal(await r1, "done");
    await closed;
    assert.equal(waiting.started, false);
  });

  it("a running job past the grace gets 503 and its signal is aborted; drain resolves", async () => {
    const queue = createAsrQueue({ timeoutMs: 10_000, log: () => {} });
    const running = controlled();
    const r1 = queue.run(running.job);
    await tick();
    const started = Date.now();
    await queue.close(80);
    assert.ok(Date.now() - started >= 70);
    await assert.rejects(r1, isAsr("ASR_UNAVAILABLE", 503, 10));
    assert.equal(running.signal?.aborted, true);
  });

  it("closing an idle queue resolves at once", async () => {
    const queue = createAsrQueue({ timeoutMs: 10_000, log: () => {} });
    await queue.close(5000);
    assert.equal(queue.isClosed(), true);
  });
});
