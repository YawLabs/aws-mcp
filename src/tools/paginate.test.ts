import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runAwsCall } from "../aws-cli.js";
import { _resetSession } from "../session.js";
import {
  clampMaxItems,
  extractNextToken,
  MAX_PAGINATE_QUERY_LENGTH,
  PAGINATION_QUERY_OVERHEAD,
  paginateTools,
  wrapQueryForPagination,
} from "./paginate.js";
import { validateCursorToken } from "./resource.js";

const tool = paginateTools.find((t) => t.name === "aws_paginate");
if (!tool) throw new Error("paginateTools missing aws_paginate");

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_AWS = join(__dirname, "..", "testing", "fake-aws.js");

afterEach(() => {
  _resetSession();
});

describe("extractNextToken", () => {
  it("returns the token when NextToken is a non-empty string", () => {
    assert.equal(extractNextToken({ Buckets: [], NextToken: "abc==" }), "abc==");
  });

  it("returns null when NextToken is missing", () => {
    assert.equal(extractNextToken({ Buckets: [] }), null);
  });

  it("returns null when NextToken is empty string", () => {
    assert.equal(extractNextToken({ NextToken: "" }), null);
  });

  it("returns null when NextToken is not a string (defensive)", () => {
    assert.equal(extractNextToken({ NextToken: 42 }), null);
    assert.equal(extractNextToken({ NextToken: null }), null);
  });

  it("returns null for non-object inputs", () => {
    assert.equal(extractNextToken(null), null);
    assert.equal(extractNextToken(undefined), null);
    assert.equal(extractNextToken("string"), null);
    assert.equal(extractNextToken(42), null);
  });
});

describe("aws_paginate schema", () => {
  it("accepts a minimal call with just service + operation", () => {
    const r = tool.inputSchema.safeParse({ service: "s3api", operation: "list-buckets" });
    assert.equal(r.success, true);
  });

  it("accepts maxItems and startingToken", () => {
    const r = tool.inputSchema.safeParse({
      service: "s3api",
      operation: "list-objects-v2",
      maxItems: 50,
      startingToken: "xyz",
    });
    assert.equal(r.success, true);
  });

  it("rejects zero or negative maxItems", () => {
    assert.equal(
      tool.inputSchema.safeParse({ service: "s3api", operation: "list-buckets", maxItems: 0 }).success,
      false,
    );
    assert.equal(
      tool.inputSchema.safeParse({ service: "s3api", operation: "list-buckets", maxItems: -1 }).success,
      false,
    );
  });

  it("caps maxItems at 10000", () => {
    assert.equal(
      tool.inputSchema.safeParse({ service: "s3api", operation: "list-buckets", maxItems: 10_000 }).success,
      true,
    );
    assert.equal(
      tool.inputSchema.safeParse({ service: "s3api", operation: "list-buckets", maxItems: 10_001 }).success,
      false,
    );
  });
});

describe("aws_paginate handler — startingToken validation (no spawn)", () => {
  // Hazard rule: every handler call in here is meant to be refused before a
  // spawn, and that refusal is the only thing between the test's value and the
  // developer's real `aws` -- runAwsCall falls back to the bare name on PATH,
  // under their own profile. Pin a command that cannot exist for the whole
  // describe, so a guard regression -- or the next raise of CURSOR_MAX_LEN --
  // surfaces as a spawn_failure instead of sending that value to real AWS.
  beforeEach(() => {
    process.env.AWS_MCP_TEST_AWS_COMMAND = "__no_such_binary__";
  });

  afterEach(() => {
    delete process.env.AWS_MCP_TEST_AWS_COMMAND;
  });

  it("rejects a leading-hyphen startingToken (argv-injection defense)", async () => {
    const r = (await tool.handler({
      service: "s3api",
      operation: "list-buckets",
      startingToken: "--profile",
    })) as { ok: boolean; error?: string };
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /Invalid startingToken/);
  });

  it("reports an over-long query by the caller's own length, not the wrapped one", async () => {
    const q = `a${"b".repeat(MAX_PAGINATE_QUERY_LENGTH)}`; // one over the cap
    const r = await tool.handler({ service: "s3api", operation: "list-buckets", query: q });
    assert.equal(r.ok, false);
    assert.equal(r.errorKind, "bad_input");
    assert.match(r.error ?? "", new RegExp(`\\(${q.length} chars; max ${MAX_PAGINATE_QUERY_LENGTH} `));
    assert.doesNotMatch(r.error ?? "", new RegExp(`${q.length + PAGINATION_QUERY_OVERHEAD} chars`));
  });

  it("the wrapper overhead and cap add up to runAwsCall's 2048-char --query limit", () => {
    assert.equal(wrapQueryForPagination("x".repeat(MAX_PAGINATE_QUERY_LENGTH)).length, 2048);
  });

  it("accepts a long (>128 char) startingToken -- real cursors are base64 blobs", () => {
    // The bound is the 8192-char cursor bound, NOT the 128-char
    // RequestToken/ClientToken one. AWS documents ListResources NextToken at up
    // to 4096, and the CLI hands --starting-token the base64-JSON wrapping of
    // it (5,484 chars for 4096); the old 128 cap rejected page 2 of a normal
    // list, and 2048 rejected a documented maximum. Asserted against the
    // validator rather than the handler so the test doesn't have to spawn a CLI
    // just to get past the guard.
    assert.equal(validateCursorToken("a".repeat(600), "startingToken"), null);
    assert.equal(validateCursorToken("a".repeat(5484), "startingToken"), null);
    assert.equal(validateCursorToken("a".repeat(8192), "startingToken"), null);
  });

  it("rejects a file:// startingToken before anything spawns", async () => {
    // A path that does not exist either, so even a regression that got past the
    // pin could not hand a real file to real AWS as the resume cursor.
    const r = (await tool.handler({
      service: "s3api",
      operation: "list-buckets",
      startingToken: "file://fileuri-definitely-missing",
    })) as { ok: boolean; error?: string; errorKind?: string };
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /^Invalid startingToken: must not start with 'file:\/\//);
    // The tool's own input validation, so errorKind stays absent -- same
    // contract as the leading-hyphen reject above it.
    assert.equal(r.errorKind, undefined);
  });

  it("rejects an over-length (>8192 char) startingToken", async () => {
    // 8193, not 2049: once the cap moved to 8192 a 2049-char token CLEARS
    // validation, so the old value stopped testing the boundary.
    const r = (await tool.handler({
      service: "s3api",
      operation: "list-buckets",
      startingToken: "a".repeat(8193),
    })) as { ok: boolean; error?: string };
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /Invalid startingToken/);
  });

  it("leaves errorKind UNSET when the handler's own startingToken guard rejects before any CLI call", async () => {
    // The NEGATIVE half of the contract, and the reason ToolResult.errorKind is
    // optional rather than defaulted: this guard returns before runAwsCall, so
    // nothing classified the failure. An ABSENT errorKind means "unclassified"
    // -- stamping "bad_input" here would make it indistinguishable from
    // runAwsCall's own bad_input, which aws_call DOES surface. Lives in this
    // pinned describe for the hazard rule above.
    const r = (await tool.handler({
      service: "s3api",
      operation: "list-buckets",
      startingToken: "-evil",
    })) as { ok: boolean; error?: string; errorKind?: string; suggestion?: string };
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /Invalid startingToken/);
    assert.equal(r.errorKind, undefined);
    assert.equal(r.suggestion, undefined);
  });
});

describe("clampMaxItems (direct callers that bypass the schema)", () => {
  it("defaults when absent, NaN, infinite or not a number", () => {
    assert.equal(clampMaxItems(undefined), 100);
    assert.equal(clampMaxItems(Number.NaN), 100);
    assert.equal(clampMaxItems(Number.POSITIVE_INFINITY), 100);
    assert.equal(clampMaxItems("50"), 100);
  });

  it("truncates fractions and clamps to 1-10000", () => {
    assert.equal(clampMaxItems(2.5), 2);
    assert.equal(clampMaxItems(0.5), 1);
    assert.equal(clampMaxItems(-3), 1);
    assert.equal(clampMaxItems(10_001), 10_000);
    assert.equal(clampMaxItems(50), 50);
  });
});

describe("aws_paginate handler — argv it hands the CLI (call_echo_args)", () => {
  // Every other handler test drives a scenario that prints fixed bytes whatever
  // argv it got, so a handler that dropped --max-items, --starting-token or the
  // query wrap would pass them all. These read back what was actually spawned.
  beforeEach(() => {
    process.env.AWS_MCP_TEST_AWS_COMMAND = process.execPath;
    process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = JSON.stringify([FAKE_AWS]);
    process.env.AWS_MCP_FAKE_SCENARIO = "call_echo_args";
    _resetSession();
  });
  afterEach(() => {
    delete process.env.AWS_MCP_TEST_AWS_COMMAND;
    delete process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS;
    delete process.env.AWS_MCP_FAKE_SCENARIO;
  });

  type Echo = { ok: boolean; error?: string; data?: { result?: { argv?: string[] } | null; commandArgv?: string[] } };
  const valueAfter = (argv: readonly string[], flag: string): string | undefined => {
    const idx = argv.indexOf(flag);
    return idx === -1 ? undefined : argv[idx + 1];
  };

  it("sends --max-items 100 by default and no --starting-token on the first page", async () => {
    const r = (await tool.handler({ service: "s3api", operation: "list-buckets" })) as Echo;
    assert.equal(r.ok, true, String(r.error));
    const argv = r.data?.result?.argv ?? [];
    assert.equal(valueAfter(argv, "--max-items"), "100");
    assert.ok(!argv.includes("--starting-token"));
  });

  it("forwards maxItems and startingToken verbatim", async () => {
    const r = (await tool.handler({
      service: "s3api",
      operation: "list-buckets",
      maxItems: 7,
      startingToken: "eyJuZXh0IjoiYWJjIn0=",
    })) as Echo;
    assert.equal(r.ok, true, String(r.error));
    const argv = r.data?.result?.argv ?? [];
    assert.equal(valueAfter(argv, "--max-items"), "7");
    assert.equal(valueAfter(argv, "--starting-token"), "eyJuZXh0IjoiYWJjIn0=");
  });

  it("treats an empty or whitespace-only startingToken as the first page", async () => {
    for (const startingToken of ["", "   "]) {
      const r = (await tool.handler({ service: "s3api", operation: "list-buckets", startingToken })) as Echo;
      assert.equal(r.ok, true, `startingToken ${JSON.stringify(startingToken)}: ${r.error}`);
      assert.ok(!(r.data?.result?.argv ?? []).includes("--starting-token"));
    }
  });

  it("clamps a NaN or fractional maxItems from a direct caller instead of passing it to argv", async () => {
    const nan = (await tool.handler({ service: "s3api", operation: "list-buckets", maxItems: Number.NaN })) as Echo;
    assert.equal(valueAfter(nan.data?.result?.argv ?? [], "--max-items"), "100");
    const frac = (await tool.handler({ service: "s3api", operation: "list-buckets", maxItems: 2.5 })) as Echo;
    assert.equal(valueAfter(frac.data?.result?.argv ?? [], "--max-items"), "2");
  });

  it("wraps the user query as {NextToken, items: <query>} on the way in", async () => {
    const r = (await tool.handler({ service: "s3api", operation: "list-buckets", query: " Buckets[].Name " })) as Echo;
    assert.equal(r.ok, true, String(r.error));
    // `items` of the echo is absent, so read the argv runAwsCall built.
    assert.equal(valueAfter(r.data?.commandArgv ?? [], "--query"), "{NextToken: NextToken, items: Buckets[].Name}");
  });
});

describe("aws_paginate handler — normal startingToken passes through (fake-aws)", () => {
  const beforeEachEnv = (): void => {
    process.env.AWS_MCP_TEST_AWS_COMMAND = process.execPath;
    process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = JSON.stringify([FAKE_AWS]);
    _resetSession();
  };
  const afterEachEnv = (): void => {
    delete process.env.AWS_MCP_TEST_AWS_COMMAND;
    delete process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS;
    delete process.env.AWS_MCP_FAKE_SCENARIO;
    _resetSession();
  };

  it("a valid startingToken clears validation and reaches the CLI", async () => {
    // A base64-ish resume cursor (the shape AWS hands back) must pass the
    // opaque-token guard and drive a normal paginated call.
    beforeEachEnv();
    try {
      process.env.AWS_MCP_FAKE_SCENARIO = "paginate_has_more";
      const r = (await tool.handler({
        service: "s3api",
        operation: "list-buckets",
        maxItems: 2,
        startingToken: "eyJuZXh0IjoiYWJjIn0=",
      })) as { ok: boolean; data?: { nextToken?: string | null; hasMore?: boolean } };
      assert.equal(r.ok, true);
      assert.equal(r.data?.nextToken, "eyJuZXh0IjoiYWJjIn0=");
      assert.equal(r.data?.hasMore, true);
    } finally {
      afterEachEnv();
    }
  });
});

describe("runAwsCall with extraFlags (pagination plumbing)", () => {
  it("places --max-items and --starting-token after the operation tokens", async () => {
    const r = await runAwsCall({
      service: "s3api",
      operation: "list-objects-v2",
      extraFlags: ["--max-items", "50", "--starting-token", "abc=="],
      command: process.execPath,
      prefixArgs: [FAKE_AWS],
      env: { ...process.env, AWS_MCP_FAKE_SCENARIO: "call_echo_args" },
    });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const { argv } = r.data as { argv: string[] };
    const opIdx = argv.indexOf("list-objects-v2");
    const maxIdx = argv.indexOf("--max-items");
    const tokenIdx = argv.indexOf("--starting-token");
    const outputIdx = argv.indexOf("--output");
    assert.ok(maxIdx > opIdx && maxIdx < outputIdx, "--max-items must sit between operation and --output");
    assert.equal(argv[maxIdx + 1], "50");
    assert.equal(argv[tokenIdx + 1], "abc==");
  });

  it("surfaces NextToken from stdout when a page is truncated", async () => {
    const r = await runAwsCall({
      service: "s3api",
      operation: "list-buckets",
      extraFlags: ["--max-items", "2"],
      command: process.execPath,
      prefixArgs: [FAKE_AWS],
      env: { ...process.env, AWS_MCP_FAKE_SCENARIO: "paginate_has_more" },
    });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(extractNextToken(r.data), "eyJuZXh0IjoiYWJjIn0=");
  });

  it("returns no NextToken on a final-page response", async () => {
    const r = await runAwsCall({
      service: "s3api",
      operation: "list-buckets",
      extraFlags: ["--max-items", "2", "--starting-token", "abc"],
      command: process.execPath,
      prefixArgs: [FAKE_AWS],
      env: { ...process.env, AWS_MCP_FAKE_SCENARIO: "paginate_last_page" },
    });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(extractNextToken(r.data), null);
  });
});

describe("wrapQueryForPagination", () => {
  it("wraps a simple projection so NextToken survives", () => {
    assert.equal(wrapQueryForPagination("Buckets[].Name"), "{NextToken: NextToken, items: Buckets[].Name}");
  });

  it("wraps a multiselect-hash projection", () => {
    assert.equal(
      wrapQueryForPagination("Reservations[].Instances[].{Id:InstanceId,State:State.Name}"),
      "{NextToken: NextToken, items: Reservations[].Instances[].{Id:InstanceId,State:State.Name}}",
    );
  });
});

describe("runAwsCall — parsing a wrapped-query page (fake-aws canned bytes)", () => {
  // runAwsCall only: what the CLI prints for the {NextToken, items} wrapper
  // parses into both fields. The handler's own wrap and unwrap are driven in
  // the end-to-end describe below and the call_echo_args describe above.
  it("parses NextToken and items out of a truncated wrapped page", async () => {
    const wrapped = wrapQueryForPagination("Buckets[].Name");
    const r = await runAwsCall({
      service: "s3api",
      operation: "list-buckets",
      query: wrapped,
      extraFlags: ["--max-items", "2"],
      command: process.execPath,
      prefixArgs: [FAKE_AWS],
      env: { ...process.env, AWS_MCP_FAKE_SCENARIO: "paginate_query_wrapped_has_more" },
    });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const data = r.data as { NextToken?: string; items?: string[] };
    assert.equal(data.NextToken, "eyJuZXh0IjoiYWJjIn0=");
    assert.deepEqual(data.items, ["bucket-1", "bucket-2"]);
  });

  it("returns null nextToken on a final-page response with a wrapped query", async () => {
    const r = await runAwsCall({
      service: "s3api",
      operation: "list-buckets",
      query: wrapQueryForPagination("Buckets[].Name"),
      extraFlags: ["--max-items", "2"],
      command: process.execPath,
      prefixArgs: [FAKE_AWS],
      env: { ...process.env, AWS_MCP_FAKE_SCENARIO: "paginate_query_wrapped_last_page" },
    });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const data = r.data as { NextToken?: string | null; items?: string[] };
    assert.equal(data.NextToken, null);
    assert.deepEqual(data.items, ["bucket-3"]);
  });
});

describe("aws_paginate handler — end-to-end via AWS_MCP_TEST_AWS_* env override", () => {
  // The handler doesn't accept command/prefixArgs (would expose argv injection
  // via MCP). The runAwsCall wrapper honors AWS_MCP_TEST_AWS_COMMAND and
  // AWS_MCP_TEST_AWS_PREFIX_ARGS as a test-only fallback so we can drive the
  // full handler -- including the wrap-on-the-way-in / unwrap-on-the-way-out
  // path -- without exposing those knobs through the MCP surface. If a
  // future regression swaps wrap and unwrap, this test catches it.
  const beforeEachEnv = (): void => {
    process.env.AWS_MCP_TEST_AWS_COMMAND = process.execPath;
    process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = JSON.stringify([FAKE_AWS]);
    _resetSession();
  };
  const afterEachEnv = (): void => {
    delete process.env.AWS_MCP_TEST_AWS_COMMAND;
    delete process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS;
    delete process.env.AWS_MCP_FAKE_SCENARIO;
    _resetSession();
  };

  it("forwards the MCP cancellation signal to runAwsCall", async () => {
    beforeEachEnv();
    try {
      // A scenario that would succeed: only a forwarded, already-aborted signal
      // can turn this into `cancelled` (runAwsCall checks it before spawning).
      process.env.AWS_MCP_FAKE_SCENARIO = "paginate_has_more";
      const ac = new AbortController();
      ac.abort();
      const r = await tool.handler(
        { service: "s3api", operation: "list-objects-v2", params: { Bucket: "b" } },
        { reportProgress: () => {}, signal: ac.signal },
      );
      assert.equal(r.ok, false);
      assert.equal(r.errorKind, "cancelled");
    } finally {
      afterEachEnv();
    }
  });

  it("handler wraps the user query, parses the wrapped response, and surfaces unwrapped items + nextToken", async () => {
    beforeEachEnv();
    try {
      process.env.AWS_MCP_FAKE_SCENARIO = "paginate_query_wrapped_has_more";
      const r = (await tool.handler({
        service: "s3api",
        operation: "list-buckets",
        query: "Buckets[].Name",
        maxItems: 2,
      })) as {
        ok: boolean;
        data?: { result?: unknown; nextToken?: string | null; hasMore?: boolean };
      };
      assert.equal(r.ok, true);
      assert.deepEqual(r.data?.result, ["bucket-1", "bucket-2"]);
      assert.equal(r.data?.nextToken, "eyJuZXh0IjoiYWJjIn0=");
      assert.equal(r.data?.hasMore, true);
    } finally {
      afterEachEnv();
    }
  });

  it("handler returns hasMore=false on the final page (NextToken=null inside the wrap)", async () => {
    beforeEachEnv();
    try {
      process.env.AWS_MCP_FAKE_SCENARIO = "paginate_query_wrapped_last_page";
      const r = (await tool.handler({
        service: "s3api",
        operation: "list-buckets",
        query: "Buckets[].Name",
        maxItems: 2,
      })) as {
        ok: boolean;
        data?: { result?: unknown; nextToken?: string | null; hasMore?: boolean };
      };
      assert.equal(r.ok, true);
      assert.deepEqual(r.data?.result, ["bucket-3"]);
      assert.equal(r.data?.nextToken, null);
      assert.equal(r.data?.hasMore, false);
    } finally {
      afterEachEnv();
    }
  });

  it("handler without query uses the raw response and reads top-level NextToken", async () => {
    beforeEachEnv();
    try {
      process.env.AWS_MCP_FAKE_SCENARIO = "paginate_has_more";
      const r = (await tool.handler({ service: "s3api", operation: "list-buckets", maxItems: 2 })) as {
        ok: boolean;
        data?: { result?: { Buckets?: Array<{ Name: string }> }; nextToken?: string | null; hasMore?: boolean };
      };
      assert.equal(r.ok, true);
      assert.deepEqual(r.data?.result?.Buckets, [{ Name: "bucket-1" }, { Name: "bucket-2" }]);
      assert.equal(r.data?.nextToken, "eyJuZXh0IjoiYWJjIn0=");
      assert.equal(r.data?.hasMore, true);
    } finally {
      afterEachEnv();
    }
  });

  it("handler surfaces ok:false + rawBody (from stderr) when the underlying CLI call fails", async () => {
    // Drive an access-denied failure through the FULL handler. The
    // call_access_denied scenario writes the AWS error to stderr and exits
    // 255, so runAwsCall returns ok:false with rawStderr populated. The
    // handler's failure branch must propagate ok:false and surface the
    // stderr blob under rawBody (the stderr half of tool.ts's rawBodyOf) --
    // the error path callers rely on to see what
    // AWS actually said.
    beforeEachEnv();
    try {
      process.env.AWS_MCP_FAKE_SCENARIO = "call_access_denied";
      const r = (await tool.handler({ service: "s3api", operation: "list-buckets", maxItems: 2 })) as {
        ok: boolean;
        error?: string;
        rawBody?: string;
        data?: unknown;
      };
      assert.equal(r.ok, false);
      assert.ok(r.error && r.error.length > 0, "failure must carry an error message");
      // rawBody comes from the CLI's stderr, which carries the AccessDenied text.
      assert.match(r.rawBody ?? "", /AccessDenied|Access Denied/);
      // No data envelope on the failure path.
      assert.equal(r.data, undefined);
    } finally {
      afterEachEnv();
    }
  });

  // --- errorKind / suggestion forwarding (paginate.ts's failure return) ---

  it("forwards nonzero_exit plus the parsed suggestion, which stays embedded in error too", async () => {
    beforeEachEnv();
    try {
      process.env.AWS_MCP_FAKE_SCENARIO = "call_access_denied";
      const r = (await tool.handler({ service: "s3api", operation: "list-buckets", maxItems: 2 })) as {
        ok: boolean;
        error?: string;
        errorKind?: string;
        suggestion?: string;
      };
      assert.equal(r.ok, false);
      assert.equal(r.errorKind, "nonzero_exit");
      assert.equal(r.suggestion, "Check IAM permissions for this operation.");
      // Carried structurally AND left in the message: toMcpResult deliberately
      // does not re-render `suggestion`, so dropping it from `error` would
      // remove the remedy from what the model actually reads.
      assert.ok(
        (r.error ?? "").endsWith("\n\nSuggestion: Check IAM permissions for this operation."),
        `error must still end with the suggestion sentence, got: ${r.error}`,
      );
    } finally {
      afterEachEnv();
    }
  });

  it("forwards the auth-class kind through the extra pagination argv, with no suggestion", async () => {
    // call_no_creds is argv-independent, so aws_paginate's added
    // --max-items / --starting-token reach the same fake branch aws_call does
    // -- this pins the FORWARDING, not the classifier. The auth branches build
    // their own profile-aware remedy into `error`, so parseAwsError never runs
    // and `suggestion` stays absent: the two fields are independent.
    beforeEachEnv();
    try {
      process.env.AWS_MCP_FAKE_SCENARIO = "call_no_creds";
      const r = (await tool.handler({
        service: "s3api",
        operation: "list-buckets",
        maxItems: 2,
        startingToken: "eyJuZXh0IjoiYWJjIn0=",
        profile: "my-profile",
      })) as { ok: boolean; error?: string; errorKind?: string; suggestion?: string };
      assert.equal(r.ok, false);
      assert.equal(r.errorKind, "no_creds");
      assert.equal(r.suggestion, undefined);
      assert.match(r.error ?? "", /No credentials found/);
      assert.match(r.error ?? "", /my-profile/);
    } finally {
      afterEachEnv();
    }
  });

  // --- parse-failure remedies (shared with aws_call) ---

  it("says the operation is not paginated when the CLI rejects --max-items", async () => {
    beforeEachEnv();
    try {
      process.env.AWS_MCP_FAKE_SCENARIO = "paginate_unknown_max_items";
      const r = (await tool.handler({ service: "sts", operation: "get-caller-identity" })) as {
        ok: boolean;
        error?: string;
        errorKind?: string;
        suggestion?: string;
      };
      assert.equal(r.ok, false);
      assert.equal(r.errorKind, "nonzero_exit");
      assert.match(r.suggestion ?? "", /`aws sts get-caller-identity` is not a paginated operation/);
      assert.match(r.suggestion ?? "", /aws_call/);
      assert.ok((r.error ?? "").endsWith(`\n\nSuggestion: ${r.suggestion}`), String(r.error));
    } finally {
      afterEachEnv();
    }
  });

  it("gives aws_call's unreachable-command remedy, naming aws_paginate", async () => {
    beforeEachEnv();
    try {
      process.env.AWS_MCP_FAKE_SCENARIO = "call_argparse_required_bucket_key";
      const r = (await tool.handler({
        service: "s3api",
        operation: "get-object",
        params: { Bucket: "b", Key: "k" },
      })) as { ok: boolean; errorKind?: string; suggestion?: string };
      assert.equal(r.ok, false);
      assert.equal(r.errorKind, "nonzero_exit");
      assert.match(r.suggestion ?? "", /cannot run through aws_paginate\. aws_paginate passes/);
    } finally {
      afterEachEnv();
    }
  });
});
