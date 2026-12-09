import assert from "node:assert/strict";
import { fork } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { profileExistsInText, upsertProfile, upsertProfileIntoText } from "./aws-credentials.js";
import { modeHonouringTmpBase, tmpdirIgnoresModes } from "./testing/tmpdir-modes.js";

const CREDS = {
  aws_access_key_id: "AKIA-NEW-1",
  aws_secret_access_key: "secret-new-1",
  aws_session_token: "token-new-1",
};

describe("upsertProfileIntoText — new profile on empty file", () => {
  it("creates the section with all three keys", () => {
    const out = upsertProfileIntoText("", "mcp-dev", CREDS);
    assert.match(out, /\[mcp-dev\]/);
    assert.match(out, /aws_access_key_id = AKIA-NEW-1/);
    assert.match(out, /aws_secret_access_key = secret-new-1/);
    assert.match(out, /aws_session_token = token-new-1/);
  });
});

describe("upsertProfileIntoText — append to existing file", () => {
  it("preserves existing profiles and appends the new one", () => {
    const existing = `[default]
aws_access_key_id = OLD-DEFAULT
aws_secret_access_key = old-default-secret

[prod]
aws_access_key_id = OLD-PROD
aws_secret_access_key = old-prod-secret
`;
    const out = upsertProfileIntoText(existing, "mcp-staging", CREDS);
    assert.match(out, /\[default\]/);
    assert.match(out, /OLD-DEFAULT/);
    assert.match(out, /\[prod\]/);
    assert.match(out, /OLD-PROD/);
    assert.match(out, /\[mcp-staging\]/);
    assert.match(out, /AKIA-NEW-1/);
  });

  it("preserves comments in the preamble", () => {
    const existing = `# This is my credentials file
; Managed by me

[default]
aws_access_key_id = X
aws_secret_access_key = Y
`;
    const out = upsertProfileIntoText(existing, "mcp-new", CREDS);
    assert.match(out, /# This is my credentials file/);
    assert.match(out, /; Managed by me/);
    assert.match(out, /\[default\]/);
    assert.match(out, /\[mcp-new\]/);
  });
});

describe("upsertProfileIntoText — update existing profile", () => {
  it("replaces the three managed keys in place", () => {
    const existing = `[mcp-dev]
aws_access_key_id = OLD-KEY
aws_secret_access_key = old-secret
aws_session_token = old-token
`;
    const out = upsertProfileIntoText(existing, "mcp-dev", CREDS);
    assert.ok(!out.includes("OLD-KEY"));
    assert.ok(!out.includes("old-secret"));
    assert.ok(!out.includes("old-token"));
    assert.match(out, /AKIA-NEW-1/);
    assert.match(out, /secret-new-1/);
    assert.match(out, /token-new-1/);
  });

  it("preserves unrelated keys (region, output) in the same profile", () => {
    const existing = `[mcp-dev]
aws_access_key_id = OLD-KEY
aws_secret_access_key = old-secret
aws_session_token = old-token
region = eu-west-1
output = json
`;
    const out = upsertProfileIntoText(existing, "mcp-dev", CREDS);
    assert.match(out, /region = eu-west-1/);
    assert.match(out, /output = json/);
    assert.match(out, /AKIA-NEW-1/);
  });

  it("does not duplicate other profiles when updating one", () => {
    const existing = `[default]
aws_access_key_id = DEFAULT-KEY

[mcp-dev]
aws_access_key_id = OLD-KEY
aws_secret_access_key = old
aws_session_token = old

[prod]
aws_access_key_id = PROD-KEY
`;
    const out = upsertProfileIntoText(existing, "mcp-dev", CREDS);
    const defaultCount = (out.match(/\[default\]/g) ?? []).length;
    const prodCount = (out.match(/\[prod\]/g) ?? []).length;
    assert.equal(defaultCount, 1);
    assert.equal(prodCount, 1);
    assert.match(out, /DEFAULT-KEY/);
    assert.match(out, /PROD-KEY/);
  });

  it("adds missing managed keys when the profile exists with only some of them", () => {
    const existing = `[mcp-dev]
aws_access_key_id = OLD
region = us-east-1
`;
    const out = upsertProfileIntoText(existing, "mcp-dev", CREDS);
    assert.match(out, /aws_secret_access_key = secret-new-1/);
    assert.match(out, /aws_session_token = token-new-1/);
    assert.match(out, /region = us-east-1/);
  });

  it("preserves the blank-line gap between the updated profile and the next section when keys are missing", () => {
    // splitSections folds the blank lines between [mcp-dev] and [prod] into
    // mcp-dev's body. When we have to APPEND missing managed keys, the merge
    // must not collapse those trailing blanks -- the user expects [prod]
    // not to get glued onto [mcp-dev]'s last key.
    const existing = `[mcp-dev]
aws_access_key_id = OLD


[prod]
aws_access_key_id = PROD-KEY
`;
    const out = upsertProfileIntoText(existing, "mcp-dev", CREDS);
    // Two blank lines (\n\n) survive between aws_session_token and [prod].
    assert.match(out, /aws_session_token = token-new-1\n\n\n\[prod\]/);
    assert.match(out, /aws_access_key_id = PROD-KEY/);
  });
});

describe("upsertProfileIntoText — line endings and BOM", () => {
  it("keeps a CRLF file CRLF when appending a profile", () => {
    const existing = "[default]\r\naws_access_key_id = X\r\naws_secret_access_key = Y\r\n";
    const out = upsertProfileIntoText(existing, "mcp-dev", CREDS);
    assert.equal(
      out,
      "[default]\r\naws_access_key_id = X\r\naws_secret_access_key = Y\r\n\r\n" +
        "[mcp-dev]\r\naws_access_key_id = AKIA-NEW-1\r\naws_secret_access_key = secret-new-1\r\naws_session_token = token-new-1\r\n",
    );
  });

  it("keeps a CRLF file CRLF when updating a profile in place", () => {
    const existing = "[mcp-dev]\r\naws_access_key_id = OLD\r\nregion = eu-west-1\r\n";
    const out = upsertProfileIntoText(existing, "mcp-dev", CREDS);
    assert.doesNotMatch(out, /[^\r]\n/, "no bare LF may appear in a CRLF file");
    assert.match(out, /aws_access_key_id = AKIA-NEW-1\r\n/);
    assert.match(out, /region = eu-west-1\r\n/);
  });

  it("an LF file stays LF", () => {
    const out = upsertProfileIntoText("[default]\naws_access_key_id = X\n", "mcp-dev", CREDS);
    assert.ok(!out.includes("\r"));
  });

  it("keeps the BOM when the matched profile is the file's first header", () => {
    const existing = "﻿[mcp-dev]\naws_access_key_id = OLD\n";
    const out = upsertProfileIntoText(existing, "mcp-dev", CREDS);
    assert.ok(out.startsWith("﻿[mcp-dev]\n"), JSON.stringify(out.slice(0, 20)));
    assert.equal((out.match(/\[mcp-dev\]/g) ?? []).length, 1);
  });

  it("keeps the BOM ahead of an unrelated first header", () => {
    const out = upsertProfileIntoText("﻿[default]\naws_access_key_id = X\n", "mcp-dev", CREDS);
    assert.ok(out.startsWith("﻿[default]\n"));
  });
});

// Measured, not assumed: on a filesystem that ignores chmod, upsertProfile now
// REFUSES to write rather than leave an access key, a secret key and a session
// token in a world-readable and world-writable file. Every case in the
// round-trip suite writes under os.tmpdir(), so on such a host the suite is
// asserting a path the product deliberately no longer takes -- it is skipped
// with the reason, and the refusal itself is asserted in the suite below it.
const TMPDIR_IGNORES_MODES = tmpdirIgnoresModes();
// Not os.tmpdir(): every suite below writes a REAL credentials file, and on a
// filesystem that ignores chmod upsertProfile now refuses outright. Taking a base
// that honours modes keeps these suites exercising the behaviour they are about
// on a machine whose TMPDIR points into a Windows drive, instead of turning red
// or being skipped. The refusal itself is asserted in its own suite, from
// os.tmpdir() explicitly, so both halves stay covered.
const PRIVATE_TMP_BASE = modeHonouringTmpBase() ?? tmpdir();

describe("upsertProfile — a filesystem that cannot hold a private file", {
  skip: TMPDIR_IGNORES_MODES
    ? false
    : "needs an os.tmpdir() that ignores chmod -- WSL with TMPDIR on a Windows drive, or a CIFS/FAT mount",
}, () => {
  it("refuses to write the credentials rather than exposing them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aws-mcp-creds-nomode-"));
    const path = join(dir, "credentials");
    try {
      await assert.rejects(upsertProfile(path, "mcp-dev", CREDS), (err: Error) => {
        assert.match(err.message, /does not honour file modes/);
        assert.match(err.message, /AWS_SHARED_CREDENTIALS_FILE/, "the message must name the variable to change");
        return true;
      });
      // Nothing secret may survive the refusal: no credentials file, and no
      // stranded tmp file holding the plaintext either.
      assert.equal(existsSync(path), false, "no credentials file may be created");
      assert.deepEqual(
        readdirSync(dir).filter((n) => n.startsWith("credentials.tmp-")),
        [],
        "the tmp file holding the plaintext must be unlinked",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Skipped only when there is NO mode-honouring base to write under: these
// cases use PRIVATE_TMP_BASE like the suites below, so a mode-ignoring
// os.tmpdir() alone is no reason to skip them.
describe("upsertProfile — filesystem round-trip", {
  skip:
    TMPDIR_IGNORES_MODES && modeHonouringTmpBase() === null
      ? "no temp base honours chmod, so upsertProfile correctly refuses to write there -- see the suite above"
      : false,
}, () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(PRIVATE_TMP_BASE, "aws-mcp-creds-"));
    path = join(dir, "credentials");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates the file when missing", async () => {
    await upsertProfile(path, "mcp-dev", CREDS);
    const text = readFileSync(path, "utf-8");
    assert.match(text, /\[mcp-dev\]/);
    assert.match(text, /AKIA-NEW-1/);
  });

  it("modifies in place without destroying other profiles", async () => {
    writeFileSync(
      path,
      `[default]
aws_access_key_id = DEFAULT
aws_secret_access_key = default-secret
`,
    );
    await upsertProfile(path, "mcp-dev", CREDS);
    const text = readFileSync(path, "utf-8");
    assert.match(text, /\[default\]/);
    assert.match(text, /DEFAULT/);
    assert.match(text, /\[mcp-dev\]/);
    assert.match(text, /AKIA-NEW-1/);
  });

  it("applies 0600 perms on Unix (skipped on Windows)", async () => {
    if (platform() === "win32") return;
    await upsertProfile(path, "mcp-dev", CREDS);
    const mode = statSync(path).mode & 0o777;
    assert.equal(mode, 0o600, `expected 0600, got ${mode.toString(8)}`);
  });

  it("second upsert updates the same profile (not appends)", async () => {
    await upsertProfile(path, "mcp-dev", CREDS);
    await upsertProfile(path, "mcp-dev", {
      aws_access_key_id: "AKIA-V2",
      aws_secret_access_key: "secret-v2",
      aws_session_token: "token-v2",
    });
    const text = readFileSync(path, "utf-8");
    const sectionCount = (text.match(/\[mcp-dev\]/g) ?? []).length;
    assert.equal(sectionCount, 1);
    assert.ok(!text.includes("AKIA-NEW-1"));
    assert.match(text, /AKIA-V2/);
  });

  it("releases the lock after a successful upsert (no lingering <path>.lock)", async () => {
    await upsertProfile(path, "mcp-dev", CREDS);
    assert.ok(!existsSync(`${path}.lock`), "lock file should be unlinked after a clean upsert");
  });
});

/**
 * Direct coverage of the sidecar-lock subsystem (acquireLock + the atomic
 * write path inside upsertProfile). The cross-process race test below exercises
 * the lock end-to-end via the outcome (both profiles survive); these tests
 * target the individual lock behaviors -- stale recovery, acquire timeout,
 * non-EEXIST propagation, and tmp-file cleanup -- without needing two forked
 * children.
 *
 * The LOCK_* constants live in ini-file.ts and are not exported; the values
 * mirrored here (10_000ms max wait, 30_000ms stale threshold) are duplicated
 * from the source. If those constants change, these tests must change too --
 * an intentional coupling so a wait/stale-window edit is a conscious update.
 */
describe("upsertProfile — lock subsystem", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(PRIVATE_TMP_BASE, "aws-mcp-lock-"));
    path = join(dir, "credentials");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("force-unlinks a stale lock (mtime older than LOCK_STALE_AFTER_MS) and succeeds", async () => {
    // Plant a lock file as if a prior writer crashed before releasing it.
    const lockPath = `${path}.lock`;
    writeFileSync(lockPath, "pid=99999 time=0\n");
    // Backdate mtime well past the 30s stale threshold so acquireLock's
    // stat-then-unlink stale-recovery branch fires on the first EEXIST.
    const staleSeconds = Math.floor(Date.now() / 1000) - 120; // 2 minutes ago
    utimesSync(lockPath, staleSeconds, staleSeconds);

    // Should NOT time out -- stale recovery unlinks the orphan and claims it.
    await upsertProfile(path, "mcp-dev", CREDS);

    const text = readFileSync(path, "utf-8");
    assert.match(text, /\[mcp-dev\]/);
    assert.match(text, /AKIA-NEW-1/);
    // The lock we planted was swept and the one we took was released.
    assert.ok(!existsSync(lockPath), "stale lock should be gone after a successful upsert");
  });

  it("throws 'failed to acquire lock' when a fresh lock is held past LOCK_MAX_WAIT_MS", {
    timeout: 30_000,
  }, async () => {
    // Hold the lock continuously with a CURRENT mtime so stale-recovery never
    // fires -- acquireLock sees EEXIST every iteration, backs off, and after
    // LOCK_MAX_WAIT_MS (10s) throws. We keep the fd open (and refresh mtime)
    // for the whole window so the held lock never looks stale.
    const lockPath = `${path}.lock`;
    const heldFd = openSync(lockPath, "wx"); // claim it the same way acquireLock does
    const keepFresh = setInterval(() => {
      try {
        const now = Date.now() / 1000;
        utimesSync(lockPath, now, now);
      } catch {
        // lock vanished -- nothing to refresh
      }
    }, 2_000);

    try {
      await assert.rejects(
        upsertProfile(path, "mcp-dev", CREDS),
        (err: Error) => {
          assert.match(err.message, /failed to acquire lock/);
          assert.match(err.message, new RegExp(lockPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
          // Shared with the config-file writers: the message names the path,
          // not a function that may not be the one running.
          assert.doesNotMatch(err.message, /upsertProfile/);
          return true;
        },
        "upsertProfile should reject with the lock-timeout error when the lock is held the whole window",
      );
      // The held lock is still ours; upsertProfile must not have written creds.
      assert.ok(!existsSync(path), "credentials file should not be written when the lock was never acquired");
    } finally {
      clearInterval(keepFresh);
      closeSync(heldFd);
    }
  });

  it("creates a missing parent directory (0700 on POSIX) instead of failing with ENOENT on the lock", async () => {
    // A HOME that never had ~/.aws (credentials from env vars or an instance
    // role) used to fail here with a raw ENOENT naming credentials.lock --
    // after aws_assume_role had already minted the session. The real-errno
    // propagation of acquireLock itself is pinned in ini-file.test.ts
    // ("without ensureDir a missing directory surfaces the real error").
    const parent = join(dir, "home", ".aws");
    const missingParent = join(parent, "credentials");
    await upsertProfile(missingParent, "mcp-dev", CREDS);
    assert.match(readFileSync(missingParent, "utf-8"), /\[mcp-dev\]/);
    if (platform() !== "win32") {
      const mode = statSync(parent).mode & 0o777;
      assert.equal(mode & 0o077, 0, `the created directory must be private, got ${mode.toString(8)}`);
    }
  });

  it("leaves no .tmp-* file behind after a successful upsert (atomic-write cleanup)", async () => {
    await upsertProfile(path, "mcp-dev", CREDS);
    const leftovers = readdirSync(dir).filter((name) => name.includes(".tmp-"));
    assert.deepEqual(leftovers, [], `no .tmp-* files should remain, found: ${leftovers.join(", ")}`);
  });

  it("leaves no .tmp-* file behind when the rename FAILS (Windows-only; read-only destination)", async () => {
    // The tmp file holds all three credentials in plaintext under a name
    // (`credentials.tmp-<pid>-<uuid>`) nothing else ever looks at, so a failed
    // rename must not strand it. Windows-only because this is the one portable-
    // ish way to make renameSync fail with the tmp file already written: on
    // Windows a destination carrying FILE_ATTRIBUTE_READONLY (what chmod 0444
    // sets) makes MoveFileEx(MOVEFILE_REPLACE_EXISTING) return EPERM. On POSIX
    // rename only consults the PARENT directory's permissions, and a parent we
    // could make unwritable would fail earlier, at the lock. The cleanup code
    // itself is platform-agnostic.
    if (platform() !== "win32") return;
    writeFileSync(path, "[other]\naws_access_key_id = KEEP\n");
    chmodSync(path, 0o444);
    try {
      await assert.rejects(upsertProfile(path, "mcp-dev", CREDS), (err: NodeJS.ErrnoException) => {
        // The original error must reach the caller unchanged -- the cleanup is
        // best-effort and must never mask it.
        assert.equal(err.code, "EPERM", `expected the rename EPERM to propagate, got ${err.code}`);
        return true;
      });
      const leftovers = readdirSync(dir).filter((name) => name.includes(".tmp-"));
      assert.deepEqual(leftovers, [], `the tmp credentials file must be unlinked, found: ${leftovers.join(", ")}`);
      // The original file is untouched, and the lock was still released.
      assert.match(readFileSync(path, "utf-8"), /KEEP/);
      assert.ok(!existsSync(`${path}.lock`), "the lock must be released even when the write fails");
    } finally {
      chmodSync(path, 0o644);
    }
  });
});

/**
 * Short-write regression.
 *
 * `writeSync` may legally write FEWER bytes than it was asked to, and it does
 * NOT throw when it does -- so the atomic-write try/catch inside upsertProfile
 * never fires on this path. Before writeAllSync, the return value was dropped
 * and the partially-written tmp file was renamed straight over the user's real
 * credentials: every other profile in the file silently truncated away, and a
 * half-written secret key in ours. The tmp-file + rename dance exists to make
 * exactly that impossible, so the short write defeated it from the inside.
 *
 * The short write is FORCED here rather than hoped for: node:fs's CommonJS
 * export is swapped for a one-shot truncating wrapper and
 * syncBuiltinESMExports() republishes it to the ESM named-import binding that
 * aws-credentials.ts holds. The wrapper fires on exactly one call -- the one
 * carrying our marker -- so it cannot touch the test reporter's stdout (fd 1/2
 * are excluded anyway) nor acquireLock's `pid=... time=...` stamp, and the
 * loop under test still terminates. It handles the string overload too, so a
 * revert to the old `writeSync(fd, nextText)` shape fails on content rather
 * than quietly skipping the injection.
 */
describe("upsertProfile — a short write never lands a truncated credentials file", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(PRIVATE_TMP_BASE, "aws-mcp-shortwrite-"));
    path = join(dir, "credentials");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("loops until every byte lands when writeSync short-writes", async () => {
    // The marker identifies our payload to the injector; the long values make
    // the write big enough that halving it is unambiguous.
    const MARKER = "AKIA-SHORT-WRITE-PROBE";
    const creds = {
      aws_access_key_id: MARKER,
      aws_secret_access_key: `sk-${"s".repeat(512)}`,
      aws_session_token: `tok-${"t".repeat(2048)}`,
    };
    // Seed an unrelated profile first: a truncated write eats it, so its
    // survival is the data-loss half of the assertion.
    writeFileSync(path, "[keep-me]\naws_access_key_id = PRESERVED\n");
    const expected = upsertProfileIntoText(readFileSync(path, "utf-8"), "mcp-dev", creds);

    const require = createRequire(import.meta.url);
    const fs = require("node:fs");
    const realWriteSync = fs.writeSync;
    let shortened = 0;
    fs.writeSync = (fd: number, data: unknown, ...rest: unknown[]) => {
      let payload = "";
      if (typeof data === "string") payload = data;
      else if (Buffer.isBuffer(data)) payload = data.toString("utf-8");
      if (shortened === 0 && fd !== 1 && fd !== 2 && payload.includes(MARKER)) {
        shortened++;
        if (typeof data === "string") {
          // The pre-fix call shape: writeSync(fd, nextText), no byte accounting.
          return realWriteSync(fd, data.slice(0, Math.max(1, Math.floor(data.length / 2))));
        }
        const [offset, length] = rest as [number, number];
        return realWriteSync(fd, data, offset, Math.max(1, Math.floor(length / 2)));
      }
      return realWriteSync(fd, data, ...rest);
    };
    syncBuiltinESMExports();
    try {
      await upsertProfile(path, "mcp-dev", creds);
    } finally {
      fs.writeSync = realWriteSync;
      syncBuiltinESMExports();
    }

    // If this fires, the injection missed its target and everything below
    // passes vacuously -- fail loudly instead of reporting false coverage.
    assert.equal(shortened, 1, "the short-write fault injection never fired; this test is not exercising the loop");
    const text = readFileSync(path, "utf-8");
    assert.equal(text, expected, "the credentials file must hold the FULL text, not just the first short write");
    assert.match(text, /PRESERVED/, "the pre-existing profile must survive a short write");
    assert.ok(text.includes(creds.aws_session_token), "the last managed key must survive the short write intact");
    // No half-written tmp file left behind either.
    const leftovers = readdirSync(dir).filter((name) => name.includes(".tmp-"));
    assert.deepEqual(leftovers, [], `no .tmp-* files should remain, found: ${leftovers.join(", ")}`);
  });

  /**
   * The sibling case above proves the loop RESUMES; this one proves it resumes
   * at the right OFFSET UNIT.
   *
   * Its payload is pure ASCII, where a string index and a byte offset are the
   * same number -- so a resume written as `text.slice(written)` passes it while
   * being wrong. The moment the file holds a single multi-byte character the two
   * diverge: `Buffer.byteLength` counts 2 bytes for `é` and 4 for an astral
   * emoji, `String#length` counts 1 and 2 UTF-16 units. Resuming a byte-counted
   * write at a string index then re-sends bytes already on disk (duplicating
   * them) or skips bytes that never landed, and either way can cut a multi-byte
   * sequence in half -- which surfaces as U+FFFD in a credentials file the AWS
   * CLI then fails to parse.
   *
   * A `[keep-me]` section with non-ASCII content is the realistic carrier: the
   * shared credentials file is user-editable, so an accented comment or a
   * non-Latin profile name in an UNRELATED section is enough. The assertion is
   * on exact bytes, not on a substring, because that is the only form that
   * catches a duplicated or dropped run in the middle.
   */
  it("resumes a short write at the correct BYTE offset when the file holds multi-byte UTF-8", async () => {
    const MARKER = "AKIA-MULTIBYTE-PROBE";
    const creds = {
      aws_access_key_id: MARKER,
      // Non-ASCII inside the managed values themselves: an accented run, a
      // non-Latin script, and an astral-plane emoji (a surrogate pair in
      // UTF-16, 4 bytes in UTF-8) so every divergence class is represented.
      aws_secret_access_key: `sk-${"é".repeat(400)}`,
      aws_session_token: `tok-${"キー".repeat(400)}${"🔑".repeat(200)}`,
    };
    // The unrelated section is non-ASCII too, so the divergence starts BEFORE
    // our own payload rather than only inside it.
    writeFileSync(path, "# clé de secours — ne pas supprimer\n[keep-me]\naws_access_key_id = PRÉSERVÉ\n", "utf-8");
    const expected = upsertProfileIntoText(readFileSync(path, "utf-8"), "mcp-dev", creds);
    // Guard the premise: if this ever stops holding, the test has quietly
    // become a duplicate of the ASCII one above.
    assert.notEqual(
      Buffer.byteLength(expected, "utf-8"),
      expected.length,
      "premise broken: the payload must contain multi-byte UTF-8 for byte offset and string index to diverge",
    );

    const require = createRequire(import.meta.url);
    const fs = require("node:fs");
    const realWriteSync = fs.writeSync;
    let shortened = 0;
    fs.writeSync = (fd: number, data: unknown, ...rest: unknown[]) => {
      let payload = "";
      if (typeof data === "string") payload = data;
      else if (Buffer.isBuffer(data)) payload = data.toString("utf-8");
      if (shortened === 0 && fd !== 1 && fd !== 2 && payload.includes(MARKER)) {
        shortened++;
        if (typeof data === "string") {
          return realWriteSync(fd, data.slice(0, Math.max(1, Math.floor(data.length / 2))));
        }
        const [offset, length] = rest as [number, number];
        // Cut at an ODD byte count so the boundary has a good chance of landing
        // mid-sequence -- the case a string-index resume mangles rather than
        // merely misaligns.
        const half = Math.max(1, Math.floor(length / 2));
        return realWriteSync(fd, data, offset, half % 2 === 0 ? half - 1 : half);
      }
      return realWriteSync(fd, data, ...rest);
    };
    syncBuiltinESMExports();
    try {
      await upsertProfile(path, "mcp-dev", creds);
    } finally {
      fs.writeSync = realWriteSync;
      syncBuiltinESMExports();
    }

    assert.equal(shortened, 1, "the short-write fault injection never fired; this test is not exercising the loop");
    // Compare BYTES, not the decoded string: a lone replacement char from a
    // severed sequence is the exact corruption under test, and reading as
    // utf-8 on both sides could mask a mismatch.
    const actualBytes = readFileSync(path);
    assert.deepEqual(
      actualBytes,
      Buffer.from(expected, "utf-8"),
      "the credentials file bytes must match exactly -- a byte/char offset mix-up duplicates or drops a run",
    );
    assert.ok(!actualBytes.toString("utf-8").includes("�"), "no severed multi-byte sequence (U+FFFD) on disk");
    assert.match(actualBytes.toString("utf-8"), /PRÉSERVÉ/, "the pre-existing non-ASCII profile must survive");
    const leftovers = readdirSync(dir).filter((name) => name.includes(".tmp-"));
    assert.deepEqual(leftovers, [], `no .tmp-* files should remain, found: ${leftovers.join(", ")}`);
  });
});

/**
 * Cross-process concurrency guard. Before the sidecar lock was introduced,
 * two callers updating DIFFERENT profiles in the file at the same time
 * could lose one writer's changes (each reads the file first, then they
 * race to rename; the second rename clobbers the first). The lock added
 * in `upsertProfile` serializes the read-modify-rename window across
 * processes, so every trial below must preserve BOTH profiles.
 *
 * If this assertion starts failing -- the race can drop a profile again --
 * either the lock regressed (acquire/release missing, lock path wrong,
 * stale-recovery is too aggressive) or the OS-level open(O_EXCL) semantics
 * we rely on aren't being honored on the test platform.
 */
describe("upsertProfile — concurrent cross-process writers are serialized", () => {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = dirname(__filename);
  // Resolve compiled module path; tests run from dist/. Convert to a file:// URL
  // because ESM `import` from a raw Windows path (`C:\...\file.js`) rejects with
  // ERR_UNSUPPORTED_ESM_URL_SCHEME (Node treats `C:` as an unknown scheme).
  const credsModuleUrl = pathToFileURL(join(__dirname, "aws-credentials.js")).href;

  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(PRIVATE_TMP_BASE, "aws-mcp-race-"));
    path = join(dir, "credentials");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeShim(d: string, body: string): string {
    const p = join(d, `shim-${Math.random().toString(36).slice(2)}.mjs`);
    writeFileSync(p, body);
    return p;
  }

  /**
   * Fork a pair of children, wait for both to report ready, then send the
   * "go" message simultaneously. Each child imports `upsertProfile` ahead of
   * the go signal so the race window is just the synchronous read+write+
   * rename inside `upsertProfile`, not Node startup.
   */
  function runConcurrentPair(profileA: string, profileB: string, trial: number): Promise<void> {
    const childScript = `
import { upsertProfile } from ${JSON.stringify(credsModuleUrl)};
      const filePath = process.env.RACE_PATH;
      const profile = process.env.RACE_PROFILE;
      const akid = process.env.RACE_AKID;
      // Pre-warm: synchronous import done above. Signal ready, then wait
      // for the go message before doing the read-modify-write.
      process.send({ type: "ready" });
      process.on("message", async (msg) => {
        if (msg && msg.type === "go") {
          try {
            await upsertProfile(filePath, profile, {
              aws_access_key_id: akid,
              aws_secret_access_key: "secret-" + profile,
              aws_session_token: "token-" + profile,
            });
            process.exit(0);
          } catch (e) {
            process.stderr.write(String(e && e.stack || e));
            process.exit(2);
          }
        }
      });
    `;
    const shimPath = writeShim(dir, childScript);

    function spawn(profile: string, akid: string) {
      return new Promise<{ child: ReturnType<typeof fork>; ready: Promise<void> }>((resolve) => {
        const child = fork(shimPath, [], {
          stdio: "pipe",
          env: { ...process.env, RACE_PATH: path, RACE_PROFILE: profile, RACE_AKID: akid },
        });
        const ready = new Promise<void>((res, rej) => {
          child.once("message", (msg: { type?: string }) => {
            if (msg?.type === "ready") res();
          });
          // A child that dies BEFORE signalling "ready" leaves this promise
          // pending forever, so an import throw or a stale build turns the
          // whole suite into an unbounded hang rather than a failure -- and
          // `npm test` runs unattended inside release.sh, where a hang wedges
          // the release instead of aborting it. Settling on exit reports the
          // child's own exit code instead. A late exit after res() is a no-op
          // on an already-settled promise, which is the normal path: these
          // children are expected to exit once the race has been signalled.
          child.once("exit", (code) => rej(new Error(`race child exited (code ${code}) before signalling ready`)));
        });
        resolve({ child, ready });
      });
    }

    return (async () => {
      const a = await spawn(profileA, `AKIA-${profileA.toUpperCase()}-${trial}`);
      const b = await spawn(profileB, `AKIA-${profileB.toUpperCase()}-${trial}`);
      // Wait until both are imported and listening.
      await Promise.all([a.ready, b.ready]);
      // Capture both exits before signalling.
      const collect = (child: ReturnType<typeof fork>) =>
        new Promise<{ code: number; stderr: string }>((resolve) => {
          let stderr = "";
          child.stderr?.on("data", (d) => {
            stderr += d.toString();
          });
          child.on("exit", (code) => resolve({ code: code ?? -1, stderr }));
        });
      const exitA = collect(a.child);
      const exitB = collect(b.child);
      // Fire both go signals back-to-back. Even with this ordering, OS
      // scheduling on the children is what produces the interleave.
      a.child.send({ type: "go" });
      b.child.send({ type: "go" });
      const [ra, rb] = await Promise.all([exitA, exitB]);
      // With the lock in place, BOTH children should always succeed. A
      // non-zero exit here means the lock failed to serialize (regression)
      // or a real bug in the children -- either way surface the stderr so
      // the failure is debuggable instead of silently dropping a profile.
      for (const r of [ra, rb]) {
        if (r.code !== 0) {
          throw new Error(`child failed (code=${r.code}): ${r.stderr}`);
        }
      }
    })();
  }

  it("across N concurrent trials, every trial preserves BOTH profiles (lock fix)", async () => {
    // Pre-fix, this same harness lost a profile in nearly 100% of trials.
    // Post-fix, the lock serializes the read-modify-rename so every trial
    // must preserve both. TRIALS is sized for confidence without dragging
    // CI wall-clock too long -- each trial forks two children, waits for
    // both to acquire/release the lock, and verifies the file.
    //
    // If this fails: the lock regressed (e.g. acquire/release path removed
    // or the lock filename changed) OR the OS-level O_EXCL semantics aren't
    // being honored on the test platform.
    const TRIALS = 40;
    let observedLoss = 0;
    let bothPresent = 0;
    for (let i = 0; i < TRIALS; i++) {
      try {
        rmSync(path, { force: true });
      } catch {}
      try {
        rmSync(`${path}.lock`, { force: true });
      } catch {}
      await runConcurrentPair("alpha", "beta", i);
      const text = readFileSync(path, "utf-8");
      const hasAlpha = /\[alpha\]/.test(text);
      const hasBeta = /\[beta\]/.test(text);
      if (hasAlpha && hasBeta) bothPresent++;
      else observedLoss++;
    }
    assert.equal(
      observedLoss,
      0,
      `expected ZERO profile losses across ${TRIALS} concurrent trials (both-present=${bothPresent}, loss=${observedLoss}). The lock should serialize cross-process writers.`,
    );
  });
});

describe("upsertProfileIntoText -- case-insensitive managed-key merge", () => {
  // The AWS CLI / SDK treat credentials keys case-insensitively; a hand-edited
  // 'AWS_ACCESS_KEY_ID' is the same key as our canonical 'aws_access_key_id'.
  // The merge must recognize the casing variant and REPLACE the line in place,
  // not leave it untouched and append a duplicate lowercase line below.
  it("replaces an uppercase AWS_ACCESS_KEY_ID in place rather than appending a duplicate", () => {
    const existing = `[mcp-dev]
AWS_ACCESS_KEY_ID = OLD
aws_secret_access_key = old-secret
aws_session_token = old-token
`;
    const out = upsertProfileIntoText(existing, "mcp-dev", CREDS);
    const accessKeyLines = out.split("\n").filter((l) => /aws_access_key_id/i.test(l));
    assert.equal(
      accessKeyLines.length,
      1,
      `expected exactly one access-key line, got ${accessKeyLines.length}: ${accessKeyLines.join(" | ")}`,
    );
    assert.equal(accessKeyLines[0], "aws_access_key_id = AKIA-NEW-1");
    assert.doesNotMatch(out, /AWS_ACCESS_KEY_ID/);
  });

  it("normalizes mixed-case managed keys to canonical lowercase", () => {
    const existing = `[mcp-dev]
Aws_Access_Key_Id = OLD
AWS_SECRET_ACCESS_KEY = old-secret
aws_session_token = old-token
`;
    const out = upsertProfileIntoText(existing, "mcp-dev", CREDS);
    assert.match(out, /^aws_access_key_id = AKIA-NEW-1$/m);
    assert.match(out, /^aws_secret_access_key = secret-new-1$/m);
    assert.match(out, /^aws_session_token = token-new-1$/m);
    assert.doesNotMatch(out, /Aws_Access_Key_Id/);
    assert.doesNotMatch(out, /AWS_SECRET_ACCESS_KEY/);
  });

  it("does not double-append when all three managed keys are uppercase", () => {
    const existing = `[mcp-dev]
AWS_ACCESS_KEY_ID = OLD-AK
AWS_SECRET_ACCESS_KEY = OLD-SK
AWS_SESSION_TOKEN = OLD-TOK
`;
    const out = upsertProfileIntoText(existing, "mcp-dev", CREDS);
    // Exactly one of each managed key, all in canonical lowercase form.
    for (const k of ["aws_access_key_id", "aws_secret_access_key", "aws_session_token"]) {
      const lines = out.split("\n").filter((l) => l.startsWith(`${k} = `));
      assert.equal(lines.length, 1, `expected one '${k}' line, got ${lines.length}`);
    }
  });
});

describe("upsertProfileIntoText header matching (regression)", () => {
  const creds = {
    aws_access_key_id: "AKIA_NEW",
    aws_secret_access_key: "SEC_NEW",
    aws_session_token: "TOK_NEW",
  };
  const body = "aws_access_key_id = OLD\naws_secret_access_key = OLD\naws_session_token = OLD\n";

  // sectionName() used to do `header.slice(1, -1).trim()` on the RAW stored
  // line. splitSections' regex tolerates trailing whitespace after `]`, so on
  // "[mcp-dev]  " the slice dropped the final SPACE instead of the bracket and
  // produced "mcp-dev]" -- matching nothing. upsertProfileIntoText then
  // APPENDED a second [mcp-dev] section and left the stale credentials in the
  // first one, so ~/.aws/credentials ended up with two same-named sections and
  // whichever one botocore picked decided whether the caller got fresh creds.
  for (const [label, header] of [
    ["canonical", "[mcp-dev]"],
    ["inner spaces", "[ mcp-dev ]"],
    ["trailing space", "[mcp-dev]  "],
    ["trailing tab", "[mcp-dev]\t"],
  ] as const) {
    it(`updates in place for a ${label} header instead of appending a duplicate`, () => {
      const out = upsertProfileIntoText(`${header}\n${body}`, "mcp-dev", creds);
      const headers = out.match(/^\[.*\]\s*$/gm) ?? [];
      assert.equal(headers.length, 1, `expected exactly one section, got ${headers.length}: ${JSON.stringify(out)}`);
      assert.ok(!out.includes("OLD"), `stale credentials must not survive: ${JSON.stringify(out)}`);
      assert.ok(out.includes("aws_access_key_id = AKIA_NEW"));
      // The matched section's header is normalized to the canonical form.
      assert.equal(headers[0], "[mcp-dev]");
    });
  }

  it("still appends when the profile genuinely is absent", () => {
    const out = upsertProfileIntoText(`[other]\n${body}`, "mcp-dev", creds);
    const headers = out.match(/^\[.*\]\s*$/gm) ?? [];
    assert.deepEqual(headers, ["[other]", "[mcp-dev]"]);
  });
});

describe("upsertProfileIntoText -- configparser fidelity (colon delimiter, untrimmed headers)", () => {
  it("replaces `key: value` lines in place instead of appending duplicates", () => {
    // RawConfigParser accepts `:` as well as `=`; an appended second copy of a
    // key is a DuplicateOptionError that breaks every CLI call.
    const text =
      "[mcp-dev]\naws_access_key_id: AKIAOLD\naws_secret_access_key:OLDSECRET\naws_session_token: IQoJb3JpZ2luX2VjEOLD==\nregion: us-east-1\n";
    const out = upsertProfileIntoText(text, "mcp-dev", CREDS);
    for (const key of ["aws_access_key_id", "aws_secret_access_key", "aws_session_token"]) {
      assert.equal(out.match(new RegExp(`^${key}\\s*[=:]`, "gm"))?.length, 1, `${key} once: ${JSON.stringify(out)}`);
    }
    assert.ok(!out.includes("OLD"), `stale credentials must not survive: ${JSON.stringify(out)}`);
    assert.ok(out.includes("aws_session_token = token-new-1"));
    assert.ok(out.includes("region: us-east-1"), "an unmanaged colon line passes through verbatim");
  });

  it("splits at the EARLIEST of '=' and ':' (a colon inside the value is not the delimiter)", () => {
    const out = upsertProfileIntoText("[mcp-dev]\naws_session_token = IQo:x==\n", "mcp-dev", CREDS);
    assert.equal(
      out,
      "[mcp-dev]\naws_session_token = token-new-1\naws_access_key_id = AKIA-NEW-1\naws_secret_access_key = secret-new-1\n",
    );
  });

  it("prefers the exact header when both `[ mcp-dev ]` and `[mcp-dev]` exist", () => {
    // configparser does not trim: these are two sections. Rewriting the spaced
    // one to `[mcp-dev]` would be a DuplicateSectionError.
    const text =
      "[ mcp-dev ]\naws_access_key_id = SPACED\n\n[mcp-dev]\naws_access_key_id = OLD\naws_secret_access_key = OLD\naws_session_token = OLD\n";
    const out = upsertProfileIntoText(text, "mcp-dev", CREDS);
    assert.deepEqual(out.match(/^\[.*\]$/gm), ["[ mcp-dev ]", "[mcp-dev]"]);
    assert.ok(out.includes("aws_access_key_id = SPACED"), "the spaced section is not ours to touch");
    assert.ok(!out.includes("OLD"));
    assert.ok(
      out.endsWith(
        "[mcp-dev]\naws_access_key_id = AKIA-NEW-1\naws_secret_access_key = secret-new-1\naws_session_token = token-new-1\n",
      ),
    );
  });
});

describe("upsertProfile — trailing-whitespace header, through the real file path", () => {
  // The sectionName fix is in the pure function, but the bug's real-world
  // consequence lands in ~/.aws/credentials: a SECOND [mcp-dev] section
  // appended below the first, with the stale credentials left in the one a
  // parser may well read first. This drives the full path -- sidecar lock,
  // temp-file write, atomic rename -- so the fix is pinned where it matters,
  // not only in the string transform.
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(PRIVATE_TMP_BASE, "aws-mcp-creds-ws-"));
    path = join(dir, "credentials");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  for (const [label, header] of [
    ["trailing space", "[mcp-dev]  "],
    ["trailing tab", "[mcp-dev]\t"],
  ] as const) {
    it(`updates in place on disk for a ${label} header`, async () => {
      writeFileSync(
        path,
        `${header}
aws_access_key_id = STALE
aws_secret_access_key = stale-secret
aws_session_token = stale-token
`,
      );
      await upsertProfile(path, "mcp-dev", CREDS);
      const text = readFileSync(path, "utf-8");
      const headers = text.match(/^\[.*\]\s*$/gm) ?? [];
      assert.equal(headers.length, 1, `expected one [mcp-dev] section on disk, got ${headers.length}: ${text}`);
      assert.ok(!text.includes("STALE"), `stale credentials must not survive on disk: ${text}`);
      assert.match(text, /AKIA-NEW-1/);
      // No leftover lock or temp sidecar next to the credentials file.
      const strays = readdirSync(dir).filter((f) => f !== "credentials");
      assert.deepEqual(strays, [], `unexpected leftover files: ${strays.join(", ")}`);
    });
  }
});

describe("profileExistsInText / upsertProfile 'existed' flag", () => {
  const body = "aws_access_key_id = OLD\naws_secret_access_key = OLD\naws_session_token = OLD\n";

  it("reports false for an absent profile and true for a present one", () => {
    assert.equal(profileExistsInText("", "mcp-dev"), false);
    assert.equal(profileExistsInText(`[other]\n${body}`, "mcp-dev"), false);
    assert.equal(profileExistsInText(`[mcp-dev]\n${body}`, "mcp-dev"), true);
  });

  it("uses the same matcher as the upsert, so odd headers count as present", () => {
    // If these disagreed, the caller would be told the profile was new while
    // upsertProfileIntoText overwrote an existing section (or vice versa).
    for (const header of ["[ mcp-dev ]", "[mcp-dev]  ", "[mcp-dev]\t"]) {
      assert.equal(profileExistsInText(`${header}\n${body}`, "mcp-dev"), true, `header ${JSON.stringify(header)}`);
    }
  });

  it("does not treat the preamble (comments before the first section) as a profile", () => {
    assert.equal(profileExistsInText("# just a comment\n", "mcp-dev"), false);
  });
});

describe("upsertProfile — existed flag through the real file path", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(PRIVATE_TMP_BASE, "aws-mcp-creds-existed-"));
    path = join(dir, "credentials");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns existed:false on first write and existed:true on the overwrite", async () => {
    const first = await upsertProfile(path, "mcp-dev", CREDS);
    assert.equal(first.existed, false);
    const second = await upsertProfile(path, "mcp-dev", {
      aws_access_key_id: "AKIA-V2",
      aws_secret_access_key: "secret-v2",
      aws_session_token: "token-v2",
    });
    assert.equal(second.existed, true);
    const text = readFileSync(path, "utf-8");
    assert.match(text, /AKIA-V2/);
    assert.ok(!text.includes("AKIA-NEW-1"), "the overwrite must replace the managed keys in place");
  });

  it("returns existed:false when a DIFFERENT profile is already in the file", async () => {
    writeFileSync(path, "[other]\naws_access_key_id = SOMETHING\n");
    const r = await upsertProfile(path, "mcp-dev", CREDS);
    assert.equal(r.existed, false);
  });
});
