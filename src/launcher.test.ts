import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// Same one-level hop src/release-metadata.test.ts uses: this file is authored in
// src/ and executed from dist/, so resolving off import.meta.url reaches the repo
// root regardless of cwd.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCHER = resolve(repoRoot, "bin", "aws-mcp.mjs");
const PACKAGE_VERSION = (JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf-8")) as { version: string })
  .version;

type Plan = "in-process" | "discover" | "handoff-node";
type RuntimePlan = (ctx: { mode: string; hostOam: string | undefined }) => Plan;
type Candidate = { path: string; version: number[] | null };
type PickNewest = (candidates: Candidate[]) => Candidate | null;

/** Pull named declarations out of the launcher source, loudly. */
function extract(patterns: RegExp[]): string {
  const source = readFileSync(LAUNCHER, "utf-8");
  return patterns
    .map((pattern) => {
      const match = source.match(pattern);
      if (!match) throw new Error(`could not extract ${pattern} from bin/aws-mcp.mjs -- renamed or reformatted?`);
      return match[0];
    })
    .join("\n");
}

const OAM_MIN_DECL = /const OAM_MIN = \[[^\]]*\];/;
const ATLEAST_DECL = /function atLeast\(v, min\) \{[\s\S]*?\n\}/;

/**
 * Evaluate the REAL `runtimePlan` source, together with the declarations it
 * closes over, without importing the launcher.
 *
 * Why not import it: the launcher's module body resolves a runtime at import
 * time and either spawns oam or imports the server, so importing it from a
 * test would launch a server. Making it importable would mean gating that body
 * behind an entry-point check -- a behaviour change to a shipped runtime
 * artifact whose failure mode (the guard reads false under an npm shim, and the
 * launcher silently does nothing) is worse than the gap this closes. This is
 * the same idiom tailscale-mcp's launcher test uses.
 *
 * Extracting the text exercises the shipped logic rather than a copy that can
 * drift, and a failed extraction is a loud assertion, not a silent skip.
 */
function loadRuntimePlan(): RuntimePlan {
  const pieces = extract([
    OAM_MIN_DECL,
    /function parseVersion\(text\) \{[\s\S]*?\n\}/,
    ATLEAST_DECL,
    /function runtimePlan\(\{ mode, hostOam \}\) \{[\s\S]*?\n\}/,
  ]);
  return new Function(`${pieces}\nreturn runtimePlan;`)() as RuntimePlan;
}

function loadPickNewest(): { pickNewest: PickNewest; floor: number[] } {
  const pieces = extract([OAM_MIN_DECL, ATLEAST_DECL, /function pickNewest\(candidates\) \{[\s\S]*?\n\}/]);
  return new Function(`${pieces}\nreturn { pickNewest, floor: OAM_MIN };`)() as {
    pickNewest: PickNewest;
    floor: number[];
  };
}

describe("launcher runtimePlan()", () => {
  const runtimePlan = loadRuntimePlan();

  it("serves in-process when already hosted on an oam at or above the floor", () => {
    // The bug this exists for: a host that launches `oam run bin/aws-mcp.mjs`
    // got a SECOND oam, because the launcher discovered and spawned one without
    // asking what it was already running on. `auto` and `oam` both have to take
    // the shortcut -- `oam` demands oam, and the host already is one.
    //
    // 0.29.0 pins the floor as inclusive (it IS the supported release), and
    // 0.100.0 pins a numeric compare: it sorts BEFORE 0.29.0 as a string, so a
    // compare over the raw text would treat a newer oam as too old.
    for (const mode of ["auto", "oam"]) {
      for (const hostOam of ["0.29.0", "0.29.1", "0.30.0", "0.100.0", "1.0.0", "0.29.0-dev"]) {
        assert.equal(runtimePlan({ mode, hostOam }), "in-process", `mode=${mode} hostOam=${hostOam}`);
      }
    }
  });

  it("never serves in-process on a host oam below the floor", () => {
    // Below the floor the host must hand off. Serving there was the bug: an oam
    // older than 0.9.0 runs this server's CLI arguments through a shell, and
    // anything older than the latest release is not what the server is
    // verified on.
    for (const mode of ["auto", "oam"]) {
      // 0.28.x is below the floor, 0.28.1 pins the patch-position compare;
      // 0.28.0 is the previous release and the just-below case: the case that
      // matters on each bump, because the previous release stops being served
      // the moment the floor moves past it. 0.28.0-dev, 0.27.1, 0.27.0, 0.26.1,
      // 0.26.0, 0.25.0, 0.24.1, 0.24.0, 0.23.1, 0.23.0, 0.22.0, the 0.21.x and
      // 0.20.x lines, and the 0.19.x and 0.18.x lines sit below it too.
      for (const hostOam of [
        "0.28.1",
        "0.28.1-dev",
        "0.28.0",
        "0.28.0-dev",
        "0.27.1",
        "0.27.0",
        "0.25.0",
        "0.24.1",
        "0.24.0",
        "0.23.1",
        "0.23.0",
        "0.22.0",
        "0.21.2",
        "0.21.1",
        "0.21.0",
        "0.20.2",
        "0.20.1",
        "0.20.0",
        "0.19.5",
        "0.19.4",
        "0.19.1",
        "0.19.0",
        "0.18.1",
        "0.18.0",
        "0.17.0",
        "0.16.4",
        "0.9.0",
        "0.8.2",
        "0.0.1",
      ]) {
        assert.equal(runtimePlan({ mode, hostOam }), "discover", `mode=${mode} hostOam=${hostOam}`);
      }
    }
  });

  it("discovers as before on Node, where process.versions has no oam key", () => {
    // An unreadable value must not count as "new enough" either: that would
    // skip discovery on a host that never proved it is a supported oam.
    for (const mode of ["auto", "oam"]) {
      for (const hostOam of [undefined, "", "dev"]) {
        assert.equal(runtimePlan({ mode, hostOam }), "discover", `mode=${mode} hostOam=${hostOam}`);
      }
    }
  });

  it("runs AWS_MCP_RUNTIME=node on Node: in-process on a Node host, handed off from any oam host", () => {
    assert.equal(runtimePlan({ mode: "node", hostOam: undefined }), "in-process");
    for (const hostOam of [
      "0.8.2",
      "0.15.2",
      "0.18.0",
      "0.19.5",
      "0.20.2",
      "0.21.1",
      "0.22.0",
      "0.25.0",
      "0.27.0",
      "0.28.0",
      "0.29.0",
      "1.0.0",
      "dev",
    ]) {
      assert.equal(runtimePlan({ mode: "node", hostOam }), "handoff-node", `hostOam=${hostOam}`);
    }
  });
});

describe("launcher pickNewest()", () => {
  const { pickNewest, floor } = loadPickNewest();
  const at = (path: string, version: number[] | null): Candidate => ({ path, version });

  it("pins the floor to the latest oam release", () => {
    assert.deepEqual(floor, [0, 29, 0]);
  });

  it("takes the newest usable oam, not the first one found", () => {
    // The bug: discovery stopped at the first binary that existed, so an older
    // copy in an earlier location (the installed dir is searched before PATH)
    // hid a newer one later.
    const chosen = pickNewest([at("installed", [0, 29, 0]), at("path-a", [0, 30, 0]), at("path-b", [0, 29, 9])]);
    assert.equal(chosen?.path, "path-a");
  });

  it("compares numerically and keeps search order on a tie", () => {
    assert.equal(pickNewest([at("a", [0, 29, 0]), at("b", [0, 100, 0])])?.path, "b");
    assert.equal(pickNewest([at("first", [0, 29, 0]), at("second", [0, 29, 0])])?.path, "first");
  });

  it("skips binaries below the floor or with no readable version", () => {
    assert.equal(pickNewest([at("old", [0, 9, 0]), at("broken", null), at("good", [0, 29, 0])])?.path, "good");
    assert.equal(pickNewest([at("old", [0, 28, 0]), at("broken", null)]), null);
    assert.equal(pickNewest([at("old", [0, 24, 0]), at("broken", null)]), null);
    assert.equal(pickNewest([at("old", [0, 22, 0]), at("broken", null)]), null);
    assert.equal(pickNewest([at("old", [0, 21, 2]), at("broken", null)]), null);
    assert.equal(pickNewest([at("old", [0, 21, 1]), at("broken", null)]), null);
    assert.equal(pickNewest([at("old", [0, 21, 0]), at("broken", null)]), null);
    assert.equal(pickNewest([at("old", [0, 20, 2]), at("broken", null)]), null);
    assert.equal(pickNewest([at("old", [0, 19, 5]), at("broken", null)]), null);
    assert.equal(pickNewest([at("old", [0, 19, 1]), at("broken", null)]), null);
    assert.equal(pickNewest([at("old", [0, 18, 9]), at("broken", null)]), null);
    assert.equal(pickNewest([]), null);
  });
});

type Remedy = (ctx: {
  passedOver: (number[] | null)[];
  overrideMissing: boolean;
  shim: string | null;
  platform?: string;
  arch?: string;
}) => string;

describe("launcher remedyFor()", () => {
  const remedyFor = new Function(
    `${extract([OAM_MIN_DECL, /function selfUpdateAdvice\(\) \{[\s\S]*?\n\}/, /function remedyFor\(\{[^)]*\}\) \{[\s\S]*?\n\}/])}\nreturn remedyFor;`,
  )() as Remedy;
  const base = { passedOver: [], overrideMissing: false, shim: null, platform: "win32", arch: "x64" };

  it("sends an outdated oam to self-update, with the ssh-keygen note, not to the website", () => {
    const r = remedyFor({ ...base, passedOver: [[0, 23, 0]] });
    assert.match(r, /Run `oam self-update` to get oam 0\.29\.0 or newer/);
    assert.match(r, /ssh-keygen 8\.1 or later/);
    assert.doesNotMatch(r, /oamjs\.org/);
    assert.match(r, /AWS_MCP_RUNTIME=node/);
  });

  it("does not tell an unrunnable binary to update", () => {
    const r = remedyFor({ ...base, passedOver: [null] });
    assert.match(r, /executable oam binary for this platform/);
    assert.doesNotMatch(r, /self-update|oamjs\.org/);
  });

  it("names a missing OAM_BIN", () => {
    const r = remedyFor({ ...base, overrideMissing: true });
    assert.match(r, /Point OAM_BIN at an existing oam binary/);
    assert.doesNotMatch(r, /oamjs\.org/);
  });

  it("offers the install URL only when no oam was found at all", () => {
    assert.match(remedyFor(base), /Install oam from https:\/\/oamjs\.org/);
    assert.doesNotMatch(remedyFor({ ...base, shim: "C:\\x\\oam.cmd" }), /oamjs\.org/);
  });

  it("never offers an install on linux-arm64, where oam publishes no build", () => {
    const r = remedyFor({ ...base, platform: "linux", arch: "arm64" });
    assert.match(r, /no build for linux-arm64/);
    assert.doesNotMatch(r, /oamjs\.org/);
    assert.match(remedyFor({ ...base, platform: "linux", arch: "x64" }), /oamjs\.org/);
  });
});

describe("launcher childEnv()", () => {
  type ChildEnv = (
    env: Record<string, string | undefined>,
    hostOam: string | undefined,
    win?: boolean,
  ) => Record<string, string>;
  const childEnv = new Function(
    `${extract([/function childEnv\(env = process\.env, hostOam = process\.versions\.oam, win = process\.platform === "win32"\) \{[\s\S]*?\n\}/])}\nreturn childEnv;`,
  )() as ChildEnv;

  it("on Windows, scrubs NODE_OPTIONS in any casing and leaves one canonical key", () => {
    const env = childEnv(
      { PATH: "p", Node_Options: "--max-old-space-size=4096 --permission --allow-net" },
      "0.18.0",
      true,
    );
    assert.equal(env.NODE_OPTIONS, "--max-old-space-size=4096");
    assert.equal("Node_Options" in env, false, "the original spelling must not ride along with the scrubbed value");
    const dropped = childEnv({ node_options: "--permission --allow-child-process" }, "0.18.0", true);
    assert.deepEqual(Object.keys(dropped), [], "an all-permission value is dropped in its own spelling too");
  });

  it("on POSIX, a differently-cased name is a different variable and is left alone", () => {
    const original = { node_options: "--permission" };
    assert.equal(childEnv(original, "0.18.0", false), original);
  });

  it("strips oam's inherited permission flags from NODE_OPTIONS on an oam host", () => {
    const env = childEnv(
      {
        PATH: "p",
        NODE_OPTIONS: "--max-old-space-size=4096 --permission --allow-net --allow-env=HOME,PATH --allow-fs-read=*",
      },
      "0.18.0",
    );
    assert.equal(env.NODE_OPTIONS, "--max-old-space-size=4096");
    assert.equal(env.PATH, "p");
  });

  it("drops the unquoted rest of a permission path with a space, and keeps quoted options whole", () => {
    // oam (like node's copyPermissionModelFlagsToEnv) appends the flag as
    // spelled, unquoted, so a path holding a space arrives as two tokens.
    const env = childEnv(
      {
        NODE_OPTIONS:
          '--require "C:\\a b\\hook.js" --allow-fs-read=C:\\Program Files\\x --permission --title="x y" "--allow-fs-write=C:\\q r"',
      },
      "0.18.0",
    );
    assert.equal(env.NODE_OPTIONS, '--require "C:\\a b\\hook.js" --title="x y"');
  });

  it("drops NODE_OPTIONS entirely when nothing else was in it", () => {
    const env = childEnv({ PATH: "p", NODE_OPTIONS: "--permission --allow-child-process" }, "0.18.0");
    assert.equal("NODE_OPTIONS" in env, false);
  });

  it("leaves a Node host's NODE_OPTIONS alone", () => {
    const original = { NODE_OPTIONS: "--permission --allow-net" };
    assert.equal(childEnv(original, undefined), original);
  });
});

describe("launcher discovery", () => {
  it("searches OAM_INSTALL_DIR first when it is set", () => {
    const src = extract([/function pathKey\(p\) \{[\s\S]*?\n\}/, /function discoverOamPaths\(\) \{[\s\S]*?\n\}/]);
    const isWin = process.platform === "win32";
    const exe = isWin ? "oam.exe" : "oam";
    const custom = mkdtempSync(join(tmpdir(), "aws-mcp-oam-install-"));
    const home = mkdtempSync(join(tmpdir(), "aws-mcp-oam-home-"));
    writeFileSync(join(custom, exe), "");
    const fakeProcess = { env: { OAM_INSTALL_DIR: custom, LOCALAPPDATA: home, PATH: "" } };
    const discover = new Function(
      "existsSync",
      "realpathSync",
      "homedir",
      "join",
      "delimiter",
      "process",
      `const isWin = ${isWin}; const exe = ${JSON.stringify(exe)};\n${src}\nreturn discoverOamPaths;`,
    )(existsSync, realpathSync, () => home, join, delimiter, fakeProcess) as () => string[];
    assert.deepEqual(discover(), [join(custom, exe)]);
    fakeProcess.env.OAM_INSTALL_DIR = "";
    assert.deepEqual(discover(), [], "unset, the custom directory is not searched");
  });
});

type LauncherRun = { stdout: string; stderr: string; code: number | null };

/**
 * Run the REAL bin under Node, optionally posing as oam by preloading a
 * `process.versions.oam` key, and return what it wrote.
 *
 * The unit tests above prove the decision; these prove the launcher WIRES it
 * -- that the call site actually reads `process.versions.oam` -- which no
 * amount of testing `runtimePlan` in isolation can. A real oam cannot be
 * assumed on every box this suite runs on, and the preload changes exactly the
 * one fact the launcher branches on.
 *
 * OAM_BIN is pinned to the Node binary running this test, which makes the two
 * outcomes unmistakable without a real oam. In-process, `--version` reaches
 * dist/index.js and prints the package version with exit 0. On the discovery
 * path, the pinned Node answers `--version` with v22.x, which clears the floor,
 * so it is chosen and the launcher spawns `node run <entry>` -- which has no
 * `run` subcommand, prints no version and exits non-zero. A usable OAM_BIN is
 * taken before discovery runs, so a real oam on the developer's box is never
 * reached either.
 *
 * Env is a whitelist so an AWS_MCP_* var exported by the developer's shell
 * cannot change what is being asserted.
 */
function runLauncher(
  hostOam: string | undefined,
  extraEnv: Record<string, string> = {},
  extraPreload = "",
): Promise<LauncherRun> {
  // Every run also reports, at exit, what the LAUNCHER process's argv[1] ended
  // up as. runInProcess points it at dist/index.js; a handoff leaves it on the
  // launcher. That is the only way to tell "served in-process" from "handed
  // off to a child that printed the same version".
  const exitMarker = `import { writeSync } from "node:fs"; process.on("exit", () => { try { writeSync(2, "LAUNCHER_ARGV1=" + process.argv[1] + "\\n"); } catch {} });`;
  const posing =
    hostOam === undefined
      ? ""
      : `Object.defineProperty(process.versions, "oam", { value: ${JSON.stringify(hostOam)}, enumerable: true });`;
  const preload = ["--import", `data:text/javascript,${encodeURIComponent(`${exitMarker}${posing}${extraPreload}`)}`];
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [...preload, LAUNCHER, "--version"], {
      env: { PATH: process.env.PATH ?? "", OAM_BIN: process.execPath, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    // `close` rather than `exit`, so both pipes have drained before asserting.
    child.on("close", (code) => resolvePromise({ stdout, stderr, code }));
  });
}

describe("launcher on an oam host", () => {
  // No skip-without-a-build guard: this suite only ever runs as dist/*.test.js
  // after `npm run build`, and the same build that emitted this file emitted
  // the dist/index.js the in-process path imports.
  //
  // Each case boots one to three Node processes, and a bare Node start has been
  // measured at ~11s on a contended Windows box.
  const timeout = 45_000;

  const servedInProcess = (run: LauncherRun) => run.code === 0 && run.stdout.trim() === PACKAGE_VERSION;

  it("control: on plain Node the launcher still discovers and spawns", { timeout }, async () => {
    // Without this, the in-process cases below would also pass for a launcher
    // that ALWAYS runs in-process and never uses oam at all.
    const run = await runLauncher(undefined);
    assert.equal(servedInProcess(run), false, `expected a spawn, got ${JSON.stringify(run)}`);
    assert.notEqual(run.code, 0);
  });

  it("serves in-process instead of spawning a nested oam", { timeout }, async () => {
    const envs: Record<string, string>[] = [{}, { AWS_MCP_RUNTIME: "oam" }];
    for (const extraEnv of envs) {
      const run = await runLauncher("0.29.0", extraEnv);
      assert.equal(servedInProcess(run), true, `${JSON.stringify(extraEnv)} -> ${JSON.stringify(run)}`);
      assert.match(run.stderr, /LAUNCHER_ARGV1=.*dist[\\/]index\.js/);
    }
  });

  it("still discovers when the host oam is below the floor", { timeout }, async () => {
    const run = await runLauncher("0.28.0");
    assert.equal(servedInProcess(run), false, `a below-floor host must not shortcut, got ${JSON.stringify(run)}`);
    assert.notEqual(run.code, 0);
    // A spawned child failing, not the launcher diagnosing: every launcher
    // message starts with `aws-mcp: `.
    assert.doesNotMatch(run.stderr, /^aws-mcp: /m);
  });
});

describe("launcher with no usable oam", () => {
  const timeout = 45_000;

  /**
   * An environment with no oam anywhere: HOME and LOCALAPPDATA point at an
   * empty directory, so the installed locations are empty, and PATH holds only
   * the directory of the Node running this test. Keeps a real oam on the
   * developer's box out of reach.
   */
  function isolated(extra: Record<string, string> = {}): Record<string, string> {
    const empty = mkdtempSync(join(tmpdir(), "aws-mcp-launcher-home-"));
    return {
      PATH: dirname(process.execPath),
      USERPROFILE: empty,
      HOME: empty,
      LOCALAPPDATA: empty,
      ...extra,
    };
  }

  it("names an OAM_BIN that does not exist instead of falling back silently", { timeout }, async () => {
    const run = await runLauncher(undefined, isolated({ OAM_BIN: join(tmpdir(), "no-such-dir", "oam.exe") }));
    assert.equal(run.code, 0, JSON.stringify(run));
    assert.equal(run.stdout.trim(), PACKAGE_VERSION);
    assert.match(run.stderr, /^aws-mcp: OAM_BIN=.*does not exist; using Node instead\.$/m);
  });

  it("hands a below-floor oam host off to Node rather than serving on it", { timeout }, async () => {
    const run = await runLauncher("0.9.0", isolated({ OAM_BIN: join(tmpdir(), "no-such-dir", "oam.exe") }));
    assert.equal(run.code, 0, JSON.stringify(run));
    assert.equal(run.stdout.trim(), PACKAGE_VERSION, "the Node child must still serve");
    assert.match(
      run.stderr,
      /this process is oam 0\.9\.0, older than 0\.29\.0, and no newer oam was found; running on .*node/,
    );
    // Served by the child, not in the launcher process: argv[1] was never
    // pointed at dist/index.js.
    assert.match(run.stderr, /LAUNCHER_ARGV1=.*aws-mcp\.mjs/);
  });

  it("refuses to serve on a below-floor oam host when there is no Node either", { timeout }, async () => {
    const empty = isolated();
    const noNode = mkdtempSync(join(tmpdir(), "aws-mcp-launcher-nopath-"));
    const run = await runLauncher("0.9.0", { ...empty, PATH: noNode, OAM_BIN: join(noNode, "oam.exe") });
    assert.equal(run.code, 1, JSON.stringify(run));
    assert.equal(run.stdout.trim(), "", "nothing may be served");
    assert.match(run.stderr, /no Node was found on PATH/);
  });

  it("names AWS_MCP_RUNTIME=node, not a self-update, when a supported oam host has no Node", { timeout }, async () => {
    // The supported-host handoff carries an EMPTY reason. It used to be spliced
    // in anyway ("aws-mcp: , and no Node was found...") and followed by
    // self-update advice that cannot help a host already at the floor.
    const noNode = mkdtempSync(join(tmpdir(), "aws-mcp-launcher-nopath-"));
    const run = await runLauncher("0.29.0", { ...isolated(), PATH: noNode, AWS_MCP_RUNTIME: "node" });
    assert.equal(run.code, 1, JSON.stringify(run));
    assert.equal(run.stdout.trim(), "", "nothing may be served");
    assert.match(run.stderr, /^aws-mcp: AWS_MCP_RUNTIME=node was requested, but no Node was found on PATH/m);
    assert.doesNotMatch(run.stderr, /aws-mcp: ,/);
    assert.doesNotMatch(run.stderr, /self-update/);
  });

  it("hands AWS_MCP_RUNTIME=node off to Node even on a supported oam host", { timeout }, async () => {
    // At the floor, so this is the supported-host branch: a handoff with no
    // below-floor reason. (It used 0.15.2, which each floor bump since has made a
    // below-floor host, so the branch the name promises went untested.)
    const run = await runLauncher("0.29.0", isolated({ AWS_MCP_RUNTIME: "node" }));
    assert.equal(run.code, 0, JSON.stringify(run));
    assert.equal(run.stdout.trim(), PACKAGE_VERSION);
    assert.match(run.stderr, /LAUNCHER_ARGV1=.*aws-mcp\.mjs/);
    assert.doesNotMatch(run.stderr, /older than/, "a supported host hands off without a below-floor reason");
  });

  it("still falls back when the chosen oam fails to spawn on an oam host", { timeout }, async () => {
    // The chosen binary passed its --version probe and then could not be
    // spawned (deleted or replaced in between). A failed spawn emits 'error'
    // and then 'close' with the negative errno, and on an oam host the launcher
    // waits for 'close' -- so an unguarded close handler exited the launcher
    // mid-fallback and nothing served. The preload makes the FIRST spawn target
    // a path that does not exist; the Node fallback spawns normally.
    const failFirstSpawn = [
      'import childProcess from "node:child_process";',
      'import { syncBuiltinESMExports } from "node:module";',
      "const realSpawn = childProcess.spawn;",
      "let failed = false;",
      "childProcess.spawn = function (cmd, args, opts) {",
      "  if (failed) return realSpawn.call(this, cmd, args, opts);",
      "  failed = true;",
      '  return realSpawn.call(this, cmd + ".does-not-exist", args, opts);',
      "};",
      "syncBuiltinESMExports();",
    ].join("\n");
    const run = await runLauncher("0.9.0", isolated({ OAM_BIN: process.execPath }), failFirstSpawn);
    assert.equal(run.code, 0, JSON.stringify(run));
    assert.equal(run.stdout.trim(), PACKAGE_VERSION, "the Node fallback must still serve");
    assert.match(run.stderr, /failed to launch oam at .*using Node instead/);
    // The handoff reason names the failed launch; "no newer oam was found" is
    // false here -- one was found, it just would not start.
    assert.match(run.stderr, /older than 0\.29\.0, and the newer oam at .* could not be launched; running on /);
    assert.doesNotMatch(run.stderr, /no newer oam was found/);
  });
});
