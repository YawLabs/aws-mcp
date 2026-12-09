#!/usr/bin/env node
/**
 * Runtime launcher for @yawlabs/aws-mcp.
 *
 * Prefers the newest usable oam runtime (https://oamjs.org) and falls back to
 * Node. It never serves on an oam older than the floor below.
 *
 *
 * WHY THE FALLBACK COSTS NOTHING
 * npm has already started Node to run this launcher, so falling back is a
 * plain `import()` of the server into THIS process: no extra spawn, no extra
 * startup, byte-identical to invoking dist/index.js directly. Finding the
 * candidates is stat-only, so a machine without oam never pays for a
 * subprocess.
 *
 * WHAT THE OAM PATH COSTS
 * Reaching oam through an npm `bin` means Node boots first, every oam binary
 * found is asked for its version, and then oam boots to serve -- so the
 * launcher is slower than pointing a host at oam directly. Measured on
 * npmjs-mcp (windows-arm64, n=12 medians, spawn to first MCP initialize):
 * oam 116ms, node 172ms, launcher 243ms. It exists for `npx` convenience.
 *
 * For an MCP host config, point straight at oam and skip this file:
 *   { "command": "oam", "args": ["run", "<abs>/dist/index.js"] }
 *
 * WHICH OAM
 * OAM_BIN, when set and usable, is used as given. Otherwise every oam binary
 * discovery can see -- the installed locations, then PATH -- is asked for its
 * version, and the NEWEST one at or above the floor wins; a tie keeps search
 * order. Taking the first binary found instead let a stale copy early in the
 * search order hide a current one later: with oam 0.9.0 installed in ~/.oam/bin
 * and 0.15.2 on PATH, the launcher bound to 0.9.0 because installed locations
 * are searched first.
 *
 * An OAM_BIN that does not exist, is below the floor, or will not run is named
 * on stderr and discovery carries on. It used to stop everything silently: a
 * typo in OAM_BIN meant Node, with no hint why.
 *
 * ALREADY RUNNING ON OAM
 * A host can resolve this package's `bin` and launch `oam run <this file>`
 * instead of `node <this file>` -- Yaw MCP does, and so does oam's sidecar
 * regression matrix. When `process.versions.oam` clears the floor, the server
 * is imported into THIS process exactly as the Node fallback is -- no
 * discovery, no `oam --version` probe, no second oam.
 *
 * A host oam BELOW the floor never serves. It used to, whenever discovery came
 * up empty. It now hands the server off to the newest usable oam, or to Node
 * found on PATH, or exits with an error when there is neither.
 *
 * That handoff PIPES stdio rather than inheriting it. Before 0.9.0 oam treated
 * `stdio: 'inherit'` as `'pipe'`, so an inherited handoff from such a host
 * connected the child to pipes nobody reads: measured with a real oam 0.8.2
 * host, the MCP handshake never answered. Piping the streams explicitly
 * completes it, to both oam and Node. A Node host keeps `inherit`, which hands
 * over the same fds untouched.
 *
 * NO SANDBOX HERE -- DELIBERATELY
 * oam's `--permission` is genuinely useful, but not for this server. Its
 * endpoints are not a fixed set: SSO device authorization resolves to
 * `device.sso.<region>.amazonaws.com` and the portal to `<org>.awsapps.com`,
 * both chosen at run time from the caller's profile, and every regional service
 * endpoint is reachable through `aws_call`. Covering that means `--allow-net`
 * bare. It also shells out to the `aws` CLI on essentially every tool, so
 * `--allow-child-process` is mandatory, and the CLI needs the filesystem for
 * ~/.aws/config and the SSO cache. The sandbox would end up granting everything
 * it gates, so it is not offered rather than shipped as security theatre. Under
 * oam (since 0.18.0) it would also reach the CLI itself: a child of a `--permission`
 * process gets the permission flags appended to its NODE_OPTIONS, and a list
 * `--allow-env` leaves the child only the variables it names -- so the aws CLI
 * would lose the environment it inherits (SYSTEMROOT on Windows, HOME, the
 * AWS_* settings) and break.
 *
 * MINIMUM OAM VERSION
 * The floor, bumped to each new oam release. Currently 0.23.1, verified on it:
 * full MCP handshake listing all 30 tools, a local tool call and the aws_script
 * sandbox check (2026-12-08, oam 0.23.1 aarch64-pc-windows-msvc, the installed
 * ~/.oam/bin/oam.exe, run as OAM_BIN). It is a FLOOR, not a pin: the
 * launcher runs the newest oam it finds at or above it, and falls back to Node
 * rather than serving on an older one -- which is the point, because an older oam
 * is not what this server is verified on.
 * The floor is not cosmetic: before 0.9.0 `child_process.execFile` ran its
 * arguments through a SHELL, `exec` accepted `timeout` and ignored it,
 * `spawnSync` truncated at `maxBuffer` while reporting success, and
 * `stdio: 'inherit'`/`'ignore'` both behaved as `'pipe'`. This server shells
 * out to a CLI on its main paths, so those were reachable bugs rather than
 * theoretical ones: an argument containing shell metacharacters was re-split
 * and executed.
 *
 * SELECTION
 *   AWS_MCP_RUNTIME=auto   newest usable oam, else Node (default)
 *   AWS_MCP_RUNTIME=oam    newest usable oam, else exit with an error
 *                          (already running on oam at the floor satisfies it)
 *   AWS_MCP_RUNTIME=node   Node: in THIS process on Node, handed off to Node
 *                          on PATH when THIS process is oam
 *   OAM_BIN=/path/to/oam   use this oam when it is usable, before discovery
 * The value is case-insensitive; anything else behaves like `auto`.
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, realpathSync, writeSync } from "node:fs";
import { constants, homedir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The oam release this server is verified on; the launcher never serves below
 * it. See MINIMUM OAM VERSION above.
 */
const OAM_MIN = [0, 23, 1];

/**
 * Bound on each `oam --version` probe. A healthy oam answers in milliseconds;
 * the bound only exists so a wedged binary on PATH cannot hang the launch.
 */
const VERSION_PROBE_TIMEOUT_MS = 5_000;

// Two forms, deliberately. `import()` on Windows REJECTS a bare `C:\...` path
// with ERR_UNSUPPORTED_ESM_URL_SCHEME (it reads `c:` as a protocol), so the
// in-process fallback must use the file:// URL. spawn() needs a real path.
const SERVER_URL = new URL("../dist/index.js", import.meta.url);
const SERVER_ENTRY = fileURLToPath(SERVER_URL);
const isWin = process.platform === "win32";
const exe = isWin ? "oam.exe" : "oam";

/** Identity for de-duplicating paths: resolved, and case-folded on Windows. */
function pathKey(p) {
  let key = p;
  try {
    key = realpathSync(p);
  } catch {
    // Unresolvable: fall back to the literal path.
  }
  return isWin ? key.toLowerCase() : key;
}

/**
 * Every oam binary discovery can see, in search order, de-duplicated. Stat-only,
 * never a subprocess.
 *
 * Installed locations come BEFORE PATH, so when two binaries report the same
 * version the installed copy wins the tie -- a dev build on PATH is replaced
 * underneath running processes by cargo. Both forms are checked on Windows: the
 * installer defaults to %LOCALAPPDATA%\oam\bin there, but oam's docs name
 * ~/.oam/bin first. OAM_INSTALL_DIR is the installer's own target directory
 * (the bin dir itself), so when it is set it is searched first: an oam
 * installed there and not on PATH is otherwise never found.
 *
 * Windows: `.exe` ONLY -- deliberately narrower than PATHEXT. Node refuses to
 * run a .cmd/.bat through execFile/spawn without `shell: true` (EINVAL, and for
 * spawn it throws SYNCHRONOUSLY rather than emitting 'error'), so walking the
 * full PATHEXT list would hand back a path this launcher cannot execute. A
 * skipped shim is still reported -- see findOamShim.
 */
function discoverOamPaths() {
  const installed = [join(homedir(), ".oam", "bin", exe)];
  if (isWin) {
    installed.unshift(join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "oam", "bin", exe));
  }
  if (process.env.OAM_INSTALL_DIR) installed.unshift(join(process.env.OAM_INSTALL_DIR, exe));
  const onPath = (process.env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => join(dir, exe));
  const seen = new Set();
  const found = [];
  for (const candidate of [...installed, ...onPath]) {
    if (!existsSync(candidate)) continue;
    const key = pathKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(candidate);
  }
  return found;
}

/**
 * Version text -> [major, minor, patch], or null when it holds no version.
 * A pre-release suffix (0.9.0-rc.1) truncates to its base version.
 *
 * Shared by the two places a version is read -- a discovered binary's
 * `oam --version` output ("oam 0.15.1") and the host's own
 * `process.versions.oam` ("0.15.1") -- so they cannot disagree about what a
 * version string means, or which floor it has to clear.
 */
function parseVersion(text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** `oam --version` -> [major, minor, patch], or null when it cannot be read. */
function oamVersion(cmd) {
  try {
    const out = execFileSync(cmd, ["--version"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: VERSION_PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    return parseVersion(out);
  } catch {
    // Not executable, wrong arch, wedged, or deleted since the stat. Caller degrades.
    return null;
  }
}

/** True when `v` is at least `min`, comparing major/minor/patch in order. */
function atLeast(v, min) {
  if (!v) return false;
  for (let i = 0; i < min.length; i++) {
    if (v[i] > min[i]) return true;
    if (v[i] < min[i]) return false;
  }
  return true;
}

/**
 * The newest candidate at or above the floor, or null. `candidates` is
 * `{ path, version }[]` in search order, `version` null when unreadable.
 * Strictly-greater replaces, so a tie keeps the earlier candidate.
 *
 * Pure on purpose, like runtimePlan: the choice is testable without binaries.
 */
function pickNewest(candidates) {
  let best = null;
  for (const candidate of candidates) {
    if (!atLeast(candidate.version, OAM_MIN)) continue;
    if (!best || !atLeast(best.version, candidate.version)) best = candidate;
  }
  return best;
}

/**
 * Where the server runs, decided BEFORE any discovery:
 *   "in-process"   import it into THIS process
 *   "discover"     choose an oam and spawn it, or fall back to Node
 *   "handoff-node" hand it off to Node on PATH: THIS process is an oam, and
 *                  either Node was asked for or the oam is below the floor
 *
 * `hostOam` is `process.versions.oam`: oam's own key, absent on Node. An oam
 * host whose version cannot be read is treated as below the floor -- it never
 * proved it is a supported oam. The floor is OAM_MIN itself, not a parameter,
 * so a host oam and a discovered one can never be held to different minimums.
 *
 * Pure on purpose: every input is passed in, so the whole decision is testable
 * without booting a runtime.
 */
function runtimePlan({ mode, hostOam }) {
  const onOam = hostOam !== undefined;
  if (mode === "node") return onOam ? "handoff-node" : "in-process";
  return atLeast(parseVersion(hostOam ?? ""), OAM_MIN) ? "in-process" : "discover";
}

/**
 * Write a diagnostic to stderr synchronously, so a following process.exit
 * cannot truncate it.
 *
 * Not a bare writeSync: that call can short-write (it returns a byte count) and
 * on macOS it can throw EAGAIN, because Node makes a piped stderr non-blocking
 * there rather than blocking the write. Loop over the remaining bytes, and if
 * stderr turns out to be unusable give up quietly -- failing to print a
 * diagnostic is not worth crashing a stdio server over.
 *
 * On EAGAIN it sleeps a millisecond before retrying (Atomics.wait on a private
 * buffer: a real synchronous sleep, unlike a hot spin that would burn a core
 * while starving the very reader it is waiting on). 1000 attempts bounds the
 * wait at about a second.
 */
const retrySleep = new Int32Array(new SharedArrayBuffer(4));
async function errSync(message) {
  const buf = Buffer.from(message);
  let off = 0;
  for (let attempts = 0; off < buf.length && attempts < 1000; attempts++) {
    try {
      off += writeSync(2, buf, off, buf.length - off);
    } catch (err) {
      if (err?.code !== "EAGAIN") return;
      // Pipe is full and the reader has not drained yet -- wait, then retry.
      Atomics.wait(retrySleep, 0, 0, 1);
    }
  }
}

/**
 * An oam-named .cmd/.bat on PATH: a real install in a shape this launcher
 * cannot spawn. Reported rather than ignored, because "no oam binary was found"
 * reads as "install oam" -- the one thing that will not help. Windows only;
 * there is no such shim concept on POSIX.
 */
function findOamShim() {
  if (!isWin) return null;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of [".cmd", ".bat"]) {
      const candidate = join(dir, `oam${ext}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/** A Node binary on PATH, or null. Stat-only; used only when THIS process is oam. */
function findNodeOnPath() {
  const name = isWin ? "node.exe" : "node";
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Why a candidate was passed over, for stderr.
 *
 * Two different causes, and they need different remedies. A null `version` is
 * NOT "old": oamVersion returns null when the binary could not be run at all
 * (not executable, wrong arch, wedged, deleted between the stat and the probe)
 * or when its --version output did not parse. Telling that user to
 * `oam self-update` sends them after the one cause it definitely is not, so the
 * wording splits here, and so does the remedy in `remedyFor`.
 */
function unusableReason(path, version, label = path) {
  const min = OAM_MIN.join(".");
  return version
    ? `${label} is oam ${version.join(".")}, older than ${min}`
    : `${label} could not be run, or did not report a version this launcher understands`;
}

/**
 * Choose the oam to spawn: a usable OAM_BIN, else the newest usable discovered
 * binary. Returns the choice (or null) plus what stderr needs:
 *   overrideNote  why OAM_BIN was passed over, or null
 *   skipped       why each discovered binary was passed over, when none was chosen
 *   passedOver    the `version` of every existing binary rejected (OAM_BIN
 *                 included), so a hard failure can name the right remedy
 *   overrideMissing  OAM_BIN was set to a path that does not exist
 */
function chooseOam() {
  const override = process.env.OAM_BIN;
  let overrideNote = null;
  let overrideMissing = false;
  const passedOver = [];
  if (override) {
    if (!existsSync(override)) {
      overrideNote = `OAM_BIN=${override} does not exist`;
      overrideMissing = true;
    } else {
      const version = oamVersion(override);
      if (atLeast(version, OAM_MIN)) {
        return { chosen: { path: override, version }, overrideNote, skipped: [], passedOver, overrideMissing };
      }
      overrideNote = unusableReason(override, version, `OAM_BIN=${override}`);
      passedOver.push(version);
    }
  }
  const overrideKey = override ? pathKey(override) : null;
  const candidates = discoverOamPaths()
    .filter((path) => pathKey(path) !== overrideKey)
    .map((path) => ({ path, version: oamVersion(path) }));
  const chosen = pickNewest(candidates);
  const skipped = chosen ? [] : candidates.map((c) => unusableReason(c.path, c.version));
  if (!chosen) passedOver.push(...candidates.map((c) => c.version));
  return { chosen, overrideNote, skipped, passedOver, overrideMissing };
}

/**
 * The `oam self-update` advice, for an oam that is by construction below the
 * floor. When the floor was 0.18.0 that also made it older than the first signed
 * release; with the floor past it, a below-floor oam may be a signed 0.18.x, 0.19.x,
 * 0.20.x, 0.21.x, 0.22.x or 0.23.0, so the ssh-keygen note is scoped to the oam it applies to. An oam that
 * predates signing still pipes an installer that verifies the signed release and
 * needs ssh-keygen 8.1 or later to do it (macOS and Linux ship it; on Windows it
 * is the inbox OpenSSH client).
 */
function selfUpdateAdvice() {
  return (
    `Run \`oam self-update\` to get oam ${OAM_MIN.join(".")} or newer ` +
    "(an oam that predates 0.18.0, the first signed release, needs ssh-keygen 8.1 or later to verify it)"
  );
}

/**
 * What would fix "no usable oam", one line per cause that was actually seen.
 * `platform`/`arch` are passed in so the linux-arm64 branch is testable.
 *
 * oam publishes darwin arm64/x64, windows arm64/x64 and linux x64 -- there is
 * no linux-arm64 asset, so on an arm64 Linux box (a Pi, an arm64 cloud
 * instance, WSL on an ARM Windows host) installing is an impossible remedy and
 * is not offered.
 */
function remedyFor({ passedOver, overrideMissing, shim, platform = process.platform, arch = process.arch }) {
  const lines = [];
  if (passedOver.some((v) => v !== null)) lines.push(`${selfUpdateAdvice()}.\n`);
  if (passedOver.some((v) => v === null)) {
    lines.push("Check that it is an executable oam binary for this platform.\n");
  }
  if (overrideMissing) lines.push("Point OAM_BIN at an existing oam binary, or unset it.\n");
  if (lines.length === 0 && !shim) {
    lines.push(
      platform === "linux" && arch !== "x64"
        ? `oam publishes no build for linux-${arch}, so there is nothing to install here: set OAM_BIN=/path/to/oam if you built one yourself.\n`
        : "Install oam from https://oamjs.org, or set OAM_BIN=/path/to/oam.\n",
    );
  }
  lines.push("Or use AWS_MCP_RUNTIME=node to run on Node.\n");
  return lines.join("");
}

/**
 * The environment for a child of THIS process, with oam's inherited permission
 * flags taken out of NODE_OPTIONS.
 *
 * Since 0.18.0 oam puts `--permission` / `--allow-*` into a child's
 * NODE_OPTIONS, for any program, and a process started under them hands them
 * on through its environment. This launcher never sandboxes (see NO SANDBOX
 * HERE), so any such flag in its NODE_OPTIONS was inherited from whatever
 * started it, and passing it on would put the server -- Node after a handoff,
 * or a newer oam -- under a sandbox it was never configured for. Only on an oam
 * host: on Node, NODE_OPTIONS is the operator's own and is passed untouched.
 *
 * This scrubs the ENVIRONMENT only. An oam host whose own execArgv carries the
 * flags re-appends them at spawn; nothing a script does can undo that.
 *
 * On Windows the key is matched CASE-INSENSITIVELY, as aws_multi_account's
 * credentialEnv does: environment names are case-insensitive there, so an
 * inherited `Node_Options` is still read by the child as NODE_OPTIONS, but a
 * spread copy of the environment keeps each key's own spelling. Every spelling
 * is folded into one canonical NODE_OPTIONS so no stale duplicate rides along.
 */
function childEnv(env = process.env, hostOam = process.versions.oam, win = process.platform === "win32") {
  if (hostOam === undefined) return env;
  const keys = win ? Object.keys(env).filter((k) => k.toUpperCase() === "NODE_OPTIONS") : ["NODE_OPTIONS"];
  const key = keys.find((k) => env[k]);
  if (key === undefined) return env;
  // Tokenized as node's ParseNodeOptionsEnvVar does: spaces separate outside
  // double quotes, and a backslash escapes the next character inside them. Each
  // token keeps its raw text, so whatever is kept goes on exactly as written;
  // the unquoted value is what gets matched.
  const text = env[key];
  const tokens = [];
  let raw = "";
  let value = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\" && quoted && i + 1 < text.length) {
      raw += c + text[i + 1];
      value += text[++i];
    } else if (c === " " && !quoted) {
      if (raw) tokens.push({ raw, value });
      raw = "";
      value = "";
    } else {
      raw += c;
      if (c === '"') quoted = !quoted;
      else value += c;
    }
  }
  if (raw) tokens.push({ raw, value });
  // oam and node append a permission flag AS SPELLED and unquoted, so an
  // --allow-fs-read=C:\Program Files\x arrives as two tokens; and a value can
  // be given as the next token. Either way the words after a dropped flag, up
  // to the next option, belong to it and go with it.
  const kept = [];
  let dropping = false;
  for (const { raw: tok, value: val } of tokens) {
    if (/^--(?:permission|experimental-permission|allow-[a-z0-9-]+)(?:=.*)?$/s.test(val)) {
      dropping = true;
    } else if (dropping && !val.startsWith("-")) {
      // the rest of the dropped flag's value
    } else {
      dropping = false;
      kept.push(tok);
    }
  }
  const next = { ...env };
  for (const k of keys) delete next[k];
  if (kept.length > 0) next.NODE_OPTIONS = kept.join(" ");
  else delete next.NODE_OPTIONS;
  return next;
}

/** Run the server in THIS process. The zero-overhead fallback. */
async function runInProcess() {
  // A server may gate its bootstrap on being the process ENTRY POINT --
  // `import.meta.url === pathToFileURL(process.argv[1]).href` -- so that its own
  // test file can import the module for unit tests without connecting a stdio
  // transport. aws-mcp does exactly this. Importing the server here would leave
  // argv[1] pointing at THIS launcher, the guard would read false, and the
  // server would load but never serve: the MCP handshake just hangs.
  //
  // Point argv[1] at the server first, so the in-process path is
  // indistinguishable from having executed the file directly. The spawn path
  // needs no equivalent -- there argv[1] is already the server.
  process.argv[1] = SERVER_ENTRY;
  await import(SERVER_URL.href);
}

// ONE reporter for every failed in-process fallback. runInProcess() is a bare
// import() that rejects when dist/index.js is missing, and at ESM top level an
// unhandled rejection is an uncaught exception -- replacing this launcher's
// diagnostic with a raw stack trace.
const fallbackFailed = (e) => {
  process.stderr.write(`aws-mcp: fallback to Node failed (${e?.message ?? e})\n`);
  process.exitCode = 1;
};

/**
 * Spawn the server in a child runtime and mirror its lifetime.
 *
 * `onLaunchFailed(err)` runs when the child could not be started at all; it is
 * never called once the child is running, which would double-start the server
 * on the same stdio.
 */
async function launchChild(cmd, args, onLaunchFailed) {
  // THIS process being an oam means either one below the floor, whose
  // `stdio: 'inherit'` does not hand over the fds, or a supported oam told to
  // hand off by AWS_MCP_RUNTIME=node (see handOffToNode). Pipe explicitly
  // whenever the host is an oam: required for the first, harmless for the
  // second. See ALREADY RUNNING ON OAM.
  const piped = process.versions.oam !== undefined;
  let child = null;
  try {
    child = spawn(cmd, args, {
      // inherit keeps the SAME fds, so MCP's newline-delimited JSON framing on
      // stdin/stdout is untouched and the host's stdin-close still reaches the
      // server's shutdown path. Piping preserves both as well: bytes are copied
      // unchanged, and stdin's end propagates to the child.
      stdio: piped ? ["pipe", "pipe", "pipe"] : "inherit",
      env: childEnv(),
      windowsHide: true,
    });
  } catch (err) {
    // spawn() THROWS for some failures instead of emitting 'error', and the
    // 'error' listener is registered AFTER this call, so it can never observe
    // one -- an uncaught throw here kills the launcher with a raw stack trace
    // instead of falling back.
    await onLaunchFailed(err).catch(fallbackFailed);
    return;
  }

  // If the runtime cannot be executed at all (deleted between the version probe
  // and the spawn, wrong arch, permission), fall back rather than failing the
  // whole server. `spawned` prevents falling back AFTER the child started.
  //
  // Everything that assumes a live child waits for 'spawn'. A failed spawn
  // still emits 'close' (after 'error', with the negative errno as its code), so
  // an unguarded close handler would process.exit() out from under the fallback
  // onLaunchFailed has just started -- and stdin piped into a child that never
  // ran would swallow the host's first bytes before the fallback could read
  // them. Until 'spawn', process.stdin has no reader and simply stays paused.
  let spawned = false;
  child.on("spawn", () => {
    spawned = true;
    if (piped) {
      process.stdin.pipe(child.stdin);
      child.stdout.pipe(process.stdout);
      child.stderr.pipe(process.stderr);
    }
    forwardSignals();
  });
  child.on("error", (err) => {
    if (spawned) return;
    onLaunchFailed(err).catch(fallbackFailed);
  });
  // A child that exits before reading everything closes its stdin; the
  // resulting EPIPE is not worth crashing over.
  child.stdin?.on("error", () => {});

  // Forward termination so the server's own shutdown path runs in the child
  // rather than the child being orphaned.
  //
  // Registering ANY handler for these suppresses Node's default
  // terminate-on-signal, so the parent's exit has to be arranged explicitly.
  // `child.killed` only records that kill() was CALLED, never that the child
  // is gone, so gating on it swallows every signal after the first and wedges
  // the launcher with no escape hatch.
  //
  // Escalation is driven by a TIMER, not by counting signals. Counting is
  // ambiguous: a supervisor routinely sends SIGINT then SIGTERM milliseconds
  // apart, and a terminal Ctrl-C reaches the whole process group, so reading
  // "a second signal" as impatience hard-kills a child that is already
  // shutting down cleanly. A timer makes the count irrelevant -- ONE press is
  // enough, and a wedged child dies on schedule. setTimeout is monotonic, so
  // a wall-clock step cannot mis-gate the window either.
  //
  // POSIX vs Windows, and why we do NOT forward on Windows.
  // On POSIX child.kill(sig) delivers a real, catchable signal, so forwarding
  // is what lets the child run its shutdown. On Windows there are no POSIX
  // signals: child.kill IGNORES the name and calls TerminateProcess -- an
  // immediate hard kill (verified: a child with a SIGTERM handler never runs
  // it and dies with code=null, signal=SIGTERM). Forwarding there ABORTS the
  // graceful shutdown the console's own Ctrl-C just started, skipping the
  // child's process.on("exit") cleanup. The console has already notified the
  // child, so on Windows the timer below is the only kill we issue.
  const ESCALATE_AFTER_MS = 2000;
  let escalation = null;
  function forwardSignals() {
    for (const sig of ["SIGINT", "SIGTERM"]) {
      process.on(sig, () => {
        // No try/catch: kill() on an already-exited child returns false, it does
        // not throw. It throws only for a signal the platform does not know,
        // which SIGINT/SIGTERM/SIGKILL never are.
        if (!isWin) child.kill(sig);
        if (escalation) return; // already counting down; further signals are noise
        escalation = setTimeout(() => {
          // Still here after its grace window. Stop waiting on it.
          child.kill("SIGKILL");
          process.exit(128 + (constants.signals[sig] ?? 15));
        }, ESCALATE_AFTER_MS);
      });
    }
  }

  // Piped: wait for 'close', so the child's last stdout bytes are copied out
  // before this process exits. Inherited: 'exit' is enough, the fds were never
  // ours to drain. Either way, only for a child that actually ran -- see the
  // 'spawn' handler above.
  child.on(piped ? "close" : "exit", (code, signal) => {
    if (!spawned) return;
    if (escalation) clearTimeout(escalation);
    // Mirror the child's fate: a signal death becomes 128+n so callers see a
    // conventional shell exit status rather than a bare 0.
    const status = signal ? 128 + (constants.signals[signal] ?? 15) : (code ?? 0);
    process.exitCode = status;
    // Not process.exit() on the spot: piped, the child's last stdout bytes may
    // still be queued in process.stdout (async on a pipe), and exiting drops
    // them -- the host loses the final JSON-RPC response. Exit once both of
    // our streams have handed everything to the OS. A zero-length write queues
    // behind whatever is pending, so its callback is the flush point (it also
    // fires, with an error, on a stream already broken by EPIPE). The exit
    // stays explicit rather than left to the event loop because a piped stdin
    // is still being read into a child that is gone and would keep this
    // process alive. The backstop timer covers a reader that never drains; it
    // is unref'd, so it never holds the process open by itself.
    let pending = 0;
    const flushed = () => {
      if (--pending === 0) process.exit(status);
    };
    for (const stream of [process.stdout, process.stderr]) {
      if (stream.writableLength > 0 && !stream.destroyed) {
        pending++;
        stream.write("", flushed);
      }
    }
    if (pending === 0) process.exit(status);
    setTimeout(() => process.exit(status), 5000).unref();
  });
}

/**
 * Hand the server to Node on PATH. Only reachable when THIS process is oam --
 * one below the floor, or any oam under AWS_MCP_RUNTIME=node -- so there is no
 * in-process option left.
 */
async function handOffToNode(reason) {
  const node = findNodeOnPath();
  if (!node) {
    // An empty reason is AWS_MCP_RUNTIME=node on a supported oam host: the user
    // asked for Node, so updating oam is no remedy -- the host is already at the
    // floor -- and there is no below-floor clause to splice in.
    await errSync(
      reason
        ? `aws-mcp: ${reason}, and no Node was found on PATH to run the server instead.\n` +
            `${selfUpdateAdvice()}, or launch this command with node.\n`
        : "aws-mcp: AWS_MCP_RUNTIME=node was requested, but no Node was found on PATH to run the server.\n" +
            "Put node on PATH, or unset AWS_MCP_RUNTIME to serve on this oam.\n",
    );
    process.exit(1);
  }
  if (reason) await errSync(`aws-mcp: ${reason}; running on ${node} instead.\n`);
  await launchChild(node, [SERVER_ENTRY, ...process.argv.slice(2)], async (err) => {
    await errSync(`aws-mcp: failed to launch Node at ${node} (${err?.message ?? err})\n`);
    process.exit(1);
  });
}

/**
 * No usable oam, under a mode that allows Node. `why` finishes the below-floor
 * reason: discovery found no newer oam, or the one it chose failed to launch.
 */
async function fallBackToNode(hostOam, why = "no newer oam was found") {
  if (hostOam === undefined) {
    await runInProcess();
    return;
  }
  await handOffToNode(`this process is oam ${hostOam}, older than ${OAM_MIN.join(".")}, and ${why}`);
}

const mode = (process.env.AWS_MCP_RUNTIME ?? "auto").toLowerCase();
const hostOam = process.versions.oam;
const plan = runtimePlan({ mode, hostOam });

if (plan === "in-process") {
  await runInProcess().catch(fallbackFailed);
} else if (plan === "handoff-node") {
  const belowFloor = !atLeast(parseVersion(hostOam), OAM_MIN);
  await handOffToNode(belowFloor ? `this process is oam ${hostOam}, older than ${OAM_MIN.join(".")}` : "");
} else {
  const { chosen, overrideNote, skipped, passedOver, overrideMissing } = chooseOam();

  if (chosen) {
    if (overrideNote) {
      await errSync(`aws-mcp: ${overrideNote}; using ${chosen.path} (oam ${chosen.version.join(".")}).\n`);
    }
    // `--` separates oam's own flags from the script's argv, so `aws-mcp
    // --version` and any host-supplied flags survive the hop unchanged.
    await launchChild(chosen.path, ["run", SERVER_ENTRY, "--", ...process.argv.slice(2)], async (err) => {
      if (mode === "oam") {
        await errSync(`aws-mcp: failed to launch oam at ${chosen.path} (${err?.message ?? err})\n`);
        process.exit(1);
      }
      await errSync(`aws-mcp: failed to launch oam at ${chosen.path} (${err?.message ?? err}); using Node instead.\n`);
      await fallBackToNode(hostOam, `the newer oam at ${chosen.path} could not be launched`);
    });
  } else {
    const shim = findOamShim();
    const notes = [
      ...(overrideNote ? [overrideNote] : []),
      ...skipped,
      ...(shim
        ? [
            `found ${shim}, but Node cannot execute a .cmd/.bat directly -- install the native oam binary, or point OAM_BIN at one`,
          ]
        : []),
    ];
    if (mode === "oam") {
      await errSync(
        `aws-mcp: AWS_MCP_RUNTIME=oam but no usable oam (${OAM_MIN.join(".")} or newer) was found.\n` +
          notes.map((note) => `  ${note}\n`).join("") +
          remedyFor({ passedOver, overrideMissing, shim }),
      );
      process.exit(1);
    }
    // auto: falling back is correct, but silence is how someone never learns
    // their OAM_BIN is wrong or their oam is too old to use.
    if (notes.length > 0) await errSync(`aws-mcp: ${notes.join("; ")}; using Node instead.\n`);
    await fallBackToNode(hostOam).catch(fallbackFailed);
  }
}
