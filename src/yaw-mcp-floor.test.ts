import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// The same one-level hop src/oam-floor.test.ts uses: authored in src/, executed
// from dist/, so resolving off import.meta.url reaches the repo root either way.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CHECKER = join(repoRoot, "scripts", "check-yaw-mcp-floor.mjs");

// The floor itself, from the checker, so the passing fixtures below follow a
// bump instead of going red until hand-edited.
const { YAW_MCP_MIN, YAW_MCP_COMPLIANCE_RANGE } = (await import(pathToFileURL(CHECKER).href)) as {
  YAW_MCP_MIN: string;
  YAW_MCP_COMPLIANCE_RANGE: string;
};

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A synthetic repo carrying only the files the checker reads. */
function fixture(files: { compliance?: string; readme?: string; claudeMd?: string }): string {
  const root = mkdtempSync(join(tmpdir(), "aws-mcp-yaw-floor-"));
  dirs.push(root);
  const devDependencies = files.compliance === undefined ? {} : { "@yawlabs/mcp-compliance": files.compliance };
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", devDependencies }));
  if (files.readme !== undefined) writeFileSync(join(root, "README.md"), files.readme);
  if (files.claudeMd !== undefined) writeFileSync(join(root, "CLAUDE.md"), files.claudeMd);
  return root;
}

/** Offline on purpose: these cases are about drift, not the registry. */
function runChecker(root: string): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, [CHECKER, "--offline", "--root", root], {
    encoding: "utf8",
    timeout: 60_000,
  });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** A --import preload URL that replaces globalThis.fetch in the child. */
const stub = (body: string) => "data:text/javascript," + encodeURIComponent(body);

/**
 * Online on purpose: the staleness half. fetch is replaced by the data-URL
 * preload above, so the registry is never contacted.
 */
function runCheckerOnline(root: string, fetchBody: string): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, ["--import", stub(fetchBody), CHECKER, "--root", root], {
    encoding: "utf8",
    timeout: 60_000,
  });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

describe("the Yaw MCP floor is consistent across this repo", () => {
  it("the real repo agrees with itself", () => {
    const r = runChecker(repoRoot);
    assert.equal(r.code, 0, `check-yaw-mcp-floor reported drift in this repo:\n${r.out}`);
    assert.match(r.out, /no drift/);
  });
});

describe("check-yaw-mcp-floor catches drift", () => {
  it("passes a tree with the pinned range and a current claim", () => {
    const root = fixture({
      compliance: YAW_MCP_COMPLIANCE_RANGE,
      readme: `Tested with Yaw MCP ${YAW_MCP_MIN} or newer.\n`,
    });
    const r = runChecker(root);
    assert.equal(r.code, 0, r.out);
  });

  it("flags a @yawlabs/mcp-compliance devDependency on another range", () => {
    const root = fixture({ compliance: "^0.19.0" });
    const r = runChecker(root);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /DRIFT: package\.json pins @yawlabs\/mcp-compliance \^0\.19\.0/);
  });

  it("does not require the devDependency at all", () => {
    const r = runChecker(fixture({ readme: `Tested with Yaw MCP ${YAW_MCP_MIN} or newer.\n` }));
    assert.equal(r.code, 0, r.out);
  });

  it("flags a README claim naming the previous floor, with file and line", () => {
    // 0.0.1 can never be the floor, so this stays a stale claim through any bump.
    const root = fixture({
      compliance: YAW_MCP_COMPLIANCE_RANGE,
      readme: "# x\n\nTested with Yaw MCP 0.0.1 or newer.\n",
    });
    const r = runChecker(root);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /README\.md:3 +says 0\.0\.1/);
  });

  it("flags a stale yaw-mcp claim in CLAUDE.md", () => {
    const root = fixture({ claudeMd: "Needs yaw-mcp 1.0.17 or newer.\n" });
    const r = runChecker(root);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /CLAUDE\.md:1 +says 1\.0\.17/);
  });

  it("does NOT flag historical mentions of older releases", () => {
    const root = fixture({
      readme:
        "Cutting @yawlabs/mcp 1.0.17 moved the grader.\n" +
        "0.20.2 is the one Yaw MCP 1.1.12 requires.\n" +
        "Yaw MCP keeps the first 100,000 bytes by default.\n" +
        "yaw-mcp set aws env.AWS_PROFILE --secret\n",
    });
    const r = runChecker(root);
    assert.equal(r.code, 0, r.out);
  });

  it("flags an unreadable package.json", () => {
    const root = fixture({});
    writeFileSync(join(root, "package.json"), "{not json");
    const r = runChecker(root);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /DRIFT: could not read package\.json/);
  });

  it("flags a missing package.json", () => {
    const root = fixture({});
    rmSync(join(root, "package.json"));
    const r = runChecker(root);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /DRIFT: could not read package\.json/);
  });

  it("flags a v-prefixed stale claim, and passes a v-prefixed current one", () => {
    // 0.0.1 can never be the floor, so this stays a stale claim through any bump.
    const stale = runChecker(
      fixture({ compliance: YAW_MCP_COMPLIANCE_RANGE, readme: "Tested with Yaw MCP v0.0.1 or later.\n" }),
    );
    assert.equal(stale.code, 1, stale.out);
    assert.match(stale.out, /says 0\.0\.1/);
    const current = runChecker(
      fixture({ compliance: YAW_MCP_COMPLIANCE_RANGE, readme: `Tested with Yaw MCP v${YAW_MCP_MIN} or newer.\n` }),
    );
    assert.equal(current.code, 0, current.out);
  });

  it("reports both drift kinds when package.json and the README disagree with the floor", () => {
    const root = fixture({ compliance: "^0.19.0", readme: "Tested with Yaw MCP 0.0.1 or newer.\n" });
    const r = runChecker(root);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /DRIFT: package\.json pins/);
    assert.match(r.out, /DRIFT: 1 Yaw MCP floor claim/);
  });
});

describe("check-yaw-mcp-floor runs from a junctioned or symlinked checkout", () => {
  // Node realpaths the main module's URL but not process.argv[1], so the old
  // resolve()-only main-module test was false from a junctioned or symlinked
  // checkout: main() never ran and the script exited 0 with no output -- a
  // silent pass of release.sh's gate.
  it("still reports drift when invoked through a junction / symlink", () => {
    const linkParent = mkdtempSync(join(tmpdir(), "aws-mcp-yaw-floor-link-"));
    dirs.push(linkParent);
    const link = join(linkParent, "scripts");
    symlinkSync(join(repoRoot, "scripts"), link, process.platform === "win32" ? "junction" : "dir");
    const root = fixture({ readme: "Tested with Yaw MCP 0.0.1 or newer.\n" });
    const r = spawnSync(process.execPath, [join(link, "check-yaw-mcp-floor.mjs"), "--offline", "--root", root], {
      encoding: "utf8",
      timeout: 60_000,
    });
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    assert.equal(r.status, 1, out);
    assert.match(out, /says 0\.0\.1/);
  });
});

describe("check-yaw-mcp-floor staleness check (online, stubbed fetch)", () => {
  // The registry is replaced by a data-URL --import preload, so no network.
  const current = () =>
    fixture({ compliance: YAW_MCP_COMPLIANCE_RANGE, readme: `Tested with Yaw MCP ${YAW_MCP_MIN} or newer.\n` });
  const registry = (version: string, compliance: string) =>
    `globalThis.fetch = async () => ({ ok: true, json: async () => ({ version: "${version}", dependencies: { "@yawlabs/mcp-compliance": "${compliance}" } }) });`;

  it("warns when the latest release is ahead of the floor", () => {
    const r = runCheckerOnline(current(), registry("99.0.0", YAW_MCP_COMPLIANCE_RANGE));
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /WARNING: @yawlabs\/mcp 99\.0\.0 is the latest/);
  });

  it("warns when the floor's mcp-compliance range has moved", () => {
    const r = runCheckerOnline(current(), registry(YAW_MCP_MIN, "9.9.9"));
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /WARNING: @yawlabs\/mcp 1\.2\.12 is the latest \(mcp-compliance 9\.9\.9\)/);
  });

  it("reports current when the floor matches the latest release", () => {
    const r = runCheckerOnline(current(), registry(YAW_MCP_MIN, YAW_MCP_COMPLIANCE_RANGE));
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /current: matches the latest @yawlabs\/mcp release/);
  });

  it("never fails when the registry cannot be reached", () => {
    const r = runCheckerOnline(
      current(),
      `globalThis.fetch = async () => { throw new Error("simulated network down"); };`,
    );
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /staleness not checked: simulated network down/);
  });
});
