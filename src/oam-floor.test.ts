import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// The same one-level hop src/release-metadata.test.ts and src/lint-script.test.ts
// use: authored in src/, executed from dist/, so resolving off import.meta.url
// reaches the repo root in both layouts regardless of cwd. The subject lives in
// scripts/, which tsconfig does not include, so the test cannot live beside it.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CHECKER = join(repoRoot, "scripts", "check-oam-floor.mjs");

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A synthetic repo carrying only the files the checker reads. */
function fixture(files: { launcher?: string; readme?: string; launcherTest?: string; script?: string }): string {
  const root = mkdtempSync(join(tmpdir(), "aws-mcp-floor-"));
  dirs.push(root);
  mkdirSync(join(root, "bin"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "bin", "aws-mcp.mjs"), files.launcher ?? "const OAM_MIN = [0, 16, 3];\n");
  if (files.readme !== undefined) writeFileSync(join(root, "README.md"), files.readme);
  writeFileSync(
    join(root, "src", "launcher.test.ts"),
    files.launcherTest ?? "    assert.deepEqual(floor, [0, 16, 3]);\n",
  );
  if (files.script !== undefined) {
    mkdirSync(join(root, "src", "tools"), { recursive: true });
    writeFileSync(join(root, "src", "tools", "script.ts"), files.script);
  }
  return root;
}

/** Offline on purpose: these cases are about drift, and the network half is not
 *  theirs to exercise (nor should a unit test depend on GitHub being reachable). */
function runChecker(root: string): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, [CHECKER, "--offline", "--root", root], {
    encoding: "utf8",
    timeout: 60_000,
  });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

describe("the oam floor is consistent across this repo", () => {
  // This is the half of the staleness check that needs no network, so it runs on
  // every `npm test` -- which is what makes it gate a release, because release.sh
  // runs the suite. Nobody has to remember to run anything.
  it("the real repo agrees with itself", () => {
    const r = runChecker(repoRoot);
    assert.equal(r.code, 0, `check-oam-floor reported drift in this repo:\n${r.out}`);
    assert.match(r.out, /no drift/);
  });
});

describe("check-oam-floor catches drift", () => {
  // Every case here is a mistake that actually happened, or a false positive the
  // first version of this checker produced. A checker with no test that it FAILS
  // is worse than none: the first run of this one had a regex containing literal
  // backspace bytes, so it matched nothing and reported a clean repo.

  it("flags a README still claiming the previous floor", () => {
    const root = fixture({
      readme:
        "This server runs on oam.\n\nThe launcher never serves on an oam older than **0.15.2**, and picks the newest.\n",
    });
    const r = runChecker(root);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /DRIFT/);
    assert.match(r.out, /README\.md:3/, "the message must name the file and line");
    assert.match(r.out, /0\.15\.2/, "and the version it found");
  });

  it("flags a launcher test still pinning the previous floor", () => {
    const root = fixture({ launcherTest: "    assert.deepEqual(floor, [0, 15, 2]);\n" });
    const r = runChecker(root);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /pins the floor at 0\.15\.2, but OAM_MIN is 0\.16\.3/);
  });

  it("flags a floor claim that names no version at all being gone", () => {
    // Removing the pin is drift too: the suite then asserts nothing about the floor.
    const root = fixture({ launcherTest: "    // the floor assertion was deleted\n" });
    const r = runChecker(root);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /no longer pins the floor/);
  });

  it("does NOT flag a line naming a host version beside the floor", () => {
    // The launcher's own diagnostic is "this process is oam 0.9.0, older than
    // 0.16.3" -- two versions with different roles, both correct. The first
    // version of this checker flagged it.
    const root = fixture({
      launcherTest:
        "    assert.deepEqual(floor, [0, 16, 3]);\n" +
        "      /this process is oam 0\\.9\\.0, older than 0\\.16\\.3, and no newer oam was found/,\n",
    });
    const r = runChecker(root);
    assert.equal(r.code, 0, r.out);
  });

  it("flags a stale claim on a line that also names the current floor", () => {
    // The README's env-var rows are one table line each, carrying several floor
    // claims. The 0.17.0 bump rewrote "X or newer" on them and left "older than
    // 0.16.3" and "0.16.3+" behind, and this checker passed both: it skipped any
    // line that named the current floor.
    const root = fixture({
      readme:
        "| `AWS_MCP_RUNTIME` | on oam if that is 0.16.3 or newer. An oam host older than 0.15.2 never serves. |\n",
    });
    const r = runChecker(root);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /README\.md:1 +says 0\.15\.2/);
  });

  it("does NOT flag AWS CLI versions, which are a different dependency", () => {
    // "CLI 2.35.3 or newer" and "2.25.0 or newer" are about the AWS CLI. The first
    // version of this checker produced five false positives from lines like these,
    // which is how a checker gets switched off.
    const root = fixture({
      readme:
        "- **Security:** CLI 2.35.3 or newer clears every published AWS CLI v2 advisory.\n" +
        "On CLIs older than 2.25.0, `~/.aws/config` is read as UTF-8.\n",
    });
    const r = runChecker(root);
    assert.equal(r.code, 0, r.out);
  });

  it("does NOT flag a line that is explicitly about the past", () => {
    // The startup numbers were "taken with oam 0.8.2, long before the current
    // 0.16.3 floor" -- an old version on that line is the point of the sentence.
    const root = fixture({
      readme: "The numbers below were taken with oam 0.8.2, long before the current 0.16.3 floor.\n",
    });
    const r = runChecker(root);
    assert.equal(r.code, 0, r.out);
  });

  it("flags a sandbox note re-measured against an oam other than the floor", () => {
    // "re-measured against oam X.Y.Z" is a current claim -- the sandbox check is
    // re-run on every bump -- and HISTORICAL used to exempt it outright, so
    // src/tools/script.ts sat at 0.18.0 three floors later with no drift reported.
    const stale = fixture({ readme: "Re-measured against oam 0.15.2 and still divergent.\n" });
    const r = runChecker(stale);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /README\.md:1 +says 0\.15\.2/);
    const current = fixture({ readme: "Re-measured against oam 0.16.3 and still divergent.\n" });
    assert.equal(runChecker(current).code, 0);
  });

  it("holds the aws_script sandbox note in src/tools/script.ts to the floor", () => {
    // The file the header names: its note sat at 0.18.0 for three floors while
    // the scan left it out. It is scanned now, so a bump that skips it fails.
    const stale = fixture({ script: " * context. Measured, not assumed, and re-measured against oam 0.15.2: still\n" });
    const r = runChecker(stale);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /src\/tools\/script\.ts:1 +says 0\.15\.2/);
    const current = fixture({
      script: " * context. Measured, not assumed, and re-measured against oam 0.16.3: still\n",
    });
    assert.equal(runChecker(current).code, 0);
  });

  it("fails loudly when OAM_MIN cannot be found at all", () => {
    const root = fixture({ launcher: "// somebody renamed the constant\n" });
    const r = runChecker(root);
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out, /OAM_MIN/);
  });
});

describe("check-compliance grades the oam the launcher would choose", () => {
  // The oam leg used to probe bare `oam` on PATH, while the launcher it grades
  // looks in OAM_BIN, OAM_INSTALL_DIR and the installed dirs too and takes the
  // newest at or above the floor. chooseLegOam mirrors the launcher instead.
  type Choose = (opts: {
    env: Record<string, string>;
    floor: number[];
    home: string;
    isWin: boolean;
    probe: (p: string) => number[] | null;
    exists: (p: string) => boolean;
  }) => { path: string; version: number[] } | null;
  const load = async () =>
    (
      (await import(pathToFileURL(join(repoRoot, "scripts", "check-compliance.mjs")).href)) as {
        chooseLegOam: Choose;
      }
    ).chooseLegOam;
  const floor = [0, 23, 1];
  // POSIX-shaped paths, joined with the host's separator, so the case runs the
  // same on every platform: only `exists` and `probe` decide what is "there".
  const home = join(tmpdir(), "home");
  const installed = join(home, ".oam", "bin", "oam");
  const onPath = join(tmpdir(), "pathdir", "oam");
  const env = { PATH: dirname(onPath) };
  const world = (versions: Record<string, number[] | null>) => ({
    env,
    floor,
    home,
    isWin: false,
    probe: (p: string) => versions[p] ?? null,
    exists: (p: string) => p in versions,
  });

  it("finds an oam that is installed but not on PATH", async () => {
    const choose = await load();
    assert.equal(choose(world({ [installed]: [0, 23, 1] }))?.path, installed);
  });

  it("treats a below-floor oam as no oam (a skip), not as one to grade", async () => {
    const choose = await load();
    assert.equal(choose(world({ [onPath]: [0, 23, 0] })), null);
  });

  it("takes the newest usable oam across locations, and a usable OAM_BIN as given", async () => {
    const choose = await load();
    const both = world({ [installed]: [0, 23, 1], [onPath]: [0, 24, 0] });
    assert.deepEqual(choose(both), { path: onPath, version: [0, 24, 0] });
    const pinned = join(tmpdir(), "pinned", "oam");
    const withBin = {
      ...both,
      env: { ...env, OAM_BIN: pinned },
      exists: (p: string) => p === pinned || both.exists(p),
      probe: (p: string) => (p === pinned ? [0, 23, 1] : both.probe(p)),
    };
    assert.equal(choose(withBin)?.path, pinned, "a usable OAM_BIN wins even over a newer discovered oam");
  });
});

describe("check-oam-floor runs from a linked checkout", () => {
  // Node realpaths the main module's URL but not process.argv[1], so the old
  // resolve()-only main-module test was false from a junctioned or symlinked
  // checkout: main() never ran and the script exited 0 with no output -- a
  // silent pass of release.sh's gate.
  it("still checks when invoked through a junction / symlink", () => {
    const linkParent = mkdtempSync(join(tmpdir(), "aws-mcp-floor-link-"));
    dirs.push(linkParent);
    const link = join(linkParent, "scripts");
    symlinkSync(join(repoRoot, "scripts"), link, process.platform === "win32" ? "junction" : "dir");
    const root = fixture({ launcherTest: "    assert.deepEqual(floor, [0, 15, 2]);\n" });
    const r = spawnSync(process.execPath, [join(link, "check-oam-floor.mjs"), "--offline", "--root", root], {
      encoding: "utf8",
      timeout: 60_000,
    });
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    assert.equal(r.status, 1, out);
    assert.match(out, /pins the floor at 0\.15\.2/);
  });

  it("isMainModule() is false with no argv[1] and true for the module itself", async () => {
    const { isMainModule } = (await import(pathToFileURL(CHECKER).href)) as {
      isMainModule: (argv1: string | undefined, moduleUrl: string) => boolean;
    };
    const url = pathToFileURL(CHECKER).href;
    assert.equal(isMainModule(undefined, url), false);
    assert.equal(isMainModule(CHECKER, url), true);
    assert.equal(isMainModule(join(repoRoot, "scripts", "no-such.mjs"), url), false);
  });
});
