/* Plan 70b-2: hf:verify only probes a dedicated endpoint that serves the expected model. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { endpointIdentity, parseServedModels } from "../eval/endpoint-identity";

const list = (...models: object[]) => parseServedModels({ object: "list", data: models });

describe("parseServedModels", () => {
  it("reads id, root and max_model_len, and ignores malformed entries", () => {
    assert.deepEqual(list({ id: "/repository", root: "/repository", max_model_len: 8192 }, { nope: 1 }), [{ id: "/repository", root: "/repository", maxModelLen: 8192 }]);
    assert.deepEqual(parseServedModels({}), []);
    assert.deepEqual(parseServedModels(null), []);
  });
});

describe("endpointIdentity", () => {
  it("verifies an endpoint that names the expected repo", () => {
    const r = endpointIdentity(list({ id: "Qwen/Qwen3-8B", root: "Qwen/Qwen3-8B", max_model_len: 8192 }), "Qwen/Qwen3-8B", "Qwen/Qwen3-8B");
    assert.ok(!("problem" in r));
    assert.equal(r.check, "verified");
  });

  it("accepts a local-path endpoint as unverifiable (the UI confirmation is recorded)", () => {
    const r = endpointIdentity(list({ id: "/repository", root: "/repository" }), "/repository", "Qwen/Qwen3-8B");
    assert.ok(!("problem" in r));
    assert.equal(r.check, "unverifiable");
    assert.equal(r.repoSeen, null);
  });

  it("refuses a substituted model, a wrong --model, several models or none", () => {
    assert.deepEqual(endpointIdentity(list({ id: "Qwen/Qwen3-14B", root: "Qwen/Qwen3-14B" }), "Qwen/Qwen3-14B", "Qwen/Qwen3-8B"), { problem: "the endpoint serves Qwen/Qwen3-14B, not Qwen/Qwen3-8B" });
    assert.deepEqual(endpointIdentity(list({ id: "tgi", root: "Qwen/Qwen3-32B" }), "tgi", "Qwen/Qwen3-8B"), { problem: "the endpoint serves Qwen/Qwen3-32B, not Qwen/Qwen3-8B" });
    assert.deepEqual(endpointIdentity(list({ id: "/repository" }), "Qwen/Qwen3-8B", "Qwen/Qwen3-8B"), { problem: '--model must be the served id "/repository"' });
    assert.match((endpointIdentity(list({ id: "a" }, { id: "b" }), "a", "Qwen/Qwen3-8B") as { problem: string }).problem, /2 models/);
    assert.match((endpointIdentity([], "a", "Qwen/Qwen3-8B") as { problem: string }).problem, /no served model/);
    assert.match((endpointIdentity(list({ id: "a" }), "a", "qwen3") as { problem: string }).problem, /--expect-repo/);
  });
});
