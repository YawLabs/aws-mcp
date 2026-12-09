import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { _resetSession } from "../session.js";
import { sessionTools } from "./session.js";

const setTool = sessionTools.find((t) => t.name === "aws_session_set");
const getTool = sessionTools.find((t) => t.name === "aws_session_get");
const clearTool = sessionTools.find((t) => t.name === "aws_session_clear");
if (!setTool || !getTool || !clearTool) throw new Error("sessionTools missing expected entries");

const savedEnv = { ...process.env };

// Restore per key rather than `process.env = { ...savedEnv }`: reassigning
// swaps Node's env proxy for a plain object, so later writes would stop
// reaching the real environment (child processes, os.homedir()) and Windows'
// case-insensitive lookup would be gone for the rest of the file.
function restoreEnv(): void {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  for (const [k, v] of Object.entries(savedEnv)) if (process.env[k] !== v) process.env[k] = v;
}

beforeEach(() => {
  _resetSession();
  delete process.env.AWS_PROFILE;
  // getProfile honours AWS_DEFAULT_PROFILE too; an ambient one would turn
  // every "profileSource: default" assertion below red.
  delete process.env.AWS_DEFAULT_PROFILE;
  delete process.env.AWS_REGION;
  delete process.env.AWS_DEFAULT_REGION;
});

afterEach(() => {
  _resetSession();
  restoreEnv();
});

type SessionData = {
  profile: string;
  region: string;
  profileSource: "session" | "env" | "default";
  regionSource: "session" | "env" | "default";
};

describe("aws_session_set", () => {
  it("errors when neither profile nor region is provided", async () => {
    const r = (await setTool.handler({})) as { ok: boolean; error?: string; errorKind?: string };
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /Nothing to set/);
    assert.equal(r.errorKind, "bad_input");
  });

  it("sets profile and returns new state with source='session'", async () => {
    const r = (await setTool.handler({ profile: "prod" })) as { ok: boolean; data: SessionData };
    assert.equal(r.ok, true);
    assert.equal(r.data.profile, "prod");
    assert.equal(r.data.profileSource, "session");
    // Region is untouched — still default
    assert.equal(r.data.region, "us-east-1");
    assert.equal(r.data.regionSource, "default");
  });

  it("sets region without touching profile", async () => {
    const r = (await setTool.handler({ region: "us-west-2" })) as { ok: boolean; data: SessionData };
    assert.equal(r.ok, true);
    assert.equal(r.data.region, "us-west-2");
    assert.equal(r.data.regionSource, "session");
    assert.equal(r.data.profileSource, "default");
  });

  it("sets both profile and region in one call", async () => {
    const r = (await setTool.handler({ profile: "staging", region: "eu-west-1" })) as {
      ok: boolean;
      data: SessionData;
    };
    assert.equal(r.ok, true);
    assert.equal(r.data.profile, "staging");
    assert.equal(r.data.region, "eu-west-1");
  });

  it("rejects empty-string profile via underlying validator", async () => {
    const r = (await setTool.handler({ profile: "" })) as { ok: boolean; error?: string; errorKind?: string };
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /cannot be empty/);
    assert.equal(r.errorKind, "bad_input");
  });

  it("rejects whitespace-only region", async () => {
    const r = (await setTool.handler({ region: "   " })) as { ok: boolean; error?: string };
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /cannot be empty/);
  });

  it("is atomic: valid profile + invalid region rejects without partially mutating profile", async () => {
    const r = (await setTool.handler({ profile: "prod", region: "US_WEST_2!" })) as {
      ok: boolean;
      error?: string;
      errorKind?: string;
    };
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /Invalid region/);
    assert.equal(r.errorKind, "bad_input");
    // The valid profile must NOT have been applied -- otherwise the ok:false
    // response would lie about leaving session state unchanged.
    const state = (await getTool.handler({})) as { data: SessionData };
    assert.equal(state.data.profile, "default");
    assert.equal(state.data.profileSource, "default");
  });
});

describe("aws_session_clear", () => {
  it("clears both when called with no args", async () => {
    await setTool.handler({ profile: "override", region: "us-west-2" });
    const r = (await clearTool.handler({})) as { ok: boolean; data: SessionData };
    assert.equal(r.ok, true);
    assert.equal(r.data.profile, "default");
    assert.equal(r.data.region, "us-east-1");
    assert.equal(r.data.profileSource, "default");
    assert.equal(r.data.regionSource, "default");
  });

  it("clears only the profile when profile: true", async () => {
    await setTool.handler({ profile: "override", region: "us-west-2" });
    const r = (await clearTool.handler({ profile: true })) as { ok: boolean; data: SessionData };
    assert.equal(r.data.profile, "default");
    assert.equal(r.data.region, "us-west-2");
    assert.equal(r.data.profileSource, "default");
    assert.equal(r.data.regionSource, "session");
  });

  it("clears only the region when region: true", async () => {
    await setTool.handler({ profile: "override", region: "us-west-2" });
    const r = (await clearTool.handler({ region: true })) as { ok: boolean; data: SessionData };
    assert.equal(r.data.profile, "override");
    assert.equal(r.data.region, "us-east-1");
  });

  it("ignores profile: false / region: false (matches set semantics)", async () => {
    await setTool.handler({ profile: "override", region: "us-west-2" });
    const r = (await clearTool.handler({ profile: false, region: false })) as { ok: boolean; data: SessionData };
    // Both explicit false means 'don't clear either'; session stays intact.
    assert.equal(r.data.profile, "override");
    assert.equal(r.data.region, "us-west-2");
  });
});

describe("aws_session_get", () => {
  it("returns defaults when nothing is set", async () => {
    const r = (await getTool.handler({})) as { ok: boolean; data: SessionData };
    assert.equal(r.ok, true);
    assert.equal(r.data.profile, "default");
    assert.equal(r.data.region, "us-east-1");
    assert.equal(r.data.profileSource, "default");
    assert.equal(r.data.regionSource, "default");
  });

  it("reflects env vars when present", async () => {
    process.env.AWS_PROFILE = "env-prof";
    process.env.AWS_REGION = "ap-northeast-1";
    const r = (await getTool.handler({})) as { ok: boolean; data: SessionData };
    assert.equal(r.data.profile, "env-prof");
    assert.equal(r.data.region, "ap-northeast-1");
    assert.equal(r.data.profileSource, "env");
    assert.equal(r.data.regionSource, "env");
  });

  it("reflects session override after aws_session_set", async () => {
    await setTool.handler({ profile: "override", region: "ca-central-1" });
    const r = (await getTool.handler({})) as { ok: boolean; data: SessionData };
    assert.equal(r.data.profile, "override");
    assert.equal(r.data.region, "ca-central-1");
    assert.equal(r.data.profileSource, "session");
    assert.equal(r.data.regionSource, "session");
  });
});
