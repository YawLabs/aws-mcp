/**
 * The shared INI plumbing behind every file this server writes into the user's
 * AWS directory: `~/.aws/credentials` (aws_assume_role, via aws-credentials.ts)
 * and the AWS config file (aws_login_start's `[sso-session]` block and
 * aws_sso_generate_profiles' `[profile]` sections).
 *
 * Two layers live here:
 *
 *   - withLockedAtomicWrite: read -> transform -> write-to-tmp -> rename, inside
 *     a sidecar O_EXCL lock. Extracted unchanged from upsertProfile, which is now
 *     a thin caller of it, so both files get the same crash-safety (no truncated
 *     file can ever be published) and the same serialization of concurrent
 *     writers (two read-modify-renames cannot clobber each other).
 *
 *   - planConfigUpserts: a byte-preserving editor for "managed" sections. A
 *     section aws-mcp created carries a marker comment; only those sections are
 *     ever modified, and only their managed keys. Everything else in the file --
 *     comments, `[services x]` blocks, `[plugins]`, odd spacing, CRLF -- is left
 *     byte-for-byte as it was, because a user's AWS config is theirs and a
 *     reformat-on-write tool is one they stop trusting.
 */

import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fchmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assertPrivateMode, type ModeProbe } from "./private-file.js";

/**
 * Parse an INI-style file into an ordered list of sections.
 * We keep the list ordered so a round-trip preserves the user's layout.
 */
export interface Section {
  // The raw header line including brackets, e.g. "[profile foo]" or "[default]".
  // null for the pre-first-section preamble (comments / blank lines).
  header: string | null;
  // Raw text of the section body, including trailing newline.
  body: string;
}

// Single source of truth for what counts as a section header line. Both
// splitSections (which decides where a section starts) and sectionName (which
// extracts the name back out of the stored raw line) MUST use this -- they
// previously disagreed, see the sectionName comment below. planConfigUpserts
// uses it too, so the config editor and the credentials editor can never
// disagree about where a section begins.
//
// Shape: botocore reads the file with RawConfigParser, whose SECTCRE is the
// UNANCHORED `\[(?P<header>.+)\]` -- greedy up to the LAST `]`, anything after
// it ignored. So `[profile x]  # note` and `[profile x] ; note` are the header
// `profile x` to botocore. An end-anchored regex here missed them: the readers
// folded the hand-written section into the one above it, and the writer either
// rewrote its keys or appended a duplicate section that RawConfigParser then
// rejects (DuplicateSectionError breaks every CLI/SDK call). The optional
// leading U+FEFF lets a BOM-prefixed file's FIRST header be seen too; the BOM
// stays in the raw line, so it is re-emitted byte-for-byte.
const SECTION_HEADER_RE = /^\uFEFF?\[(.+)\]/;

export function splitSections(text: string): Section[] {
  const sections: Section[] = [];
  let current: Section = { header: null, body: "" };
  for (const rawLine of text.split(/\r?\n/)) {
    const headerMatch = SECTION_HEADER_RE.exec(rawLine);
    if (headerMatch) {
      if (current.header !== null || current.body !== "") {
        sections.push(current);
      }
      current = { header: rawLine, body: "" };
    } else {
      // Preserve line + trailing newline; skip the trailing fake line from
      // split on a terminating newline.
      current.body += `${rawLine}\n`;
    }
  }
  // split adds an empty final entry on a trailing newline; that produced an
  // extra \n above. Trim one trailing \n from the last section's body so a
  // round-trip on a file ending with one newline is idempotent.
  if (current.body.endsWith("\n")) current.body = current.body.slice(0, -1);
  if (current.header !== null || current.body !== "") sections.push(current);
  return sections;
}

/**
 * Extract the profile name from a stored raw header line.
 *
 * MUST parse with SECTION_HEADER_RE, not `slice(1, -1)`. splitSections stores
 * the RAW line, and the regex tolerates anything after the closing
 * bracket (whitespace, a comment). A naive slice(1, -1) on `"[mcp-dev]  "` drops the final
 * SPACE instead of the bracket, yielding `"mcp-dev]"` -- which matched no
 * profile, so upsertProfileIntoText appended a SECOND `[mcp-dev]` section and
 * left the stale credentials sitting in the first one. `[mcp-dev]\t` failed the
 * same way; `[ mcp-dev ]` and CRLF files happened to work, which is why this
 * hid for so long.
 *
 * Callers only ever pass lines splitSections stored, which by construction
 * matched SECTION_HEADER_RE -- so the exec always matches. The `?? ""` is a
 * type-level floor, not a second parsing path (a second path is exactly what
 * produced the bug above); "" matches no profile name, all of which are
 * non-empty.
 */
export function sectionName(header: string): string {
  return rawSectionName(header).trim();
}

/**
 * The header's inner text EXACTLY as RawConfigParser reads it -- untrimmed.
 * configparser does not trim section names, so `[ mcp-dev ]` is the section
 * ' mcp-dev ', distinct from `[mcp-dev]`, and a file may legally hold both.
 * Writers match on this first and fall back to the trimmed {@link sectionName}
 * only when no exact header exists: rewriting `[ mcp-dev ]` to `[mcp-dev]`
 * beside an existing `[mcp-dev]` would make a DuplicateSectionError that breaks
 * every CLI and SDK call.
 */
export function rawSectionName(header: string): string {
  return SECTION_HEADER_RE.exec(header)?.[1] ?? "";
}

/**
 * Normalize a header's inner text for a LOOSE match: trim, then collapse the
 * whitespace between the `profile` / `sso-session` keyword and the name.
 *
 * The keyword collapse matches botocore, which shlex-splits a config section
 * name: `[profile  prod]` IS the prod profile to it, and a writer that thought
 * it different would append a second `[profile prod]` that botocore then lets
 * shadow the first. The trim does NOT match botocore: configparser keeps the
 * spaces, so `[ profile prod ]` does not start with `profile` and is no profile
 * at all to botocore. The trim is tolerated only as a fallback -- findSection
 * prefers an exact header match and uses this one only when there is none.
 */
export function normalizeHeaderName(inner: string): string {
  return inner.trim().replace(/^(profile|sso-session)\s+/, "$1 ");
}

/**
 * The ownership marker. A section whose body carries a comment line matching
 * this was created by aws-mcp and may be updated by it; any other section is the
 * user's and is never modified. Matching is deliberately loose about the comment
 * character and spacing (`;managed-by: aws-mcp` counts) so a user who re-types
 * the line by hand to hand a section TO aws-mcp is not defeated by a space.
 */
export const MANAGED_MARKER_RE = /^\s*[#;]\s*managed-by: aws-mcp\b/;

// ---------------------------------------------------------------------------
// Value guard
// ---------------------------------------------------------------------------

/** Cap on any single value written into an INI file. Far above any real start
 *  URL, region, account ID, role name or profile name. */
const MAX_INI_VALUE_CHARS = 512;

/**
 * Why `value` cannot be written into an INI header or `key = value` line, or
 * null when it can.
 *
 * Every rule here closes a specific injection: a newline (or any C0 control)
 * would start a new line -- a new key or a whole new `[section]` -- inside the
 * one being written; `[` / `]` can forge or truncate a header; leading or
 * trailing whitespace is silently trimmed by the reader, so the value read back
 * would differ from the one compared; a leading `#` / `;` turns the value into
 * a comment on some readers. Applied to API-sourced values too (account names,
 * role names): they are admin-controlled, but still untrusted text.
 */
export function iniValueProblem(value: string): string | null {
  if (value.length === 0) return "is empty";
  if (value.length > MAX_INI_VALUE_CHARS) return `is longer than ${MAX_INI_VALUE_CHARS} characters`;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
  if (/[\x00-\x1f\x7f]/.test(value)) return "contains a control character (newline, tab, NUL, ...)";
  if (/[[\]]/.test(value)) return "contains '[' or ']'";
  if (value !== value.trim()) return "has leading or trailing whitespace";
  if (value.startsWith("#") || value.startsWith(";")) return "starts with '#' or ';'";
  return null;
}

/** Throwing form of {@link iniValueProblem}, for values that were already
 *  validated upstream and reaching here unsafe would be a bug. */
export function assertIniSafe(value: string, what: string): void {
  const problem = iniValueProblem(value);
  if (problem) throw new Error(`Refusing to write ${what} into an INI file: the value ${problem}.`);
}

// ---------------------------------------------------------------------------
// Managed-section upserts (byte preserving)
// ---------------------------------------------------------------------------

export interface ManagedSectionSpec {
  /** Exact header text, e.g. "profile prod-Admin" or "sso-session acme". */
  header: string;
  /** Full comment line written first in the body of a NEW section. */
  marker: string;
  /** Managed key/value pairs, in order. Rewritten on every upsert of a managed section. */
  keys: ReadonlyArray<readonly [string, string]>;
  /**
   * Keys written only when the section is CREATED and never touched afterwards.
   * `region` in a generated profile is one: a user who changes it has made a
   * choice, and the next generate run must not quietly undo it.
   */
  createOnlyKeys?: ReadonlyArray<readonly [string, string]>;
}

export type UpsertOutcome = "created" | "updated" | "unchanged" | "refused-unmanaged";

/** One physical line, kept with its own line terminator so it can be re-emitted
 *  byte-for-byte. */
interface RawLine {
  content: string;
  eol: string;
}

function toRawLines(text: string): RawLine[] {
  const out: RawLine[] = [];
  const re = /\r?\n/g;
  let last = 0;
  let m: RegExpExecArray | null = re.exec(text);
  while (m !== null) {
    out.push({ content: text.slice(last, m.index), eol: m[0] });
    last = m.index + m[0].length;
    m = re.exec(text);
  }
  if (last < text.length) out.push({ content: text.slice(last), eol: "" });
  return out;
}

function fromRawLines(lines: readonly RawLine[]): string {
  return lines.map((l) => l.content + l.eol).join("");
}

/** The file's line ending, judged by its FIRST line break: a CRLF file stays
 *  CRLF, so a Windows user's config does not come back with mixed endings. */
export function detectEol(text: string): string {
  const i = text.indexOf("\n");
  return i > 0 && text[i - 1] === "\r" ? "\r\n" : "\n";
}

interface LocatedSection {
  /** Index of the header line. */
  start: number;
  /** One past the last body line (the next header, or lines.length). */
  end: number;
}

function findSection(lines: readonly RawLine[], header: string): LocatedSection | null {
  // An exact (untrimmed) header first: configparser does not trim, so with both
  // `[ profile x ]` and `[profile x]` in the file the exact one is the section
  // the writer means. Only when there is none does the loose match apply.
  const want = normalizeHeaderName(header);
  let start = -1;
  let loose = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = SECTION_HEADER_RE.exec(lines[i].content);
    if (!m) continue;
    if (m[1] === header) {
      start = i;
      break;
    }
    if (loose < 0 && normalizeHeaderName(m[1]) === want) loose = i;
  }
  if (start < 0) start = loose;
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !SECTION_HEADER_RE.test(lines[end].content)) end++;
  return { start, end };
}

/**
 * Index of the delimiter that ends an option name, or -1. RawConfigParser
 * accepts BOTH `=` and `:` (its OPTCRE is non-greedy up to `[=:]`), so the key
 * runs up to the EARLIEST of the two: `aws_access_key_id: AKIA...` is the key
 * `aws_access_key_id`, and `aws_session_token: IQo...==` is not a key ending in
 * `: IQo...`. Splitting on `=` alone missed the colon form, so a writer appended
 * a second copy of the key -- DuplicateOptionError on every CLI call.
 */
export function optionDelimiterIndex(line: string): number {
  const eq = line.indexOf("=");
  const colon = line.indexOf(":");
  if (eq < 0) return colon;
  if (colon < 0) return eq;
  return Math.min(eq, colon);
}

/** Key of a `key = value` (or `key: value`) line, lowercased (botocore's
 *  RawConfigParser lowercases option names), or null for comments, blanks and
 *  junk. */
function lineKey(content: string): string | null {
  const t = content.trim();
  if (!t || t.startsWith("#") || t.startsWith(";")) return null;
  const at = optionDelimiterIndex(t);
  if (at <= 0) return null;
  return t.slice(0, at).trim().toLowerCase();
}

function lineValue(content: string): string {
  const at = optionDelimiterIndex(content);
  return at < 0 ? "" : content.slice(at + 1).trim();
}

/** Is the section body between `start+1` and `end` marked as aws-mcp's? */
export function isManagedBody(bodyLines: readonly string[]): boolean {
  return bodyLines.some((l) => MANAGED_MARKER_RE.test(l));
}

function upsertOne(lines: RawLine[], spec: ManagedSectionSpec, eol: string): UpsertOutcome {
  const found = findSection(lines, spec.header);
  if (!found) {
    // Append at EOF. The previous last line gets a terminator if it lacked one,
    // and a blank line separates our section from whatever came before -- but
    // an empty file gets no leading blank line.
    if (lines.length > 0) {
      const last = lines[lines.length - 1];
      if (last.eol === "") last.eol = eol;
      if (last.content.trim() !== "") lines.push({ content: "", eol });
    }
    lines.push({ content: `[${spec.header}]`, eol });
    lines.push({ content: spec.marker, eol });
    for (const [k, v] of [...spec.keys, ...(spec.createOnlyKeys ?? [])]) {
      lines.push({ content: `${k} = ${v}`, eol });
    }
    return "created";
  }

  const body = lines.slice(found.start + 1, found.end);
  if (!isManagedBody(body.map((l) => l.content))) return "refused-unmanaged";

  let changed = false;
  const seen = new Set<string>();
  const wanted = new Map(spec.keys.map(([k, v]) => [k.toLowerCase(), v] as const));
  let lastManagedIdx = -1;
  let markerIdx = -1;
  for (let i = found.start + 1; i < found.end; i++) {
    const line = lines[i];
    if (markerIdx < 0 && MANAGED_MARKER_RE.test(line.content)) markerIdx = i;
    const key = lineKey(line.content);
    if (key === null || !wanted.has(key)) continue;
    lastManagedIdx = i;
    seen.add(key);
    const want = wanted.get(key) as string;
    // Only rewrite a line whose VALUE differs, so an unchanged section keeps
    // its exact spacing (`key=value`, tabs, whatever the user had).
    if (lineValue(line.content) !== want) {
      line.content = `${key} = ${want}`;
      changed = true;
    }
  }
  const missing = spec.keys.filter(([k]) => !seen.has(k.toLowerCase()));
  if (missing.length > 0) {
    // After the last managed key, else straight after the marker -- never at the
    // section's end, where the user's blank separator lines live.
    const at = (lastManagedIdx >= 0 ? lastManagedIdx : markerIdx >= 0 ? markerIdx : found.start) + 1;
    // The line we insert after may be the file's unterminated last line.
    if (lines[at - 1].eol === "") lines[at - 1].eol = eol;
    lines.splice(at, 0, ...missing.map(([k, v]) => ({ content: `${k} = ${v}`, eol })));
    changed = true;
  }
  return changed ? "updated" : "unchanged";
}

/**
 * Apply `specs` to `text` in order and report what happened to each.
 *
 * - Absent section: appended at EOF with the marker and every key.
 * - Managed section: only the managed keys' values are replaced; missing
 *   managed keys are inserted after the last managed key. User-added keys,
 *   comments and blank lines are kept exactly. createOnlyKeys are ignored.
 * - Unmanaged section: untouched, outcome `refused-unmanaged`.
 *
 * Every byte outside a touched section is preserved, including the file's line
 * endings. `[default]` is never a valid target -- callers never build one.
 */
export function planConfigUpserts(
  text: string,
  specs: readonly ManagedSectionSpec[],
): { text: string; outcomes: UpsertOutcome[] } {
  const eol = detectEol(text);
  const lines = toRawLines(text);
  const outcomes = specs.map((spec) => {
    if (normalizeHeaderName(spec.header) === "default") {
      throw new Error("planConfigUpserts: [default] is never a managed target.");
    }
    return upsertOne(lines, spec, eol);
  });
  return { text: fromRawLines(lines), outcomes };
}

/**
 * One section of a config file as read by the managed-section editor: its
 * normalized header name, whether it carries the marker, and its key/value
 * pairs (lowercased keys, last one wins as in botocore).
 */
export interface ReadSection {
  name: string;
  managed: boolean;
  values: Map<string, string>;
}

export function readSections(text: string): ReadSection[] {
  const lines = toRawLines(text);
  const out: ReadSection[] = [];
  let current: ReadSection | null = null;
  for (const l of lines) {
    const m = SECTION_HEADER_RE.exec(l.content);
    if (m) {
      current = { name: normalizeHeaderName(m[1]), managed: false, values: new Map() };
      out.push(current);
      continue;
    }
    if (!current) continue;
    if (MANAGED_MARKER_RE.test(l.content)) current.managed = true;
    const key = lineKey(l.content);
    if (key !== null) current.values.set(key, lineValue(l.content));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Locked atomic write
// ---------------------------------------------------------------------------

/** Max wall-clock spent trying to acquire the lock before giving up. */
const LOCK_MAX_WAIT_MS = 10_000;
/**
 * Lock files older than this are considered stale (prior holder crashed
 * before unlinking). 30s is a generous upper bound on a healthy
 * read-modify-rename cycle; anything older was almost certainly orphaned.
 */
const LOCK_STALE_AFTER_MS = 30_000;
/** Base retry delay; jittered + scaled per attempt up to a cap. */
const LOCK_BASE_RETRY_MS = 25;
const LOCK_MAX_RETRY_MS = 250;
/**
 * How long an UNBROKEN run of EPERM/EACCES on the lock create is treated as a
 * delete-pending lock (contention) on Windows before it is believed and
 * rethrown. Far longer than a pending delete lasts, far shorter than
 * LOCK_MAX_WAIT_MS, so a read-only ~/.aws still fails fast with its real error.
 */
const LOCK_WIN_DENIED_GRACE_MS = 1_000;
/**
 * How long an UNBROKEN run of failures to move a STALE lock aside is retried
 * (with awaited backoff) before it is reported. Windows can refuse the rename
 * for a moment while another waiter's stat handle is open on the file; a
 * stale lock in a directory we cannot modify (read-only, sticky, a directory
 * squatting on the lock name) never clears, and must fail in about a second,
 * not after the full LOCK_MAX_WAIT_MS.
 */
const LOCK_STEAL_GRACE_MS = 1_000;

/** Test seam for acquireLock: the platform, the exclusive lock-file create,
 *  and the rename that moves a stale lock aside. */
export interface LockSeam {
  platform?: NodeJS.Platform;
  /** Stands in for `openSync(path, "wx")`; must return a real fd on success. */
  openExclusive?: (path: string) => number;
  /** Stands in for `renameSync(from, to)` when stealing a stale lock. */
  renameStale?: (from: string, to: string) => void;
}

type StealOutcome = "stolen" | "gone" | "live" | { error: unknown };

/**
 * Remove a lock judged stale, without ever removing a LIVE lock that replaced
 * it after the judgement.
 *
 * Unlinking by path cannot do that: between our stat and our unlink, a faster
 * waiter can steal the same stale lock and create a fresh one, and an unlink
 * by path then deletes THAT -- two writers inside the critical section. So the
 * lock is first RENAMED to a name only we know. A rename moves exactly one
 * file and only one renamer can move it, so whatever lands at `aside` is ours
 * alone to inspect. If it is still stale it was the orphan, and is deleted. If
 * it is fresh, we grabbed a live lock by mistake: it is put back with a hard
 * link, which (unlike a rename) never overwrites a lock someone created in the
 * meantime.
 */
function stealStaleLock(lockPath: string, rename: (from: string, to: string) => void): StealOutcome {
  const aside = `${lockPath}.stale-${process.pid}-${randomUUID()}`;
  try {
    rename(lockPath, aside);
  } catch (err) {
    // ENOENT: another waiter already moved it; just race the create again.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "gone";
    return { error: err };
  }
  let mtimeMs: number;
  try {
    mtimeMs = statSync(aside).mtimeMs;
  } catch {
    return "gone";
  }
  if (Date.now() - mtimeMs > LOCK_STALE_AFTER_MS) {
    try {
      unlinkSync(aside);
    } catch {
      // best-effort: the lock path itself is already clear
    }
    return "stolen";
  }
  // A live lock: give it back. linkSync fails with EEXIST rather than replace
  // a lock a third writer took in the instant the path was empty; a filesystem
  // without hard links falls back to a rename, guarded by an existence check.
  try {
    linkSync(aside, lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST" && !existsSync(lockPath)) {
      try {
        renameSync(aside, lockPath);
        return "live";
      } catch {
        // fall through to the cleanup below
      }
    }
  }
  try {
    unlinkSync(aside);
  } catch {
    // best-effort
  }
  return "live";
}

/**
 * Acquire a sidecar lock file via O_EXCL. Honored cross-process: both POSIX
 * `openSync(p, 'wx')` and Windows `_open` reject a `CREATE | EXCL` request
 * when the file already exists, so a second process loses the race and
 * retries.
 *
 * Stale-lock recovery: if the existing lock is older than
 * `LOCK_STALE_AFTER_MS`, the prior holder is presumed dead and the lock is
 * stolen via stealStaleLock (rename aside, verify, delete). Two waiters that
 * both judge the same orphan stale cannot both remove it -- only one rename
 * moves it -- and a waiter whose judgement went out of date (a faster waiter
 * already replaced the orphan with a live lock) puts the live lock back
 * instead of deleting it. NEITHER waiter claims the lock in the steal itself;
 * both loop and race a fresh O_EXCL create, so exactly one wins.
 *
 * What remains: putting a mistakenly-moved live lock back is not atomic with
 * the move, so a THIRD writer that creates the lock in that microsecond gap
 * shares the critical section with the live holder. That needs an orphaned
 * lock plus three simultaneous writers; it is not otherwise reachable. A
 * holder that is alive but slower than LOCK_STALE_AFTER_MS is treated as dead
 * by design.
 *
 * Every wait is awaited, so a lock that cannot be taken never blocks the
 * event loop; a stale lock that cannot be moved aside is reported after
 * LOCK_STEAL_GRACE_MS instead of spinning out the full LOCK_MAX_WAIT_MS.
 *
 * Limitation: a process killed (SIGKILL, power loss) leaves a lock that
 * blocks new writers for up to `LOCK_STALE_AFTER_MS` before recovery kicks
 * in. Acceptable for these write paths; users who hit a permanent
 * "failed to acquire lock" error can manually remove `<file>.lock`.
 */
async function acquireLock(lockPath: string, seam: LockSeam = {}): Promise<void> {
  const platform = seam.platform ?? process.platform;
  const openExclusive = seam.openExclusive ?? ((p: string) => openSync(p, "wx"));
  const renameStale = seam.renameStale ?? renameSync;
  const start = Date.now();
  let attempt = 0;
  // Start of the current unbroken run of Windows EPERM/EACCES on the lock
  // create (see the catch below); null when the last attempt was not one.
  let deniedSince: number | null = null;
  // Start of the current unbroken run of failures to move a stale lock aside.
  let stealFailedSince: number | null = null;
  while (true) {
    // Timeout check at the top of the loop so EVERY iteration -- including
    // the stale-recovery and stat-failed `continue` paths below -- is bounded
    // by LOCK_MAX_WAIT_MS. Without this, two processes that keep recreating
    // the lock between our openSync and statSync could starve us forever.
    if (Date.now() - start > LOCK_MAX_WAIT_MS) {
      throw new Error(
        `Timed out: failed to acquire lock at ${lockPath} after ${LOCK_MAX_WAIT_MS}ms. If a previous writer crashed, remove the lock file manually.`,
      );
    }
    // Phase 1: try to atomically claim the lock file. The catch only fires
    // on openSync failure; write/close errors are handled separately in
    // Phase 2. Splitting the two paths keeps the cleanup intent explicit --
    // openSync-fail has nothing to unlink, write/close-fail does.
    let fd: number | null = null;
    try {
      fd = openExclusive(lockPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (platform === "win32" && (code === "EPERM" || code === "EACCES")) {
        // Under contention Windows can fail the O_EXCL create with EPERM
        // instead of EEXIST. Measured on win32-arm64: 0-4 spurious EPERM
        // failures on the lock create per 1600 writes from 16 processes (10
        // across 8 runs), and
        // one in the 2-process trials of aws-credentials.test.ts. The likely
        // mechanism is a lock file the previous holder has unlinked but whose
        // delete is still PENDING (another handle -- a waiter's statSync, an
        // antivirus scan -- is open on it), which Windows reports as
        // ACCESS_DENIED. Either way it is contention, not a permissions
        // problem, and clears within milliseconds: back off and retry, but
        // only for LOCK_WIN_DENIED_GRACE_MS of UNBROKEN denials, so a
        // genuinely read-only directory still surfaces its real EPERM quickly
        // instead of a misleading lock timeout. The stale check below is
        // skipped: there may be no stat-able file to judge.
        deniedSince ??= Date.now();
        if (Date.now() - deniedSince > LOCK_WIN_DENIED_GRACE_MS) throw err;
        await delay(LOCK_BASE_RETRY_MS + Math.random() * LOCK_BASE_RETRY_MS);
        continue;
      }
      deniedSince = null;
      if (code !== "EEXIST") {
        // openSync itself failed for a non-EEXIST reason (EPERM on a
        // read-only ~/.aws, ENOENT on a missing parent dir, ENOSPC on a
        // full disk, ...). No lock file was created; nothing to clean up.
        // Propagate so the caller sees the real error instead of timing
        // out later with a misleading "failed to acquire lock" message.
        throw err;
      }
      // EEXIST: another writer holds the lock. Fall through to the
      // stale-check + backoff below.
    }

    if (fd !== null) {
      // Phase 2: lock is ours. Stamp it + close. If either throws, the
      // lock file exists but may be empty/garbled -- orphan-clean so new
      // writers don't block on it for LOCK_STALE_AFTER_MS.
      try {
        try {
          writeSync(fd, `pid=${process.pid} time=${Date.now()}\n`);
        } finally {
          closeSync(fd);
        }
        return;
      } catch (err) {
        try {
          unlinkSync(lockPath);
        } catch {
          // best-effort
        }
        throw err;
      }
    }
    let lockMtimeMs: number;
    try {
      lockMtimeMs = statSync(lockPath).mtimeMs;
    } catch {
      // Lock removed under us between EEXIST and statSync; loop and race
      // openSync fresh (we don't claim it on this iteration).
      continue;
    }
    if (Date.now() - lockMtimeMs > LOCK_STALE_AFTER_MS) {
      const outcome = stealStaleLock(lockPath, renameStale);
      if (outcome === "stolen" || outcome === "gone") {
        // The path is clear (or was cleared by another waiter): race the
        // O_EXCL create again at once. We don't claim the lock here.
        stealFailedSince = null;
        continue;
      }
      if (typeof outcome === "object") {
        // Could not move the stale lock aside. Never loop on this without
        // awaiting: that spin held the event loop for the whole
        // LOCK_MAX_WAIT_MS. Back off below, and once the failure has lasted
        // LOCK_STEAL_GRACE_MS report it -- it is the real problem, and no
        // amount of waiting fixes a lock we are not allowed to remove.
        stealFailedSince ??= Date.now();
        if (Date.now() - stealFailedSince > LOCK_STEAL_GRACE_MS) {
          const e = outcome.error;
          const why = e instanceof Error ? e.message : String(e);
          throw new Error(
            `The lock at ${lockPath} is stale (older than ${LOCK_STALE_AFTER_MS / 1000}s) but could not be removed (${why}). Remove the lock file manually.`,
            { cause: e },
          );
        }
      } else {
        // "live": someone else holds a fresh lock; wait for it like any other.
        stealFailedSince = null;
      }
    } else {
      stealFailedSince = null;
    }
    const cappedAttempt = Math.min(attempt, 8);
    const baseDelay = Math.min(LOCK_BASE_RETRY_MS * (1 + cappedAttempt), LOCK_MAX_RETRY_MS);
    await delay(baseDelay + Math.random() * baseDelay);
    attempt++;
  }
}

function releaseLock(lockPath: string): void {
  try {
    unlinkSync(lockPath);
  } catch {
    // Best-effort: the lock may have already been swept by a stale-recovery
    // pass from another process. Either way we're done with it.
  }
}

/**
 * Write EVERY byte of `text` to `fd`, looping until the buffer is drained.
 *
 * writeSync returns how many bytes it actually wrote, and POSIX permits that
 * to be FEWER than requested -- pipes, network filesystems (a ~/.aws on NFS
 * or a mounted share is not exotic) and EINTR-interrupted syscalls all
 * produce short writes. Crucially a short write does NOT throw, so the
 * caller's try/catch never sees it: dropping writeSync's return value would
 * renameSync a TRUNCATED file over the user's real credentials. That is both
 * data loss (the other profiles in the file are gone) and a broken-auth state
 * (the profile we just wrote is half a secret key), and the atomic-rename
 * dance exists precisely to make that impossible.
 *
 * The loop tracks BYTE offsets into a Buffer rather than string indices: a
 * multi-byte UTF-8 character split across a short write would desync a
 * string-sliced retry and corrupt the output.
 *
 * A non-positive return would spin forever, so it is treated as a hard
 * failure instead. That throws into the caller's catch, which unlinks the tmp
 * file and propagates -- an error beats a hung call, and beats a truncated
 * file.
 */
export function writeAllSync(fd: number, text: string): void {
  const buf = Buffer.from(text, "utf-8");
  let written = 0;
  while (written < buf.byteLength) {
    const n = writeSync(fd, buf, written, buf.byteLength - written);
    if (n <= 0) {
      throw new Error(
        `Write stalled after ${written} of ${buf.byteLength} bytes; refusing to rename a truncated file over the original.`,
      );
    }
    written += n;
  }
}

/**
 * Rename with one retry on Windows sharing errors. A rename onto a file another
 * process holds open (an editor, an antivirus scan, a concurrent `aws` reading
 * the config) fails with EPERM / EBUSY / EACCES there; it almost always clears
 * within milliseconds. One retry, per the single-retry rule -- a second failure
 * is a real problem and is surfaced.
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  try {
    renameSync(from, to);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw err;
    await delay(100);
    renameSync(from, to);
  }
}

/**
 * Decode `buf` as UTF-8, refusing rather than repairing invalid bytes.
 *
 * readFileSync(path, "utf-8") silently turns every invalid sequence into
 * U+FFFD, and the rewrite would then publish those replacement characters over
 * the user's original bytes -- a Latin-1 comment, or a value pasted from a
 * cp1252 editor, corrupted for good by a tool that only meant to touch one
 * section. A fatal decoder throws instead, and the write is refused with the
 * file named, so nothing is lost. ignoreBOM keeps a leading UTF-8 BOM in the
 * string as U+FEFF (the default would strip it), so it is re-emitted
 * byte-for-byte as it was with readFileSync. Exported for tests.
 */
export function decodeUtf8Strict(buf: Uint8Array, path: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    throw new Error(
      `Refusing to rewrite ${path}: it is not valid UTF-8, and rewriting it would replace the invalid bytes for good. Re-save the file as UTF-8 and retry.`,
    );
  }
}

export interface LockedWriteOptions {
  /**
   * Verify the tmp file really is 0600 before writing (assertPrivateMode), and
   * refuse the write if it is not. TRUE for the credentials file, which holds
   * secrets. FALSE for the config file: it holds no secrets, so a WSL / CIFS /
   * FAT mount that reports 0777 must not make generating profiles impossible.
   * The file is still created 0600 either way.
   */
  requirePrivate: boolean;
  /** Completes assertPrivateMode's message; names the env var that chose the path. */
  privateHint?: string;
  /**
   * mkdir -p the file's directory (0700) before taking the lock. A brand-new
   * per-user HOME has no `.aws`, and the lock file cannot be created without it.
   */
  ensureDir?: boolean;
  /** Test seam: platform + mode probe handed to assertPrivateMode, so the
   *  mode-ignoring-filesystem branch is drivable from any host. */
  privateModeOpts?: { platform?: NodeJS.Platform; probe?: ModeProbe };
  /** Test seam: platform + lock-file create used by the lock acquire, so the
   *  Windows delete-pending EPERM branch is drivable from any host. */
  lockSeam?: LockSeam;
}

/** Max symlink hops followed by hand for a dangling chain (Linux's MAXSYMLINKS). */
const MAX_SYMLINK_HOPS = 40;

/**
 * The real file behind `path` (symlinks resolved), or `path` itself when
 * nothing exists there yet.
 *
 * realpathSync throws ENOENT for a DANGLING symlink too (a/config -> b/config
 * with b/config not created yet), so ENOENT alone does not mean "nothing here":
 * treating it that way renamed the tmp file over the link and replaced it with
 * a regular file, and b/config was never created. So on ENOENT, lstat the path;
 * if it is a link, follow it by hand until reaching a path where nothing
 * exists, and write there.
 *
 * Two details keep the hand walk agreeing with the kernel:
 *  - A relative link target is resolved against the PHYSICAL directory holding
 *    the link (realpath of the parent), not the textual one. With ~/.aws ->
 *    data/awscfg and data/awscfg/config -> ../shared/config, the OS reads
 *    data/shared/config; resolving `..` lexically from ~/.aws gave
 *    ~/shared/config, a stray file, and the link stayed dangling.
 *  - When nothing exists at the path, its PARENT may still be a dangling
 *    directory link (~/.aws -> a dotfiles dir not created yet, symlink or
 *    junction). The parent is resolved the same way and the basename rejoined,
 *    so ensureDir creates the link's target directory instead of failing to
 *    mkdir over the dangling link.
 * All recursion shares one hop budget, so a loop anywhere ends in ELOOP.
 */
function resolveWriteTarget(path: string, budget = { hops: MAX_SYMLINK_HOPS }): string {
  let current = path;
  for (;;) {
    try {
      return realpathSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    let isLink: boolean;
    try {
      isLink = lstatSync(current).isSymbolicLink();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const parent = dirname(current);
      if (parent === current) return current;
      return join(resolveWriteTarget(parent, budget), basename(current));
    }
    if (!isLink) return current;
    if (--budget.hops < 0) {
      const loop = new Error(`Too many levels of symbolic links: ${path}`) as NodeJS.ErrnoException;
      loop.code = "ELOOP";
      throw loop;
    }
    // The link exists, so its parent directory does; realpath it so `..` in a
    // relative target climbs the physical tree, as the kernel does.
    current = resolve(realpathSync(dirname(current)), readlinkSync(current));
  }
}

/**
 * Read `path` (as "" when absent), hand it to `transform`, and atomically
 * replace the file with the result -- all under the `<path>.lock` sidecar lock.
 *
 * `transform` returns null for "no change": then nothing is written and no
 * rename happens, so an idempotent rerun leaves the file's mtime alone (and a
 * file that did not exist is not created).
 *
 * The tmp file is opened with mode 0o600 and fchmod-ed to it before any byte is
 * written (a no-op on Windows; on oam before 0.19.1 the open mode alone did not
 * stick), so the destination inherits those permissions through the rename --
 * matching the AWS CLI's own behavior. If anything between the open and the
 * rename throws -- assertPrivateMode included -- the tmp file is unlinked and the
 * lock released, so nothing is stranded. `transform` (and the read before it)
 * runs before the tmp file exists: a throw there leaves no tmp file behind and
 * only releases the lock.
 *
 * The fchmod is not redundant belt-and-braces: open's mode argument is honoured
 * by node (and only ever narrowed by umask, never widened), but oam before
 * 0.19.1 DROPPED it -- measured 2026-09-20 on WIN32/ARM64, oam 0.16.2: a file
 * opened 0o400 came back writable where node marks it read-only. oam 0.19.1
 * and later (the launcher's floor among them) honour it like node, but a client running `oam run`
 * directly bypasses the floor, and a mount with no inode mode ignores both.
 * It goes on the fd rather than the path so there is no moment where the file
 * holds content at a wider mode.
 */
export async function withLockedAtomicWrite(
  givenPath: string,
  transform: (text: string) => string | null,
  opts: LockedWriteOptions,
): Promise<{ changed: boolean }> {
  // An empty path is what aws-paths returns for a set-but-empty
  // AWS_CONFIG_FILE / AWS_SHARED_CREDENTIALS_FILE ("no file" to botocore).
  // dirname("") is ".", so without this guard the write would land in the
  // working directory. Callers turn this into a user-facing message first;
  // this is the backstop.
  if (givenPath === "")
    throw new Error(
      "Refusing to write: the AWS file path is empty (its environment variable is set to an empty value).",
    );
  // Write THROUGH a symlink, not over it. A dotfiles-managed ~/.aws/config ->
  // ~/dotfiles/aws/config would otherwise be replaced by a regular file: rename
  // swaps the directory entry, so the link is lost and the dotfiles copy never
  // sees the change. The lock, the tmp file and the rename all sit beside the
  // TARGET, which also keeps the rename on one filesystem. `aws configure sso`
  // writes in place and keeps the link; this matches it.
  const path = resolveWriteTarget(givenPath);
  // mkdir AFTER resolving: a dangling link's target directory may not exist
  // yet, and a recursive mkdir onto a dangling directory link (~/.aws ->
  // missing dir) fails, so create the resolved directory instead.
  if (opts.ensureDir) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = `${path}.lock`;
  await acquireLock(lockPath, opts.lockSeam);
  try {
    const existing = existsSync(path) ? decodeUtf8Strict(readFileSync(path), path) : "";
    // Inside the lock, so the transform sees the text it is about to replace --
    // a plan computed from an earlier read would be a lost update.
    const nextText = transform(existing);
    if (nextText === null) return { changed: false };
    // randomUUID suffix prevents two same-process callers from clobbering
    // each other's in-flight tmp writes; the lock above prevents cross-
    // process clobber via the read-modify-rename race.
    const tmpPath = `${path}.tmp-${process.pid}-${randomUUID()}`;
    const fd = openSync(tmpPath, "w", 0o600);
    try {
      try {
        // Before writeAllSync, so the content never exists on disk at a mode
        // open(2) set and something ignored (oam before 0.19.1 did).
        fchmodSync(fd, 0o600);
        // And VERIFY it, before any secret byte exists, when the file holds
        // secrets. fchmod succeeding is not the same as the mode being set: on a
        // filesystem with no inode mode it returns success and changes nothing,
        // which would leave plaintext credentials in a world-readable AND
        // world-writable file with nothing able to detect it. Reachable through
        // a documented, advertised variable -- AWS_SHARED_CREDENTIALS_FILE
        // pointed at a Windows-side ~/.aws so a WSL distro and its Windows host
        // share one credentials file. Measured 0777 there against the real
        // upsertProfile. Throwing here hands control to the catch below, which
        // unlinks the tmp file, so nothing is stranded and nothing secret was
        // written.
        if (opts.requirePrivate) {
          assertPrivateMode(
            fd,
            tmpPath,
            opts.privateHint ?? "Point the file at a path on a native filesystem.",
            opts.privateModeOpts ?? {},
          );
        }
        // Loops on the byte count: a partial write must not be renamed over
        // the real file. See writeAllSync.
        writeAllSync(fd, nextText);
      } finally {
        closeSync(fd);
      }
      await renameWithRetry(tmpPath, path);
    } catch (err) {
      // The tmp file may hold plaintext credentials. A failed writeSync /
      // closeSync / renameSync would otherwise strand it at
      // `<path>.tmp-<pid>-<uuid>` forever -- no cleanup path looks for that
      // name. Unlink is best-effort and must not mask the real error, so its
      // own failure is swallowed and `err` is rethrown untouched.
      //
      // Only reachable BEFORE a successful rename: once the rename returns,
      // tmpPath no longer exists and nothing after it can throw.
      try {
        unlinkSync(tmpPath);
      } catch {
        // best-effort
      }
      throw err;
    }
    return { changed: true };
  } finally {
    releaseLock(lockPath);
  }
}
