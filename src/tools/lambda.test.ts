/**
 * Handler + subprocess tests for aws_lambda_invoke (tools/lambda.ts).
 *
 * The tool's contract has three halves that a stdout-only fake would not
 * exercise, so all of them are driven through the real subprocess path at the
 * fake aws binary:
 *   - the METADATA envelope on stdout (StatusCode / FunctionError / LogResult),
 *   - the response BODY, which arrives in a positional outfile the handler
 *     mints and reads itself, and
 *   - the temp-directory lifecycle, which has to survive the failure paths too.
 *
 * Routing is via the documented AWS_MCP_TEST_AWS_COMMAND /
 * AWS_MCP_TEST_AWS_PREFIX_ARGS knobs (aws-cli.ts) rather than a per-call
 * command/prefixArgs override, because this handler deliberately exposes no
 * such knob -- doing so would put argv injection on the MCP surface.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { _resetSession } from "../session.js";
import { modeHonouringTmpBase } from "../testing/tmpdir-modes.js";
import { invokeChildEnv, invokeTimeouts, lambdaPrivateModeTestHook, lambdaTools } from "./lambda.js";

// Not os.tmpdir(): these cases write files whose 0600 is enforced, and on a
// filesystem that ignores chmod the product refuses outright (lambda.ts's
// createPrivateFile, via private-file.ts). A base that honours modes keeps them exercising the behaviour
// they are about on a machine whose TMPDIR points into a Windows drive.
const PRIVATE_TMP_BASE = modeHonouringTmpBase() ?? tmpdir();

const tool = lambdaTools.find((t) => t.name === "aws_lambda_invoke");
if (!tool) throw new Error("lambdaTools missing aws_lambda_invoke");

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_AWS = join(__dirname, "..", "testing", "fake-aws.js");

// A private temp root for this process, set before anything calls the handler.
//
// node --test runs each test FILE in its own process, in PARALLEL, and this file
// and lambda.realcli.test.ts both drive lambda.ts's
// mkdtempSync(join(tmpdir(), "aws-mcp-lambda-")) -- so a scan of the machine
// temp dir sees the other process's scratch dirs appear and vanish mid-assertion.
// With AWS_MCP_REAL_CLI_TESTS=1 (release.sh's test step) that failed 2 runs in 3
// here, reported as "aws_lambda_invoke leaks a temp directory". os.tmpdir()
// re-reads TEMP/TMP (win32) / TMPDIR (POSIX) on every call, so pointing them at
// a private root makes both the handler's dirs and the scan below process-local.
// The root's own prefix deliberately does NOT start with "aws-mcp-lambda-".
const TMP_ROOT = mkdtempSync(join(PRIVATE_TMP_BASE, "aws-mcp-lambdatests-"));
const TMP_SNAPSHOT = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
process.env.TEMP = TMP_ROOT;
process.env.TMP = TMP_ROOT;
process.env.TMPDIR = TMP_ROOT;

after(() => {
  for (const [key, value] of Object.entries(TMP_SNAPSHOT)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(TMP_ROOT, { recursive: true, force: true });
});

/**
 * The handler's own scratch directories, by the prefix mkdtempSync is given.
 *
 * Used as a before/after set comparison rather than a bare count so an
 * unrelated leftover from a previous run cannot turn into a false failure. Safe
 * against interference from sibling test FILES because the scan is confined to
 * this process's private temp root (above), and node:test runs the subtests
 * within one file sequentially.
 */
function lambdaTmpDirs(): string[] {
  return readdirSync(tmpdir())
    .filter((n) => n.startsWith("aws-mcp-lambda-"))
    .sort();
}

type InvokeData = {
  command?: string;
  statusCode?: number;
  functionError?: string;
  executedVersion?: string;
  payload?: unknown;
  logTail?: string;
  payloadTruncated?: boolean;
};
type InvokeResult = {
  ok: boolean;
  data?: InvokeData;
  error?: string;
  errorKind?: string;
  rawBody?: string;
  suggestion?: string;
};

let counter = 0;

describe("aws_lambda_invoke — progress reporting", () => {
  // Same fake wiring the result-shaping suite uses; without it the handler
  // spawns the REAL aws CLI and the assertions fail on a genuine invoke error.
  beforeEach(() => {
    process.env.AWS_MCP_TEST_AWS_COMMAND = process.execPath;
    process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = JSON.stringify([FAKE_AWS]);
    _resetSession();
  });

  afterEach(() => {
    delete process.env.AWS_MCP_TEST_AWS_COMMAND;
    delete process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS;
    delete process.env.AWS_MCP_FAKE_SCENARIO;
    _resetSession();
  });

  it("emits one starting notification naming the function and the effective timeout", async () => {
    // A Lambda may run up to 15 minutes and this tool's description tells
    // callers to raise timeoutMs to match, so silence for that long is
    // indistinguishable from a hang. One line, no fake intermediate steps.
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_success";
    const seen: Array<{ progress: number; total?: number; message?: string }> = [];
    const r = await tool.handler(
      { functionName: "my-fn" },
      {
        reportProgress: (progress: number, total?: number, message?: string) => seen.push({ progress, total, message }),
      },
    );
    assert.equal(r.ok, true);
    assert.equal(seen.length, 1, "exactly one notification -- a single invoke has no honest intermediate steps");
    assert.equal(seen[0].total, undefined, "no denominator is manufactured for an indivisible call");
    assert.match(seen[0].message ?? "", /Invoking my-fn/);
    assert.match(seen[0].message ?? "", /timeout 60s/, "names the DEFAULT bound, not 'undefined'");
  });

  it("names the qualifier and a raised timeout when they are supplied", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_success";
    const seen: string[] = [];
    await tool.handler(
      { functionName: "my-fn", qualifier: "PROD", timeoutMs: 900_000 },
      { reportProgress: (_p: number, _t?: number, message?: string) => seen.push(message ?? "") },
    );
    assert.match(seen[0] ?? "", /Invoking my-fn:PROD \(timeout 900s\)/);
  });

  it("works with no ctx at all, and with a throwing reportProgress", async () => {
    // Progress is advisory: a host that sends no progressToken, or one whose
    // transport hiccups, must not fail an invoke that otherwise succeeded.
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_success";
    const bare = await tool.handler({ functionName: "my-fn" });
    assert.equal(bare.ok, true);

    // The second half: a reportProgress that throws synchronously. The server's
    // own buildToolContext cannot do that, but an embedder's ctx can, and the
    // notification is advisory -- the invoke must still go out and succeed.
    let calls = 0;
    const throwing = (await tool.handler(
      { functionName: "my-fn" },
      {
        reportProgress: () => {
          calls++;
          throw new Error("transport hiccup");
        },
      },
    )) as InvokeResult;
    assert.equal(calls, 1, "the notification was attempted");
    assert.equal(throwing.ok, true, `a throwing reportProgress failed the invoke: ${throwing.error}`);
    assert.deepEqual(throwing.data?.payload, { ok: true, greeting: "hello" });
  });
});

describe("aws_lambda_invoke — declared annotations", () => {
  it("declares a destructive, non-idempotent, open-world tool", () => {
    // This tool executes SOMEBODY ELSE'S CODE, and destructiveHint is the field
    // an MCP client's auto-approve policy reads to decide whether to run it
    // without asking. The source carries a 15-line comment ending "and it must
    // stay that way"; this is what actually holds it there. deepEqual on the
    // WHOLE object rather than four separate asserts, so an added-and-wrong
    // sixth field fails too.
    assert.deepEqual(tool.annotations, {
      title: "Invoke a Lambda function",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
  });
});

describe("aws_lambda_invoke — invoke timers and child environment (pure)", () => {
  // Both helpers are exported for exactly this: the relationship between the
  // three timers, and which spelling of AWS_MAX_ATTEMPTS wins, are the fix for a
  // function being invoked three times. Pinning them here costs nothing, where
  // driving the same ground through real timers costs minutes.

  it("gives the CLI 10s more than the caller asked for, and keeps the kill 5s behind that", () => {
    assert.deepEqual(invokeTimeouts(undefined), { waitS: 60, readTimeoutS: 70, spawnTimeoutMs: 75_000 });
    assert.deepEqual(invokeTimeouts(900_000), { waitS: 900, readTimeoutS: 910, spawnTimeoutMs: 915_000 });
    // Sub-second values round UP, so readTimeoutS can never be 0: to the CLI,
    // `--cli-read-timeout 0` means block forever, which would leave our kill as
    // the only bound and lose the URL the CLI's message carries.
    assert.deepEqual(invokeTimeouts(300), { waitS: 1, readTimeoutS: 11, spawnTimeoutMs: 16_000 });
  });

  it("clamps to Lambda's 15-minute synchronous ceiling, the value that overflowed a Node timer included", () => {
    for (const ms of [3_600_000, 3_000_000_000]) {
      const t = invokeTimeouts(ms);
      assert.equal(t.waitS, 900, `${ms} was not clamped`);
      assert.equal(t.readTimeoutS, 910);
      assert.equal(t.spawnTimeoutMs, 915_000);
      // Not only honesty about what Lambda will do: Node fires a setTimeout
      // longer than 2^31-1 ms after 1 ms instead, so an unclamped 3e9 timed the
      // call out immediately.
      assert.ok(t.spawnTimeoutMs < 2_147_483_647);
    }
  });

  it("falls back to the default for a value the input schema would have refused", () => {
    // Defense in depth, like the handler's own validation: the MCP layer rejects
    // these, an in-process caller does not.
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.deepEqual(invokeTimeouts(bad), { waitS: 60, readTimeoutS: 70, spawnTimeoutMs: 75_000 }, `${bad}`);
    }
  });

  it("sets AWS_MAX_ATTEMPTS=1 and drops every other spelling of it", () => {
    // Windows env names are case-insensitive but a JS object's keys are not.
    // Node and oam >= 0.18.0 hand over the upper-case duplicate (older oam
    // handed over the last key in the object). Deleting the variants is what
    // makes "the invoke is sent once" hold whatever the tie-break.
    const base: NodeJS.ProcessEnv = {
      PATH: "p",
      aws_max_attempts: "5",
      Aws_Max_Attempts: "7",
      AWS_MAX_ATTEMPTS: "9",
    };
    assert.deepEqual(invokeChildEnv(base), { PATH: "p", AWS_MAX_ATTEMPTS: "1" });
    // The input is left alone: the caller hands in process.env itself.
    assert.deepEqual(base, { PATH: "p", aws_max_attempts: "5", Aws_Max_Attempts: "7", AWS_MAX_ATTEMPTS: "9" });
  });
});

describe("aws_lambda_invoke — input validation (no subprocess)", () => {
  // These reject before any spawn, so they need no fake wiring at all. That is
  // itself part of the contract: a bad functionName must never reach argv.
  //
  // Hazard rule, the same one paginate.test.ts and resource.integration.test.ts
  // follow: pin a command that cannot exist, so a regression in any validator
  // below fails to SPAWN instead of invoking Lambda under the developer's own
  // profile. Without it runAwsCall falls back to the bare name `aws`
  // (`opts.command ?? envCommand ?? "aws"`) and resolves it on PATH -- verified:
  // a validation-passing input from this describe's ambient environment reached
  // the installed CLI. Only `file://` and `fileb://` values have a second line
  // of defence in runAwsCall; a name past the length cap, or a qualifier with
  // `/` or `:`, has none.
  beforeEach(() => {
    process.env.AWS_MCP_TEST_AWS_COMMAND = "__no_such_binary__";
  });

  afterEach(() => {
    delete process.env.AWS_MCP_TEST_AWS_COMMAND;
  });

  it("rejects a missing functionName", async () => {
    const r = (await tool.handler({})) as InvokeResult;
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /functionName is required/);
    // An input-validation failure holds no classified kind from aws-cli.ts, so
    // errorKind must stay ABSENT rather than be invented. See ToolResult.
    assert.equal(r.errorKind, undefined);
  });

  it("rejects a functionName that would pose as a flag", async () => {
    const r = (await tool.handler({ functionName: "--profile evil" })) as InvokeResult;
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /Invalid functionName/);
  });

  it("rejects a functionName past the 256-char Invoke maximum", async () => {
    // 257, not 171: the accepting half of this bound is at the fake (see the
    // maxima test in the result-shaping suite), and the pin above is what keeps
    // a regression here from spawning anything.
    const r = (await tool.handler({ functionName: "a".repeat(257) })) as InvokeResult;
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /256-char maximum/);
  });

  it("rejects a qualifier that would pose as a flag", async () => {
    const r = (await tool.handler({ functionName: "fn", qualifier: "-x" })) as InvokeResult;
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /Invalid qualifier/);
  });

  it("rejects an empty or over-long qualifier", async () => {
    // Both are reachable from a plain MCP client: the schema is
    // z.string().optional() with no .min(1)/.max(128), so this handler-level
    // guard is the only thing standing between a caller and an argv entry that
    // is either empty or 129+ chars.
    for (const qualifier of ["", "a".repeat(129)]) {
      const r = (await tool.handler({ functionName: "fn", qualifier })) as InvokeResult;
      assert.equal(r.ok, false, `accepted a ${qualifier.length}-char qualifier`);
      assert.match(r.error ?? "", /must be 1-128 characters/);
      assert.equal(r.errorKind, undefined);
    }
  });

  it("rejects a qualifier that leads with a dot or could become a paramfile reference", async () => {
    // `.` is in the charset now, for $LATEST.PUBLISHED -- but only inside the
    // value. `:` and `/` stay out precisely so a qualifier can never spell
    // `file://`: the CLI would replace it with the contents of that local file
    // (verified), and a qualifier is a value a prompt can reach.
    for (const qualifier of [".x", ".", "file://x", "fileb://x", "a/b", "a:b"]) {
      const r = (await tool.handler({ functionName: "fn", qualifier })) as InvokeResult;
      assert.equal(r.ok, false, `accepted the qualifier ${JSON.stringify(qualifier)}`);
      assert.match(r.error ?? "", /Invalid qualifier/);
      assert.equal(r.errorKind, undefined);
    }
  });

  it("rejects a non-RequestResponse invocationType with a message naming the scope decision", async () => {
    const r = (await tool.handler({ functionName: "fn", invocationType: "Event" })) as InvokeResult;
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /only 'RequestResponse'/i);
  });
});

describe("aws_lambda_invoke — result shaping (via fake-aws subprocess)", () => {
  beforeEach(() => {
    process.env.AWS_MCP_TEST_AWS_COMMAND = process.execPath;
    process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = JSON.stringify([FAKE_AWS]);
    _resetSession();
  });

  afterEach(() => {
    delete process.env.AWS_MCP_TEST_AWS_COMMAND;
    delete process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS;
    delete process.env.AWS_MCP_FAKE_SCENARIO;
    delete process.env.AWS_MCP_FAKE_ARGV_OUT;
    _resetSession();
  });

  it("returns the parsed outfile body, the decoded log tail, and the metadata", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_success";
    const r = (await tool.handler({ functionName: "my-fn", payload: { k: 1 } })) as InvokeResult;
    assert.equal(r.ok, true);
    // The BODY comes from the outfile, not stdout -- this is the assertion that
    // fails if the outfile plumbing regresses.
    assert.deepEqual(r.data?.payload, { ok: true, greeting: "hello" });
    assert.equal(r.data?.statusCode, 200);
    assert.equal(r.data?.executedVersion, "$LATEST");
    assert.equal(r.data?.functionError, undefined);
    assert.equal(r.data?.payloadTruncated, undefined);
    // logTail must be DECODED text, not the base64 the API sends. This is the
    // tool's differentiator, so it is asserted on content rather than presence.
    assert.match(r.data?.logTail ?? "", /hello from the handler/);
    assert.doesNotMatch(r.data?.logTail ?? "", /^[A-Za-z0-9+/=]+$/);
    assert.match(r.data?.command ?? "", /lambda/);
    assert.match(r.data?.command ?? "", /invoke/);
  });

  it("reports a thrown handler as ok:true with functionError set, keeping payload and logTail", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_function_error";
    const r = (await tool.handler({ functionName: "my-fn" })) as InvokeResult;
    // The deliberate call: the INVOCATION succeeded, the function's code threw.
    // The CLI exits 0 here, so ok:false would be a failure no layer observed --
    // and would drop the two fields that explain the throw.
    assert.equal(r.ok, true);
    assert.equal(r.data?.functionError, "Unhandled");
    assert.equal(r.data?.statusCode, 200);
    assert.deepEqual((r.data?.payload as { errorMessage?: string })?.errorMessage, "boom");
    assert.match(r.data?.logTail ?? "", /hello from the handler/);
  });

  it("surfaces a service failure as ok:false with the classified kind and stderr", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_not_found";
    const r = (await tool.handler({ functionName: "missing-fn" })) as InvokeResult;
    assert.equal(r.ok, false);
    assert.equal(r.errorKind, "nonzero_exit");
    assert.match(r.error ?? "", /ResourceNotFoundException/);
    assert.match(r.rawBody ?? "", /Function not found/);
    // AWS_MAX_ATTEMPTS=1 makes the CLI write "(reached max retries: 0)" on every
    // Lambda service error, which used to defeat the classifier's pattern and
    // cost the most common Lambda mistake there is its remedy. The fake prints
    // that captured shape, so this is what holds errors.ts to it.
    assert.match(r.suggestion ?? "", /Verify the resource identifier/);
  });

  it("maps an empty outfile to a null payload", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_empty_response";
    const r = (await tool.handler({ functionName: "my-fn" })) as InvokeResult;
    assert.equal(r.ok, true);
    assert.equal(r.data?.payload, null);
  });

  it("keeps a non-JSON response body as text instead of failing the call", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_nonjson_response";
    const r = (await tool.handler({ functionName: "my-fn" })) as InvokeResult;
    assert.equal(r.ok, true);
    assert.equal(r.data?.payload, "plain text, not JSON");
  });

  it("accepts all four legal functionName forms", async () => {
    // Wired at the fake deliberately: these names PASS validation, so an
    // unwired handler call would spawn the real `aws` binary against whatever
    // credentials the machine happens to have.
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_success";
    for (const name of [
      "my-function",
      "my-function:PROD",
      "123456789012:function:my-fn",
      "arn:aws:lambda:us-east-1:123456789012:function:my-fn",
    ]) {
      const r = (await tool.handler({ functionName: name })) as InvokeResult;
      assert.equal(r.ok, true, `rejected ${name}: ${r.error}`);
    }
  });

  it("clips an oversized response and flags it rather than parsing a clipped document", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_large_response";
    const r = (await tool.handler({ functionName: "my-fn" })) as InvokeResult;
    assert.equal(r.ok, true);
    assert.equal(r.data?.payloadTruncated, true);
    // Text, not an object: a clipped JSON document cannot parse, and blaming the
    // function for our own cap would be the wrong diagnosis.
    assert.equal(typeof r.data?.payload, "string");
    // `?.length` rather than a bare cast: if `data` were ever absent the cast
    // form throws a TypeError from inside the assertion, which reads as a test
    // harness crash instead of the clean "expected 262144, got undefined".
    assert.equal((r.data?.payload as string | undefined)?.length, 256 * 1024);
  });

  it("clips an oversized MULTI-BYTE response by byte, not by character", async () => {
    // The cap is a CONTEXT budget, so it has to be enforced in bytes. On the
    // all-ASCII body above a byte cut and a character cut are indistinguishable
    // -- this body is 100k three-byte characters, where they differ by ~3x.
    //
    // A "cleanup" to raw.toString("utf8").slice(0, MAX) would cut by UTF-16
    // unit and let ~300 KB through, blowing the budget the cap exists to
    // enforce while still reporting payloadTruncated: true.
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_multibyte_large_response";
    const r = (await tool.handler({ functionName: "my-fn" })) as InvokeResult;
    assert.equal(r.ok, true);
    assert.equal(r.data?.payloadTruncated, true);
    assert.equal(typeof r.data?.payload, "string");
    const payload = r.data?.payload as string;

    // The two numbers together are the proof. Bytes: at most the cap plus the
    // 2 extra bytes a single U+FFFD costs over the one dangling byte it
    // replaces -- the documented tail a byte cut leaves on a split sequence.
    assert.ok(
      Buffer.byteLength(payload, "utf8") <= 256 * 1024 + 2,
      `byte length ${Buffer.byteLength(payload, "utf8")} exceeds the 256 KB cap (+U+FFFD tail)`,
    );
    // Characters: roughly a third of the cap, because each one cost 3 bytes. A
    // character cut would have kept every one of the body's 100011 chars.
    assert.ok(payload.length < 90_000, `payload is ${payload.length} chars -- looks cut by character, not by byte`);
    // ...and it really was clipped, not just short.
    assert.ok(payload.length > 80_000, `payload is only ${payload.length} chars`);
  });

  it("accepts a qualifier and functionName sitting exactly on their length maxima", async () => {
    // The accepting half of the two length guards above. Without it a `>=`
    // typo in either bound would reject a legal value and no test would notice.
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_success";
    const maxQualifier = (await tool.handler({
      functionName: "my-fn",
      qualifier: "a".repeat(128),
    })) as InvokeResult;
    assert.equal(maxQualifier.ok, true, `rejected a 128-char qualifier: ${maxQualifier.error}`);
    const maxName = (await tool.handler({ functionName: "a".repeat(256) })) as InvokeResult;
    assert.equal(maxName.ok, true, `rejected a 256-char functionName: ${maxName.error}`);
  });
});

describe("aws_lambda_invoke — argv construction (via fake-aws echo)", () => {
  let argvOut: string;

  beforeEach(() => {
    process.env.AWS_MCP_TEST_AWS_COMMAND = process.execPath;
    process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = JSON.stringify([FAKE_AWS]);
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_echo_argv";
    // NOT the "aws-mcp-lambda-" prefix: lambdaTmpDirs() scans this same private
    // root by that prefix, so a capture file under it would read as a leaked
    // handler directory the moment a leak assertion ran in this describe.
    argvOut = join(tmpdir(), `aws-mcp-argvecho-${process.pid}-${counter++}.json`);
    process.env.AWS_MCP_FAKE_ARGV_OUT = argvOut;
    _resetSession();
  });

  afterEach(() => {
    delete process.env.AWS_MCP_TEST_AWS_COMMAND;
    delete process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS;
    delete process.env.AWS_MCP_FAKE_SCENARIO;
    delete process.env.AWS_MCP_FAKE_ARGV_OUT;
    rmSync(argvOut, { force: true });
    _resetSession();
  });

  function readEcho(): {
    argv: string[];
    payloadFile: string | null;
    env: { AWS_MAX_ATTEMPTS: string | null };
    dirMode: number | null;
    outfileMode: number | null;
    payloadFileMode: number | null;
  } {
    return JSON.parse(readFileSync(argvOut, "utf8"));
  }

  it("sends function name, qualifier, Tail logs and RequestResponse, with the outfile before --output", async () => {
    const r = (await tool.handler({
      functionName: "my-fn",
      qualifier: "PROD",
      payload: { hello: "world" },
    })) as InvokeResult;
    assert.equal(r.ok, true);
    const { argv } = readEcho();

    assert.deepEqual(argv.slice(0, 2), ["lambda", "invoke"]);
    assert.equal(argv[argv.indexOf("--function-name") + 1], "my-fn");
    assert.equal(argv[argv.indexOf("--qualifier") + 1], "PROD");
    assert.equal(argv[argv.indexOf("--log-type") + 1], "Tail");
    assert.equal(argv[argv.indexOf("--invocation-type") + 1], "RequestResponse");

    // The outfile is a bare POSITIONAL, and it has to sit directly before the
    // --output that runAwsCall appends. This is the whole reason aws_call cannot
    // express this operation, so it gets a direct assertion.
    const outputIdx = argv.indexOf("--output");
    assert.ok(outputIdx > 0);
    const outfile = argv[outputIdx - 1];
    assert.doesNotMatch(outfile, /^--/, "outfile must be a positional, not a flag");
    assert.match(outfile, /aws-mcp-lambda-/);
  });

  it("passes the payload by file reference, and the file holds the encoded event", async () => {
    await tool.handler({ functionName: "my-fn", payload: { hello: "world" } });
    const { argv, payloadFile } = readEcho();
    const ref = argv[argv.indexOf("--payload") + 1];
    // fileb:// (raw bytes), never an inline value: an inline --payload would be
    // echoed to the model in `command` unredacted, would break past the Windows
    // 32 KB command-line cap, and would require --cli-binary-format to carry
    // raw JSON at all.
    assert.match(ref, /^fileb:\/\//);
    assert.equal(payloadFile, JSON.stringify({ hello: "world" }));
  });

  it("accepts $LATEST.PUBLISHED and puts it on argv verbatim", async () => {
    // Wired at the fake because this qualifier now PASSES validation: an unwired
    // call would spawn the real `aws`. It is what an unqualified invoke resolves
    // to on Lambda Managed Instances, and the pattern used to refuse it over the
    // dot alone.
    const r = (await tool.handler({ functionName: "my-fn", qualifier: "$LATEST.PUBLISHED" })) as InvokeResult;
    assert.equal(r.ok, true, `rejected $LATEST.PUBLISHED: ${r.error}`);
    const { argv } = readEcho();
    assert.equal(argv[argv.indexOf("--qualifier") + 1], "$LATEST.PUBLISHED");
  });

  it("omits --payload entirely when no payload was given", async () => {
    await tool.handler({ functionName: "my-fn" });
    const { argv, payloadFile } = readEcho();
    // Not an empty object: a function taking no input should receive no payload
    // rather than `{}`, which is a different event.
    assert.equal(argv.includes("--payload"), false);
    assert.equal(payloadFile, null);
  });

  it("omits --qualifier entirely when no qualifier was given", async () => {
    await tool.handler({ functionName: "my-fn" });
    const { argv } = readEcho();
    // Pushing the flag unconditionally would send the literal string
    // "undefined", which Lambda resolves as an ALIAS NAME -- so the call either
    // fails confusingly or, if such an alias exists, runs a DIFFERENT VERSION
    // of the function than the caller asked for. Same negative assertion
    // --payload already carries above.
    assert.equal(argv.includes("--qualifier"), false);
  });

  it("mints the scratch dir 0700 and both temp files 0600 (skipped on Windows)", async () => {
    // Observed from INSIDE the fake, because the handler's finally block
    // removes the whole directory before it returns -- there is no moment in
    // which the parent could stat these. The dir's 0700 is the load-bearing
    // bit; the two 0600s are the defense-in-depth layer under it that keeps
    // the files private if the directory mode ever regresses.
    //
    // Both files can carry customer data: the outfile holds the Lambda RESPONSE
    // BODY and the payload file holds the inbound EVENT. Dropping the 0o600
    // argument, or relaxing "wx" to "w" (which looks like a harmless
    // simplification, since the file is new either way), lands the response at
    // umask-default 0644 -- world-readable on any shared host or CI runner for
    // the life of the invocation.
    if (platform() === "win32") return;
    const r = (await tool.handler({ functionName: "my-fn", payload: { k: 1 } })) as InvokeResult;
    assert.equal(r.ok, true);
    const { dirMode, outfileMode, payloadFileMode } = readEcho();
    assert.equal(dirMode, 0o700, `expected dir 0700, got ${dirMode?.toString(8)}`);
    assert.equal(outfileMode, 0o600, `expected outfile 0600, got ${outfileMode?.toString(8)}`);
    assert.equal(payloadFileMode, 0o600, `expected payload file 0600, got ${payloadFileMode?.toString(8)}`);
  });

  it("gives the CLI a --cli-read-timeout derived from timeoutMs, ahead of the outfile", async () => {
    // Without this flag the CLI's own 60s socket read timeout bounded the wait,
    // and its retry logic then RE-SENT the Invoke -- three runs of the function
    // for one tool call. The value is the caller's wait plus 10s of slack.
    const r = (await tool.handler({ functionName: "my-fn" })) as InvokeResult;
    assert.equal(r.ok, true);
    const { argv } = readEcho();
    const flagIdx = argv.indexOf("--cli-read-timeout");
    assert.ok(flagIdx > 0, "--cli-read-timeout is on argv");
    assert.equal(argv[flagIdx + 1], "70", "default 60s wait + 10s slack");
    // The outfile positional has to stay last in extraFlags, directly before the
    // --output runAwsCall appends, so the new flag goes in front of it.
    assert.ok(flagIdx < argv.indexOf("--output") - 1, "the flag sits before the outfile positional");
  });

  it("scales the read timeout with timeoutMs", async () => {
    await tool.handler({ functionName: "my-fn", timeoutMs: 120_000 });
    const { argv } = readEcho();
    assert.equal(argv[argv.indexOf("--cli-read-timeout") + 1], "130");
  });

  it("runs the CLI with AWS_MAX_ATTEMPTS=1 even when the parent environment says otherwise", async () => {
    // The env var beats a `max_attempts` in the caller's profile, and this proves
    // the handler's own copy beats whatever the server process inherited -- an
    // operator shell exporting 10 must not turn one invoke into ten runs.
    const prior = process.env.AWS_MAX_ATTEMPTS;
    process.env.AWS_MAX_ATTEMPTS = "10";
    try {
      const r = (await tool.handler({ functionName: "my-fn" })) as InvokeResult;
      assert.equal(r.ok, true);
    } finally {
      if (prior === undefined) delete process.env.AWS_MAX_ATTEMPTS;
      else process.env.AWS_MAX_ATTEMPTS = prior;
    }
    assert.equal(readEcho().env.AWS_MAX_ATTEMPTS, "1");
  });

  it("keeps the payload out of the command string returned to the model", async () => {
    const r = (await tool.handler({
      functionName: "my-fn",
      payload: { password: "hunter2-should-not-leak" },
    })) as InvokeResult;
    // The file-reference design means there is nothing to redact -- the secret
    // never enters argv in the first place.
    assert.doesNotMatch(r.data?.command ?? "", /hunter2/);
  });
});

describe("aws_lambda_invoke — temp files are cleaned up on every path", () => {
  beforeEach(() => {
    process.env.AWS_MCP_TEST_AWS_COMMAND = process.execPath;
    process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = JSON.stringify([FAKE_AWS]);
    _resetSession();
  });

  afterEach(() => {
    delete process.env.AWS_MCP_TEST_AWS_COMMAND;
    delete process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS;
    delete process.env.AWS_MCP_FAKE_SCENARIO;
    delete process.env.AWS_MCP_TEST_LAMBDA_SPAWN_TIMEOUT_MS;
    _resetSession();
  });

  it("leaves nothing behind on the success path", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_success";
    const before = lambdaTmpDirs();
    const r = (await tool.handler({ functionName: "my-fn", payload: { k: 1 } })) as InvokeResult;
    assert.equal(r.ok, true);
    assert.deepEqual(lambdaTmpDirs(), before);
  });

  it("leaves nothing behind on a nonzero-exit failure", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_not_found";
    const before = lambdaTmpDirs();
    const r = (await tool.handler({ functionName: "missing-fn" })) as InvokeResult;
    assert.equal(r.ok, false);
    assert.deepEqual(lambdaTmpDirs(), before);
  });

  it("leaves nothing behind on the TIMEOUT path", async () => {
    // The scenario never exits and never writes the outfile, so runAwsCall's
    // timeout branch is what settles the call. runAwsCall RESOLVES its envelope
    // rather than rejecting, so the handler's finally block still runs -- that
    // is the property under test.
    //
    // timeoutMs no longer bounds the spawn: it bounds the FUNCTION, and the kill
    // sits 15s behind it, so a hang here would take 16s. The test-only override
    // is what keeps this case fast (and is the same knob the real-CLI suite uses
    // in the opposite direction, to guarantee the CLI reports first).
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_hang";
    process.env.AWS_MCP_TEST_LAMBDA_SPAWN_TIMEOUT_MS = "300";
    const before = lambdaTmpDirs();
    const r = (await tool.handler({ functionName: "my-fn", timeoutMs: 300 })) as InvokeResult;
    assert.equal(r.ok, false);
    assert.equal(r.errorKind, "timeout");
    // A kill leaves nothing to read the URL out of, so the message must claim
    // neither "sent" nor "not sent" -- while still saying the one thing that is
    // certain, which is what makes a retry decision possible at all.
    assert.match(r.error ?? "", /may or may not have been sent/);
    assert.match(r.error ?? "", /not sent more than once/);
    assert.deepEqual(lambdaTmpDirs(), before);
  });

  it("leaves nothing behind on the SPAWN-ERROR path", async () => {
    // No such binary -> ENOENT on the async 'error' event -> spawn_failure. The
    // temp dir was already minted by then, so this is the path where a cleanup
    // that lived only on the happy branch would leak.
    process.env.AWS_MCP_TEST_AWS_COMMAND = join(__dirname, "no-such-aws-binary-xyz");
    process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = JSON.stringify([]);
    const before = lambdaTmpDirs();
    const r = (await tool.handler({ functionName: "my-fn", payload: { k: 1 } })) as InvokeResult;
    assert.equal(r.ok, false);
    assert.equal(r.errorKind, "spawn_failure");
    assert.deepEqual(lambdaTmpDirs(), before);
  });

  it("leaves nothing behind when runAwsCall rejects BEFORE any spawn", async () => {
    // Structurally distinct from the four paths above, which all involve a
    // spawn attempt. Here the scratch dir and BOTH temp files (the payload
    // argument is what forces the second one) already exist when runAwsCall
    // rejects the argv-unsafe value and returns without spawning anything --
    // so a cleanup that ever moved out of the finally and into the post-spawn
    // code would leak a directory per call while all four tests above still
    // passed.
    //
    // Reachable without malformed tool input, too: profile and region are
    // resolved from session state and the AWS_PROFILE / AWS_REGION env vars, so
    // a malformed operator shell sends every invoke down this branch.
    for (const [override, pattern] of [
      [{ region: "--evil" }, /Invalid region/],
      [{ profile: "--evil" }, /Invalid profile name/],
    ] as const) {
      const before = lambdaTmpDirs();
      const r = (await tool.handler({
        functionName: "my-fn",
        payload: { k: 1 },
        ...override,
      })) as InvokeResult;
      assert.equal(r.ok, false);
      assert.equal(r.errorKind, "bad_input");
      assert.equal(r.data, undefined);
      assert.match(r.error ?? "", pattern);
      // No suggestion for this kind: the key is ABSENT, not present-and-undefined.
      assert.equal("suggestion" in r, false);
      assert.deepEqual(lambdaTmpDirs(), before);
    }
  });

  it("forwards client cancellation: a hung invoke is killed and cleaned up", async () => {
    // Forwarding is deliberate (see the comment at the runAwsCall site): a kill
    // cannot re-run or undo an at-most-once invoke, it only drops a response
    // the cancelling client no longer wants. Without forwarding this would wait
    // out the 15-minute-plus spawn backstop.
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_hang";
    const before = lambdaTmpDirs();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const started = Date.now();
    const r = (await tool.handler(
      { functionName: "my-fn", payload: { k: 1 } },
      { reportProgress: () => {}, signal: controller.signal },
    )) as InvokeResult;
    assert.ok(Date.now() - started < 10_000, "must stop on abort, not wait out the spawn timeout");
    assert.equal(r.ok, false);
    assert.equal(r.errorKind, "cancelled");
    assert.match(r.error ?? "", /reached AWS/);
    assert.deepEqual(lambdaTmpDirs(), before);
  });
});

describe("aws_lambda_invoke — temp files that cannot be made private are refused", () => {
  // On WSL with TMPDIR under /mnt/c (and CIFS / FAT mounts) chmod succeeds and
  // changes nothing, so both files would be 0777. The check is a no-op on
  // Windows by design, so the mode-ignoring filesystem is simulated through the
  // probe seam -- this drives the refusing branch on every host.
  let argvOut: string;
  beforeEach(() => {
    process.env.AWS_MCP_TEST_AWS_COMMAND = process.execPath;
    process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = JSON.stringify([FAKE_AWS]);
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_echo_argv";
    argvOut = join(tmpdir(), `aws-mcp-argvecho-${process.pid}-${counter++}.json`);
    process.env.AWS_MCP_FAKE_ARGV_OUT = argvOut;
    _resetSession();
  });
  afterEach(() => {
    lambdaPrivateModeTestHook.opts = undefined;
    delete process.env.AWS_MCP_TEST_AWS_COMMAND;
    delete process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS;
    delete process.env.AWS_MCP_FAKE_SCENARIO;
    delete process.env.AWS_MCP_FAKE_ARGV_OUT;
    rmSync(argvOut, { force: true });
    _resetSession();
  });

  for (const withPayload of [true, false]) {
    it(`fails as spawn_failure before spawning, and cleans up (${withPayload ? "with" : "without"} a payload)`, async () => {
      const probed: number[] = [];
      lambdaPrivateModeTestHook.opts = {
        platform: "linux",
        probe: (fd) => {
          probed.push(fd);
          return 0o777;
        },
      };
      const before = lambdaTmpDirs();
      const r = (await tool.handler({
        functionName: "my-fn",
        ...(withPayload ? { payload: { secret: "s3cr3t" } } : {}),
      })) as InvokeResult;
      assert.equal(r.ok, false);
      assert.equal(r.errorKind, "spawn_failure");
      assert.match(r.error ?? "", /does not honour file modes/);
      assert.match(r.error ?? "", /0777/);
      assert.ok(probed.length >= 1, "the mode was actually checked");
      // The fake writes argvOut the moment it runs, so its absence proves the
      // CLI was never spawned -- nothing was invoked through a world-open file.
      assert.throws(() => readFileSync(argvOut), /ENOENT/);
      assert.deepEqual(lambdaTmpDirs(), before);
    });
  }

  it("still invokes when the probe reports 0600", async () => {
    // The accepting half, so a check that refused EVERY file would fail here.
    const probed: number[] = [];
    lambdaPrivateModeTestHook.opts = {
      platform: "linux",
      probe: (fd) => {
        probed.push(fd);
        return 0o600;
      },
    };
    const r = (await tool.handler({ functionName: "my-fn", payload: { k: 1 } })) as InvokeResult;
    assert.equal(r.ok, true, `refused a private file: ${r.error}`);
    assert.equal(probed.length, 2, "both the outfile and the payload file are checked");
    assert.equal(JSON.parse(readFileSync(argvOut, "utf8")).payloadFile, JSON.stringify({ k: 1 }));
  });
});

describe("aws_lambda_invoke — a failed invoke says whether it went out", () => {
  // Every scenario here prints stderr captured from aws-cli 2.34.3 under
  // AWS_MAX_ATTEMPTS=1, and each fake refuses (exit 2) to run without that
  // variable set -- so these cases also prove the handler sets it. They are the
  // regression tests for the two claims a model acts on: whether the function may
  // have run, and whether retrying is safe.

  beforeEach(() => {
    process.env.AWS_MCP_TEST_AWS_COMMAND = process.execPath;
    process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = JSON.stringify([FAKE_AWS]);
    _resetSession();
  });

  afterEach(() => {
    delete process.env.AWS_MCP_TEST_AWS_COMMAND;
    delete process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS;
    delete process.env.AWS_MCP_FAKE_SCENARIO;
    _resetSession();
  });

  it("remaps a read timeout on the INVOKE url to timeout, and says the function may still be running", async () => {
    // The CLI exits 255 on its own read timeout, so before this the caller got
    // `nonzero_exit` and a bare "Read timeout on endpoint URL" -- the same shape
    // whether the function ran or not.
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_read_timeout";
    const before = lambdaTmpDirs();
    const r = (await tool.handler({ functionName: "my-fn" })) as InvokeResult;
    assert.equal(r.ok, false);
    assert.equal(r.errorKind, "timeout", "no answer in time is a timeout whichever clock reported it");
    assert.match(r.error ?? "", /sent once and not retried/);
    assert.match(r.error ?? "", /may still be running/);
    // The README invariant for `suggestion`: also at the end of `error`, because
    // toMcpResult does not render the field separately.
    assert.ok(r.suggestion);
    assert.ok(r.error?.endsWith(`Suggestion: ${r.suggestion}`), "the suggestion is repeated at the end of error");
    assert.match(r.suggestion ?? "", /aws_logs_tail/);
    // The CLI's own text is kept for diagnosis rather than replaced by ours.
    assert.match(r.rawBody ?? "", /Read timeout on endpoint URL/);
    assert.deepEqual(lambdaTmpDirs(), before, "the scratch dir is still cleaned up on this path");
  });

  it("reports a read timeout on a CREDENTIAL endpoint as not invoked, naming the endpoint", async () => {
    // The main finding of this fix's review: --cli-read-timeout also bounds the
    // CLI's credential calls, so a hung STS endpoint for a role_arn profile
    // produces the identical sentence with ZERO Invoke requests. Calling that
    // "the function may still be running" would stop a model retrying a call that
    // never ran.
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_sts_read_timeout";
    const r = (await tool.handler({ functionName: "my-fn" })) as InvokeResult;
    assert.equal(r.ok, false);
    assert.equal(r.errorKind, "timeout");
    assert.match(r.error ?? "", /was not invoked/);
    assert.match(r.error ?? "", /sts\.us-east-1/, "the unanswered endpoint is named");
    assert.doesNotMatch(r.error ?? "", /may still be running/);
    assert.match(r.suggestion ?? "", /Retrying is safe/);
  });

  it("surfaces a throttle on the first failure, with the backoff remedy intact", async () => {
    // Deliberate behavior change: the CLI used to re-send a 429 silently, which
    // was safe for a throttle but is the same switch that re-sent invokes that
    // HAD reached the function. The remedy has to survive the
    // "(reached max retries: 0)" infix AWS_MAX_ATTEMPTS=1 adds.
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_throttled";
    const r = (await tool.handler({ functionName: "my-fn" })) as InvokeResult;
    assert.equal(r.ok, false);
    assert.equal(r.errorKind, "nonzero_exit");
    assert.match(r.error ?? "", /TooManyRequestsException/);
    assert.match(r.suggestion ?? "", /Reduce request rate/);
  });

  it("surfaces a dropped connection with the check-before-retrying remedy", async () => {
    // Sent three times on the CLI's defaults, and every re-send of an invoke
    // that reached Lambda is another run. The remedy comes from errors.ts, which
    // had no pattern for any transport failure before.
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_connection_closed";
    const r = (await tool.handler({ functionName: "my-fn" })) as InvokeResult;
    assert.equal(r.ok, false);
    assert.equal(r.errorKind, "nonzero_exit");
    assert.match(r.error ?? "", /Connection was closed/);
    assert.match(r.suggestion ?? "", /may or may not have taken effect/);
  });
});

describe("aws_lambda_invoke — concurrent invokes stay isolated", () => {
  beforeEach(() => {
    process.env.AWS_MCP_TEST_AWS_COMMAND = process.execPath;
    process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = JSON.stringify([FAKE_AWS]);
    process.env.AWS_MCP_FAKE_SCENARIO = "lambda_invoke_echo_payload";
    _resetSession();
  });

  afterEach(() => {
    delete process.env.AWS_MCP_TEST_AWS_COMMAND;
    delete process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS;
    delete process.env.AWS_MCP_FAKE_SCENARIO;
    _resetSession();
  });

  it("gives each in-flight call its OWN response body, and neither cleanup takes the other's dir", async () => {
    // The MCP SDK dispatches tool calls concurrently -- index.ts awaits the
    // handler with no serialization -- so two in-flight invokes are ordinary,
    // not a corner case. mkdtempSync is atomic and today's code is correct;
    // this is what holds it there. A refactor to a fixed
    // `tmpdir()/aws-mcp-lambda/response.json`, or to the `Date.now()`-suffixed
    // name the source comment explicitly warns against, would make caller A
    // read caller B's response body -- customer data crossing between two
    // unrelated invocations, silently, with ok:true on both.
    const before = lambdaTmpDirs();
    const [a, b] = (await Promise.all([
      tool.handler({ functionName: "fn-a", payload: { id: "A" } }),
      tool.handler({ functionName: "fn-b", payload: { id: "B" } }),
    ])) as [InvokeResult, InvokeResult];

    assert.equal(a.ok, true, `call A failed: ${a.error}`);
    assert.equal(b.ok, true, `call B failed: ${b.error}`);
    // The fake echoes the fileb:// payload it was handed straight into its own
    // outfile, so each result's payload is a fingerprint of which scratch dir
    // the handler read back.
    assert.deepEqual(a.data?.payload, { id: "A" });
    assert.deepEqual(b.data?.payload, { id: "B" });
    // Both cleanups ran and neither removed the other's directory -- a shared
    // path would show up here as a leftover or as an rmSync that lost a race.
    assert.deepEqual(lambdaTmpDirs(), before);
  });
});
