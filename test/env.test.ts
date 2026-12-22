import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { EnvValidationError, parseAuthEnv, parseEnv } from "../src/config/env";

const BACKEND = path.resolve(__dirname, "..");
const CA = path.join(__dirname, "fixtures", "test-ca.crt");
const SECRET = "Sup3rS3cretPw";
const VALID_URL = `postgresql://agentdesk_app.abcdref:${SECRET}@aws-0-ap-south-1.pooler.supabase.com:5432/postgres`;
const CORS = "http://localhost:8081";
const CORS_REQUIRED = "CORS_ALLOWED_ORIGINS is required: a comma-separated list of browser origins, e.g. http://localhost:8081";

function issuesOf(source: Record<string, string>): string[] {
  try {
    parseEnv(source);
  } catch (error) {
    assert.ok(error instanceof EnvValidationError);
    return error.issues;
  }
  assert.fail("expected EnvValidationError");
}

function run(args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, ["--import", "tsx", ...args], {
    cwd: BACKEND,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...extraEnv },
    encoding: "utf8",
    timeout: 20_000,
  });
}

describe("parseEnv", () => {
  it("can be called with {} without terminating the process", () => {
    assert.throws(() => parseEnv({}), EnvValidationError);
    assert.deepEqual(issuesOf({}), [CORS_REQUIRED, "DATABASE_URL is required", "DATABASE_CA_CERT_PATH is required"]);
  });

  it("reports multiple invalid values together", () => {
    const issues = issuesOf({
      PORT: "abc",
      DB_POOL_MAX: "0",
      DB_CONNECTION_TIMEOUT_MS: "0",
      DATABASE_URL: `${VALID_URL}?sslmode=require`,
      DATABASE_CA_CERT_PATH: "does/not/exist.crt",
      CORS_ALLOWED_ORIGINS: CORS,
    });
    assert.deepEqual(issues, [
      "PORT must be a whole number from 1 to 65535",
      "DB_POOL_MAX must be a whole number from 1 to 100",
      "DB_CONNECTION_TIMEOUT_MS must be a whole number from 1 to 120000",
      "DATABASE_URL must not contain SSL parameters; TLS is configured in code",
      "DATABASE_CA_CERT_PATH points to a file that does not exist",
    ]);
  });

  it("returns a frozen configuration with defaults for valid input", () => {
    const env = parseEnv({ DATABASE_URL: VALID_URL, DATABASE_CA_CERT_PATH: CA, CORS_ALLOWED_ORIGINS: CORS });
    assert.deepEqual(env, {
      PORT: 3000,
      DATABASE_URL: VALID_URL,
      DATABASE_CA_CERT_PATH: CA,
      DB_POOL_MAX: 10,
      DB_POOL_IDLE_TIMEOUT_MS: 30_000,
      DB_CONNECTION_TIMEOUT_MS: 10_000,
      CLINIC_TIMEZONE: "Asia/Kolkata",
      COHERE_API_KEY: undefined,
      COHERE_MODEL: "command-a-03-2025",
      AI_PATIENT_ASSISTANT: false,
      SUPABASE_URL: undefined,
      SUPABASE_SERVICE_ROLE_KEY: undefined,
      CORS_ALLOWED_ORIGINS: ["http://localhost:8081"],
      ASR_URL: undefined,
      ASR_MAX_SECONDS: 60,
      ASR_TIMEOUT_MS: 60_000,
      FFMPEG_PATH: "ffmpeg",
      TRUST_PROXY_HOPS: 0,
    });
    assert.ok(Object.isFrozen(env));

    assert.equal(Reflect.set(env, "PORT", 1), false);
    assert.equal(env.PORT, 3000);
  });

  it("plan 75: CORS_ALLOWED_ORIGINS accepts one origin", () => {
    const base = { DATABASE_URL: VALID_URL, DATABASE_CA_CERT_PATH: CA };
    assert.deepEqual(parseEnv({ ...base, CORS_ALLOWED_ORIGINS: "https://app.example.com" }).CORS_ALLOWED_ORIGINS, [
      "https://app.example.com",
    ]);
  });

  it("plan 75: CORS_ALLOWED_ORIGINS splits on commas, trims, drops empties, normalises and de-duplicates", () => {
    const env = parseEnv({
      DATABASE_URL: VALID_URL,
      DATABASE_CA_CERT_PATH: CA,
      CORS_ALLOWED_ORIGINS: "  http://localhost:8081 ,, HTTP://LOCALHOST:8081/ ,https://app.example.com,  https://app.example.com:443 , ",
    });
    assert.deepEqual(env.CORS_ALLOWED_ORIGINS, ["http://localhost:8081", "https://app.example.com"]);
    assert.ok(Object.isFrozen(env.CORS_ALLOWED_ORIGINS));
  });

  it("plan 75: CORS_ALLOWED_ORIGINS is required; missing or empty refuses to start", () => {
    const base = { DATABASE_URL: VALID_URL, DATABASE_CA_CERT_PATH: CA };
    assert.deepEqual(issuesOf(base), [CORS_REQUIRED]);
    for (const empty of ["", "   ", " , ,, "]) assert.deepEqual(issuesOf({ ...base, CORS_ALLOWED_ORIGINS: empty }), [CORS_REQUIRED], empty);
  });

  it("plan 75: CORS_ALLOWED_ORIGINS refuses wildcards, non-web schemes and anything that is not a bare origin", () => {
    const base = { DATABASE_URL: VALID_URL, DATABASE_CA_CERT_PATH: CA };
    const message =
      "CORS_ALLOWED_ORIGINS must be a comma-separated list of http:// or https:// origins with no path, e.g. https://app.example.com";
    for (const bad of [
      "*",
      "http://localhost:8081,*",
      "https://*.example.com",
      "localhost:8081",
      "ftp://example.com",
      "exp://localhost:8081",
      "agentdesk://",
      "http://localhost:8081/app",
      "http://a.com?x=1",
      "http://a.com#x",
      "http://u:p@a.com",
      "http://ok.com, nope",
      "null",
    ]) {
      assert.deepEqual(issuesOf({ ...base, CORS_ALLOWED_ORIGINS: bad }), [message], bad);
    }
  });

  it("plan 75: a leftover EXTRA_WEB_ORIGINS is refused, not merged", () => {
    const base = { DATABASE_URL: VALID_URL, DATABASE_CA_CERT_PATH: CA, CORS_ALLOWED_ORIGINS: CORS };
    assert.deepEqual(issuesOf({ ...base, EXTRA_WEB_ORIGINS: "https://app.example.com" }), [
      "EXTRA_WEB_ORIGINS was replaced by CORS_ALLOWED_ORIGINS; move its origins there",
    ]);
    // Blank counts as unset, like every other variable.
    assert.deepEqual(parseEnv({ ...base, EXTRA_WEB_ORIGINS: "  " }).CORS_ALLOWED_ORIGINS, ["http://localhost:8081"]);
  });

  it("plan 49b: Storage settings are optional, set together, an https project URL and a key with no spaces", () => {
    const base = { DATABASE_URL: VALID_URL, DATABASE_CA_CERT_PATH: CA, CORS_ALLOWED_ORIGINS: CORS };
    const env = parseEnv({ ...base, SUPABASE_URL: "https://proj.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "abc.def.ghi" });
    assert.equal(env.SUPABASE_URL, "https://proj.supabase.co");
    assert.equal(env.SUPABASE_SERVICE_ROLE_KEY, "abc.def.ghi");
    const together = "SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set together";
    assert.deepEqual(issuesOf({ ...base, SUPABASE_URL: "https://proj.supabase.co" }), [together]);
    assert.deepEqual(issuesOf({ ...base, SUPABASE_SERVICE_ROLE_KEY: "abc" }), [together]);
    assert.deepEqual(issuesOf({ ...base, SUPABASE_URL: "http://proj.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "abc" }), [
      "SUPABASE_URL must be the project URL, e.g. https://<project-ref>.supabase.co",
    ]);
    assert.deepEqual(issuesOf({ ...base, SUPABASE_URL: "https://proj.supabase.co/rest/v1", SUPABASE_SERVICE_ROLE_KEY: "abc" }), [
      "SUPABASE_URL must be the project URL, e.g. https://<project-ref>.supabase.co",
    ]);
    assert.deepEqual(issuesOf({ ...base, SUPABASE_URL: "https://proj.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "a b" }), [
      "SUPABASE_SERVICE_ROLE_KEY must not contain spaces",
    ]);
  });

  it("accepts an IANA CLINIC_TIMEZONE and rejects an unknown one", () => {
    const env = parseEnv({ DATABASE_URL: VALID_URL, DATABASE_CA_CERT_PATH: CA, CORS_ALLOWED_ORIGINS: CORS, CLINIC_TIMEZONE: "Asia/Dubai" });
    assert.equal(env.CLINIC_TIMEZONE, "Asia/Dubai");
    assert.deepEqual(issuesOf({ DATABASE_URL: VALID_URL, DATABASE_CA_CERT_PATH: CA, CORS_ALLOWED_ORIGINS: CORS, CLINIC_TIMEZONE: "Mars/Base" }), [
      "CLINIC_TIMEZONE must be an IANA time zone such as Asia/Kolkata",
    ]);
  });

  it("plan 39e: Cohere key is optional; the model has a default and is checked", () => {
    const env = parseEnv({ DATABASE_URL: VALID_URL, DATABASE_CA_CERT_PATH: CA, CORS_ALLOWED_ORIGINS: CORS, COHERE_API_KEY: " key-abc ", COHERE_MODEL: "command-r-08-2024" });
    assert.equal(env.COHERE_API_KEY, "key-abc");
    assert.equal(env.COHERE_MODEL, "command-r-08-2024");
    assert.deepEqual(issuesOf({ DATABASE_URL: VALID_URL, DATABASE_CA_CERT_PATH: CA, CORS_ALLOWED_ORIGINS: CORS, COHERE_API_KEY: "a b", COHERE_MODEL: "bad model!" }), [
      "COHERE_API_KEY must not contain spaces",
      "COHERE_MODEL must be a model name such as command-a-03-2025",
    ]);
  });

  it("plan 70g: AI_PATIENT_ASSISTANT is on only for exactly 1", () => {
    const base = { DATABASE_URL: VALID_URL, DATABASE_CA_CERT_PATH: CA, CORS_ALLOWED_ORIGINS: CORS };
    assert.equal(parseEnv(base).AI_PATIENT_ASSISTANT, false);
    assert.equal(parseEnv({ ...base, AI_PATIENT_ASSISTANT: "0" }).AI_PATIENT_ASSISTANT, false);
    assert.equal(parseEnv({ ...base, AI_PATIENT_ASSISTANT: "1" }).AI_PATIENT_ASSISTANT, true);
    for (const bad of ["true", "yes", "2"]) assert.deepEqual(issuesOf({ ...base, AI_PATIENT_ASSISTANT: bad }), ["AI_PATIENT_ASSISTANT must be 1 or 0"]);
  });

  it("plan 79: speech-to-text settings are optional and checked", () => {
    const base = { DATABASE_URL: VALID_URL, DATABASE_CA_CERT_PATH: CA, CORS_ALLOWED_ORIGINS: CORS };
    const env = parseEnv({
      ...base,
      ASR_URL: "http://127.0.0.1:8090/",
      ASR_MAX_SECONDS: "30",
      ASR_TIMEOUT_MS: "90000",
      FFMPEG_PATH: "/opt/homebrew/bin/ffmpeg",
    });
    assert.equal(env.ASR_URL, "http://127.0.0.1:8090");
    assert.equal(env.ASR_MAX_SECONDS, 30);
    assert.equal(env.ASR_TIMEOUT_MS, 90_000);
    assert.equal(env.FFMPEG_PATH, "/opt/homebrew/bin/ffmpeg");
    assert.equal(parseEnv({ ...base, ASR_URL: "http://ai-service:8090" }).ASR_URL, "http://ai-service:8090");

    const badUrl = "ASR_URL must be an http:// or https:// origin with no path, e.g. http://127.0.0.1:8090";
    for (const url of ["http://127.0.0.1:8090/inference", "ftp://host:8090", "http://user:pw@host:8090", "not a url", "http://*.example.com", "http://h:8090/?x=1"]) {
      assert.deepEqual(issuesOf({ ...base, ASR_URL: url }), [badUrl], url);
    }
    assert.deepEqual(issuesOf({ ...base, ASR_MAX_SECONDS: "4" }), ["ASR_MAX_SECONDS must be a whole number from 5 to 120"]);
    assert.deepEqual(issuesOf({ ...base, ASR_MAX_SECONDS: "121" }), ["ASR_MAX_SECONDS must be a whole number from 5 to 120"]);
    assert.deepEqual(issuesOf({ ...base, ASR_TIMEOUT_MS: "4999" }), ["ASR_TIMEOUT_MS must be a whole number from 5000 to 300000"]);
    for (const ffmpeg of ["bin/ffmpeg", "/usr/bin/ff mpeg", "ffmpeg; rm -rf /", "avconv"]) {
      assert.deepEqual(issuesOf({ ...base, FFMPEG_PATH: ffmpeg }), ["FFMPEG_PATH must be ffmpeg or an absolute path with no spaces"], ffmpeg);
    }
  });

  it("resolves a relative CA path from backend/", () => {
    const env = parseEnv({ DATABASE_URL: VALID_URL, DATABASE_CA_CERT_PATH: "test/fixtures/test-ca.crt", CORS_ALLOWED_ORIGINS: CORS });
    assert.equal(env.DATABASE_CA_CERT_PATH, CA);
  });

  it("refuses privileged roles", () => {
    for (const user of ["postgres", "postgres.abcdref", "supabase_admin.abcdref"]) {
      const issues = issuesOf({
        DATABASE_URL: VALID_URL.replace("agentdesk_app.abcdref", user),
        DATABASE_CA_CERT_PATH: CA, CORS_ALLOWED_ORIGINS: CORS,
      });
      assert.deepEqual(issues, ["DATABASE_URL must use the restricted runtime role, not a privileged role"]);
    }
  });

  it("never puts secret values in error messages", () => {
    const sources = [
      { DATABASE_URL: `not a url ${SECRET}`, DATABASE_CA_CERT_PATH: CA, CORS_ALLOWED_ORIGINS: CORS },
      { DATABASE_URL: `${VALID_URL}?sslmode=disable`, DATABASE_CA_CERT_PATH: CA, CORS_ALLOWED_ORIGINS: CORS },
      { DATABASE_URL: VALID_URL.replace("agentdesk_app", "postgres"), DATABASE_CA_CERT_PATH: CA, CORS_ALLOWED_ORIGINS: CORS },
      { DATABASE_URL: VALID_URL, DATABASE_CA_CERT_PATH: path.join(__dirname, "env.test.ts") },
    ];
    for (const source of sources) {
      const error = (() => {
        try {
          parseEnv(source);
        } catch (caught) {
          return caught as Error;
        }
      })();
      assert.ok(error instanceof EnvValidationError);
      for (const secret of [SECRET, "pooler.supabase.com", "abcdref", __dirname]) {
        assert.ok(!error.message.includes(secret), `message leaked ${secret}`);
      }
    }
  });
});

describe("parseAuthEnv", () => {
  const JWT = "x".repeat(48);
  const valid = { JWT_SECRET: JWT, RESEND_API_KEY: "re_test_key_123", EMAIL_FROM: "AgentDesk <no-reply@example.com>" };

  function authIssues(source: Record<string, string>): string[] {
    try {
      parseAuthEnv(source);
    } catch (error) {
      assert.ok(error instanceof EnvValidationError);
      return error.issues;
    }
    assert.fail("expected EnvValidationError");
  }

  it("requires the secret, the Resend key and the sender", () => {
    assert.deepEqual(authIssues({}), ["JWT_SECRET is required", "RESEND_API_KEY is required", "EMAIL_FROM is required"]);
  });

  it("applies defaults and returns frozen settings", () => {
    const env = parseAuthEnv(valid);
    assert.equal(env.ACCESS_TOKEN_TTL_SECONDS, 900);
    assert.equal(env.REFRESH_TOKEN_TTL_DAYS, 30);
    assert.equal(env.APP_SCHEME, "agentdesk");
    assert.equal(env.FRONTEND_URL, undefined);
    assert.equal(env.JWT_SECRET.byteLength, 48);
    assert.ok(Object.isFrozen(env));
  });

  it("rejects weak or malformed values without echoing them", () => {
    const issues = authIssues({
      JWT_SECRET: "short-secret-value",
      RESEND_API_KEY: "sk_wrong_prefix",
      EMAIL_FROM: "not-an-address",
      ACCESS_TOKEN_TTL_SECONDS: "5",
      FRONTEND_URL: "http://app.example.com/path",
      APP_SCHEME: "Bad Scheme",
    });
    assert.deepEqual(issues, [
      "JWT_SECRET must be at least 32 bytes",
      "ACCESS_TOKEN_TTL_SECONDS must be a whole number from 60 to 3600",
      "RESEND_API_KEY must start with re_",
      "EMAIL_FROM must be an address or Name <address>",
      "FRONTEND_URL must use https:// (http:// is allowed for localhost only)",
      "FRONTEND_URL must be an origin only, with no path, query, or credentials",
      "APP_SCHEME must start with a lowercase letter and use only a-z, 0-9, +, - and .",
    ]);
    for (const issue of issues) {
      for (const value of ["short-secret-value", "sk_wrong_prefix", "app.example.com"]) {
        assert.ok(!issue.includes(value), `issue leaked ${value}`);
      }
    }
  });

  it("requires FRONTEND_URL in production and keeps only its origin", () => {
    assert.deepEqual(authIssues({ ...valid, NODE_ENV: "production" }), ["FRONTEND_URL is required when NODE_ENV is production"]);
    assert.equal(parseAuthEnv({ ...valid, FRONTEND_URL: "https://app.example.com/" }).FRONTEND_URL, "https://app.example.com");
    assert.equal(parseAuthEnv({ ...valid, FRONTEND_URL: "http://localhost:8081" }).FRONTEND_URL, "http://localhost:8081");
  });
});

describe("module and startup behaviour", () => {
  it("importing config/env alone does not validate or terminate", () => {
    const result = run(["-e", 'require("./src/config/env"); console.log("still running")']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "still running");
    assert.equal(result.stderr, "");
  });

  it("invalid startup configuration exits with code 1 without listening", () => {
    const result = run(["src/index.ts"], { DATABASE_URL: `${VALID_URL}?sslmode=require`, PORT: "x" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid environment configuration/);
    assert.match(result.stderr, /PORT must be a whole number/);
    assert.match(result.stderr, /DATABASE_URL must not contain SSL parameters/);
    assert.match(result.stderr, /DATABASE_CA_CERT_PATH is required/);
    assert.match(result.stderr, /CORS_ALLOWED_ORIGINS is required/);
    assert.ok(!result.stdout.includes("API listening"));
    assert.ok(!(result.stdout + result.stderr).includes(SECRET));
  });
});
