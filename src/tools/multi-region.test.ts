import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { _resetSession } from "../session.js";
import {
  capAggregateResults,
  MAX_REGIONS,
  multiRegionTools,
  type RegionResult,
  runWithConcurrency,
} from "./multi-region.js";
import type { ToolContext } from "./tool.js";

const tool = multiRegionTools.find((t) => t.name === "aws_multi_region");
if (!tool) throw new Error("multiRegionTools missing aws_multi_region");

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_AWS = join(__dirname, "..", "testing", "fake-aws.js");

// The handler calls runAwsCall directly; route those subprocess spawns at
// the fake aws shim via the documented test env-var hook (see aws-cli.ts).
// Without this the handler shells to the real aws binary, which the test
// environment doesn't have configured.
let prevCommand: string | undefined;
let prevPrefixArgs: string | undefined;
before(() => {
  prevCommand = process.env.AWS_MCP_TEST_AWS_COMMAND;
  prevPrefixArgs = process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS;
  process.env.AWS_MCP_TEST_AWS_COMMAND = process.execPath;
  process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = JSON.stringify([FAKE_AWS]);
});
after(() => {
  if (prevCommand === undefined) delete process.env.AWS_MCP_TEST_AWS_COMMAND;
  else process.env.AWS_MCP_TEST_AWS_COMMAND = prevCommand;
  if (prevPrefixArgs === undefined) delete process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS;
  else process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = prevPrefixArgs;
});

afterEach(() => {
  _resetSession();
});

/**
 * Every region in the `aws` partition, read out of the local aws-cli 2.34.3's
 * `awscli/botocore/data/partitions.json` with the `aws-global` pseudo-region
 * dropped. This is what `ec2 describe-regions` returns for an account with every
 * opt-in region enabled -- the input F67 fixed, which used to come back as
 * `Too many regions: 34 requested, max 32`.
 */
const COMMERCIAL_PARTITION = [
  "af-south-1",
  "ap-east-1",
  "ap-east-2",
  "ap-northeast-1",
  "ap-northeast-2",
  "ap-northeast-3",
  "ap-south-1",
  "ap-south-2",
  "ap-southeast-1",
  "ap-southeast-2",
  "ap-southeast-3",
  "ap-southeast-4",
  "ap-southeast-5",
  "ap-southeast-6",
  "ap-southeast-7",
  "ca-central-1",
  "ca-west-1",
  "eu-central-1",
  "eu-central-2",
  "eu-north-1",
  "eu-south-1",
  "eu-south-2",
  "eu-west-1",
  "eu-west-2",
  "eu-west-3",
  "il-central-1",
  "me-central-1",
  "me-south-1",
  "mx-central-1",
  "sa-east-1",
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
];

describe("aws_multi_region schema", () => {
  it("accepts a minimal call with two regions", () => {
    const r = tool.inputSchema.safeParse({
      service: "s3api",
      operation: "list-buckets",
      regions: ["us-east-1", "us-west-2"],
    });
    assert.equal(r.success, true);
  });

  it("rejects empty regions array", () => {
    const r = tool.inputSchema.safeParse({ service: "s3api", operation: "list-buckets", regions: [] });
    assert.equal(r.success, false);
  });

  it("rejects more than MAX_REGIONS regions", () => {
    const regions = Array.from({ length: MAX_REGIONS + 1 }, (_, i) => `us-east-${i + 1}`);
    const r = tool.inputSchema.safeParse({ service: "s3api", operation: "list-buckets", regions });
    assert.equal(r.success, false);
  });

  it("accepts the full commercial partition, which the old cap of 32 refused", () => {
    assert.ok(COMMERCIAL_PARTITION.length > 32, "precondition: the fixture must exceed the old cap of 32");
    const r = tool.inputSchema.safeParse({
      service: "sts",
      operation: "get-caller-identity",
      regions: COMMERCIAL_PARTITION,
    });
    assert.equal(r.success, true);
  });

  it("rejects out-of-range concurrency", () => {
    assert.equal(
      tool.inputSchema.safeParse({
        service: "s3api",
        operation: "list-buckets",
        regions: ["us-east-1"],
        concurrency: 100,
      }).success,
      false,
    );
  });
});

describe("runWithConcurrency — cancellation", () => {
  it("stops claiming new inputs once the signal aborts, and fills the rest via onCancelled", async () => {
    // The contract in two halves: work already claimed still finishes (those
    // calls are spent against AWS and their answers are worth keeping), and
    // nothing unclaimed is silently dropped.
    const controller = new AbortController();
    const started: number[] = [];
    const results = await runWithConcurrency(
      [0, 1, 2, 3, 4, 5, 6, 7],
      1,
      async (n) => {
        started.push(n);
        if (n === 1) controller.abort();
        return `ran:${n}`;
      },
      { signal: controller.signal, onCancelled: (n) => `skipped:${n}` },
    );
    assert.equal(results.length, 8, "every slot is occupied -- a short array would under-report the batch");
    assert.equal(results[0], "ran:0");
    assert.equal(results[1], "ran:1", "work already claimed when the abort landed still completes");
    for (let i = 2; i < 8; i++) assert.equal(results[i], `skipped:${i}`);
    assert.deepEqual(started, [0, 1], "no input is claimed after the abort");
  });

  it("is a no-op when the signal never aborts", async () => {
    const controller = new AbortController();
    const results = await runWithConcurrency([1, 2, 3], 2, async (n) => n * 10, {
      signal: controller.signal,
      onCancelled: () => -1,
    });
    assert.deepEqual(results, [10, 20, 30]);
  });

  it("an already-aborted signal runs nothing at all", async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const results = await runWithConcurrency(
      [1, 2, 3],
      2,
      async (n) => {
        calls++;
        return n;
      },
      { signal: controller.signal, onCancelled: () => -1 },
    );
    assert.equal(calls, 0, "the check is before claiming, so a pre-aborted run spends nothing");
    assert.deepEqual(results, [-1, -1, -1]);
  });
});

describe("runWithConcurrency", () => {
  it("preserves input order in results", async () => {
    const inputs = [1, 2, 3, 4, 5];
    const r = await runWithConcurrency(inputs, 2, async (n) => n * 10);
    assert.deepEqual(r, [10, 20, 30, 40, 50]);
  });

  it("caps in-flight tasks at the concurrency limit", async () => {
    let inFlight = 0;
    let peak = 0;
    const r = await runWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return n;
    });
    assert.deepEqual(r, [1, 2, 3, 4, 5, 6]);
    assert.equal(peak, 2);
  });

  it("returns empty array for empty input without spinning workers", async () => {
    const r = await runWithConcurrency([], 4, async () => "x");
    assert.deepEqual(r, []);
  });

  it("places each result at its INPUT index even when completion order differs from dispatch order", async () => {
    // Guards the indexed assignment `results[i] = ...` against a refactor to
    // `results.push(...)`. With concurrency high enough to run everything in
    // parallel and DECREASING per-task delays, the tasks complete in REVERSE
    // dispatch order: input[0] sleeps longest and finishes LAST, input[4]
    // sleeps shortest and finishes FIRST. A `.push()` implementation would
    // produce results ordered by completion (reverse), so the assertion below
    // would see the wrong values at each index. Indexed assignment keeps the
    // result aligned to the input position regardless of timing.
    const inputs = [0, 1, 2, 3, 4];
    const completionOrder: number[] = [];
    const r = await runWithConcurrency(inputs, inputs.length, async (n, index) => {
      // Earlier inputs wait longer: index 0 -> 50ms, index 4 -> 10ms.
      await new Promise((resolve) => setTimeout(resolve, (inputs.length - index) * 10));
      completionOrder.push(n);
      return `result-for-${n}`;
    });
    // Results align to INPUT order, not completion order.
    assert.deepEqual(r, ["result-for-0", "result-for-1", "result-for-2", "result-for-3", "result-for-4"]);
    // Sanity: completion order really did differ from dispatch order (reverse),
    // so the assertion above genuinely exercises out-of-order completion rather
    // than coincidentally-ordered timing.
    assert.deepEqual(completionOrder, [4, 3, 2, 1, 0]);
  });
});

describe("aws_multi_region handler", () => {
  it("invalid region IDs fail per-region and don't poison the batch", async () => {
    const result = await tool.handler({
      service: "s3api",
      operation: "list-buckets",
      regions: ["us-east-1", "--profile-evil", "us-west-2"],
    } as never);
    assert.equal(result.ok, true);
    const data = result.data as {
      regionCount: number;
      okCount: number;
      errorCount: number;
      results: { region: string; ok: boolean; errorKind?: string }[];
    };
    assert.equal(data.regionCount, 3);
    const evil = data.results.find((r) => r.region === "--profile-evil");
    assert.ok(evil);
    assert.equal(evil.ok, false);
    assert.equal(evil.errorKind, "bad_input");
  });

  it("propagates per-region runAwsCall failures through the result envelope (partial failure)", async () => {
    // End-to-end: the handler invokes runAwsCall per region. The
    // multi_region_partial_failure scenario routes us-west-2 to sso_expired and any
    // other region to a successful JSON payload. The result envelope must
    // surface okCount=1, errorCount=1, and each entry's {region, ok,
    // errorKind?, error?, command} shape -- the "partial failure is
    // expected and surfaced" contract the tool's docstring leans on.
    const prevScenario = process.env.AWS_MCP_FAKE_SCENARIO;
    process.env.AWS_MCP_FAKE_SCENARIO = "multi_region_partial_failure";
    try {
      const result = await tool.handler({
        service: "s3api",
        operation: "list-buckets",
        regions: ["us-east-1", "us-west-2"],
      } as never);
      assert.equal(result.ok, true);
      const data = result.data as {
        regionCount: number;
        okCount: number;
        errorCount: number;
        results: {
          region: string;
          ok: boolean;
          data?: unknown;
          command?: string;
          commandArgv?: string[];
          error?: string;
          errorKind?: string;
        }[];
      };
      assert.equal(data.regionCount, 2);
      assert.equal(data.okCount, 1);
      assert.equal(data.errorCount, 1);
      // README: every envelope that carries `command` also carries
      // `commandArgv` -- on BOTH arms of a fan-out entry, as aws_multi_account
      // already does. The success arm used to drop it.
      for (const entry of data.results) {
        assert.ok(
          Array.isArray(entry.commandArgv) && entry.commandArgv.length > 0,
          `${entry.region} (ok=${entry.ok}) must carry commandArgv alongside command`,
        );
        assert.ok(entry.commandArgv.includes(entry.region), `${entry.region}: commandArgv is this region's own call`);
      }

      const east = data.results.find((r) => r.region === "us-east-1");
      const west = data.results.find((r) => r.region === "us-west-2");
      assert.ok(east, "us-east-1 entry missing");
      assert.ok(west, "us-west-2 entry missing");

      // Success entry: ok=true, data carries the parsed JSON, command is set,
      // error/errorKind absent.
      assert.equal(east.ok, true);
      assert.ok(east.command && east.command.length > 0, "success entry must carry command");
      const eastData = east.data as { Buckets: { Name: string }[] };
      assert.equal(eastData.Buckets[0].Name, "bucket-us-east-1");
      assert.equal(east.error, undefined);
      assert.equal(east.errorKind, undefined);

      // Failure entry: ok=false, errorKind=sso_expired, error message present,
      // command surfaced so the caller can see what was attempted.
      assert.equal(west.ok, false);
      assert.equal(west.errorKind, "sso_expired");
      assert.ok(west.error && west.error.length > 0, "failure entry must carry an error message");
      assert.ok(west.command && west.command.length > 0, "failure entry must surface the command attempted");
      assert.equal(west.data, undefined);
    } finally {
      if (prevScenario === undefined) delete process.env.AWS_MCP_FAKE_SCENARIO;
      else process.env.AWS_MCP_FAKE_SCENARIO = prevScenario;
    }
  });

  it("catches synchronous throws from runAwsCall on a direct, unvalidated handler call", async () => {
    // A direct handler caller (a test, a future internal caller) skips the
    // Zod schema -- the aws_script bridge does not, it parses first -- so the
    // handler can be handed an input shape Zod would have rejected, e.g.
    // `operation` missing entirely.
    // runAwsCall does `opts.operation.trim()` before its bad-input check,
    // which throws synchronously when operation is undefined. Without the
    // per-task try/catch in the region worker, that rejection escapes
    // Promise.all and the whole multi_region call rejects instead of
    // returning a per-region result array. With the catch, each region
    // surfaces ok:false, errorKind:'unexpected'.
    const result = await tool.handler({
      service: "s3api",
      // operation deliberately omitted -- a shape only a direct call can send
      regions: ["us-east-1", "us-west-2"],
    } as never);
    assert.equal(result.ok, true);
    const data = result.data as {
      regionCount: number;
      okCount: number;
      errorCount: number;
      results: { region: string; ok: boolean; error?: string; errorKind?: string }[];
    };
    assert.equal(data.regionCount, 2);
    assert.equal(data.okCount, 0);
    assert.equal(data.errorCount, 2);
    for (const r of data.results) {
      assert.equal(r.ok, false);
      assert.equal(r.errorKind, "unexpected");
      assert.ok(r.error && r.error.length > 0, `region ${r.region} must carry an error message`);
    }
  });

  it("dedupes repeated regions before dispatching", async () => {
    const result = await tool.handler({
      service: "s3api",
      operation: "list-buckets",
      regions: ["us-east-1", "us-east-1", "us-west-2"],
    } as never);
    assert.equal(result.ok, true);
    const data = result.data as { regionCount: number; results: { region: string }[] };
    assert.equal(data.regionCount, 2);
    assert.deepEqual(
      data.results.map((r) => r.region),
      ["us-east-1", "us-west-2"],
    );
  });
});

describe("aws_multi_region input bounds (regression)", () => {
  it("rejects a bad profile ONCE for the batch rather than once per region", async () => {
    // The profile is shared by every region, so a bad one is a batch-level
    // input error. Left to runAwsCall it came back as N identical bad_input
    // entries inside an ok:true envelope.
    const res = await tool.handler({
      service: "s3api",
      operation: "list-buckets",
      regions: ["us-east-1", "us-west-2"],
      profile: "--query=evil",
    });
    assert.equal(res.ok, false, "a batch-wide input error is a batch-level failure, not N per-region ones");
    assert.match(res.error ?? "", /Invalid profile name '--query=evil'/);
  });

  it("rejects a malformed service or operation ONCE for the batch, before any spawn", async () => {
    // A CLI that cannot spawn: a per-region check would surface as N spawn
    // errors inside an ok:true envelope instead of this batch-level bad_input.
    const prev = process.env.AWS_MCP_TEST_AWS_COMMAND;
    process.env.AWS_MCP_TEST_AWS_COMMAND = join(tmpdir(), `no-such-aws-${randomUUID()}`);
    try {
      for (const bad of [
        { service: "S3 API", operation: "list-buckets" },
        { service: "s3api", operation: "list-buckets; rm" },
        { service: "s3api", operation: "" },
      ]) {
        const res = await tool.handler({ ...bad, regions: ["us-east-1", "us-west-2"], profile: "default" });
        assert.equal(res.ok, false, `${JSON.stringify(bad)} must fail the whole batch`);
        assert.equal(res.errorKind, "bad_input");
        assert.match(res.error ?? "", /Invalid service|Invalid operation token|Operation is empty/);
      }
    } finally {
      if (prev === undefined) delete process.env.AWS_MCP_TEST_AWS_COMMAND;
      else process.env.AWS_MCP_TEST_AWS_COMMAND = prev;
    }
  });

  it("checks the RESOLVED profile, so a bad AWS_PROFILE fails once too", async () => {
    const prev = process.env.AWS_PROFILE;
    process.env.AWS_PROFILE = "--query=evil";
    try {
      const res = await tool.handler({ service: "s3api", operation: "list-buckets", regions: ["us-east-1"] });
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /Invalid profile name '--query=evil'/);
    } finally {
      if (prev === undefined) delete process.env.AWS_PROFILE;
      else process.env.AWS_PROFILE = prev;
    }
  });

  // These bounds live in the Zod schema, which only runs at the MCP boundary
  // (index.ts registers via inputSchema.shape) and in the aws_script bridge.
  // Handlers reached directly -- tests, internal callers -- never saw them. A
  // concurrency of 0 made runWithConcurrency spawn zero workers, so
  // Promise.all([]) resolved instantly and every slot of `results` stayed a
  // hole: the caller got ok:true plus a full-length array of nulls, having run
  // nothing at all.
  for (const concurrency of [0, -1, Number.NaN]) {
    it(`clamps a concurrency of ${String(concurrency)} instead of running nothing`, async () => {
      // The handler spawns real subprocesses, so point them at the fake-aws
      // shim -- same save/restore shape the partial-failure test above uses.
      const prevScenario = process.env.AWS_MCP_FAKE_SCENARIO;
      process.env.AWS_MCP_FAKE_SCENARIO = "call_json_success";
      try {
        const res = await tool.handler({
          service: "s3api",
          operation: "list-buckets",
          regions: ["us-east-1", "us-west-2"],
          profile: "default",
          concurrency,
        });
        assert.equal(res.ok, true);
        const data = res.data as { okCount: number; errorCount: number; results: Array<{ region: string } | null> };
        assert.ok(
          data.results.every((r) => r !== null),
          "every result slot must be filled, not a hole",
        );
        assert.equal(data.okCount, 2);
        assert.equal(data.errorCount, 0);
      } finally {
        if (prevScenario === undefined) delete process.env.AWS_MCP_FAKE_SCENARIO;
        else process.env.AWS_MCP_FAKE_SCENARIO = prevScenario;
      }
    });
  }

  it("rejects more regions than MAX_REGIONS rather than truncating", async () => {
    const over = MAX_REGIONS + 1;
    const regions = Array.from({ length: over }, (_, n) => `us-east-${n + 1}`);
    const res = await tool.handler({
      service: "s3api",
      operation: "list-buckets",
      regions,
      profile: "default",
    });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", new RegExp(`Too many regions: ${over} requested, max ${MAX_REGIONS}`));
  });

  it("counts the RAW list, not the deduped one, so it agrees with the schema", async () => {
    // Distinct count UNDER the cap, raw count OVER it: (MAX_REGIONS - 2) distinct
    // plus 10 duplicates. The schema's .max(MAX_REGIONS) applies to the raw
    // array and rejects this, so the handler must too; counting distinct regions
    // here would make the same call succeed via a direct handler invocation and
    // fail through the MCP boundary.
    const distinct = MAX_REGIONS - 2;
    const regions = [
      ...Array.from({ length: distinct }, (_, n) => `us-east-${n + 1}`),
      ...Array.from({ length: 10 }, (_, n) => `us-east-${n + 1}`),
    ];
    assert.equal(regions.length, distinct + 10);
    assert.equal(new Set(regions).size, distinct);
    assert.ok(distinct <= MAX_REGIONS, "precondition: the DISTINCT count is within the cap");
    assert.ok(regions.length > MAX_REGIONS, "precondition: the RAW count is over it");
    assert.equal(
      tool.inputSchema.safeParse({ service: "s3api", operation: "list-buckets", regions }).success,
      false,
      "precondition: the schema rejects this raw list",
    );
    const res = await tool.handler({ service: "s3api", operation: "list-buckets", regions, profile: "default" });
    assert.equal(res.ok, false, "handler must agree with the schema");
    assert.match(res.error ?? "", new RegExp(`Too many regions: ${regions.length} requested, max ${MAX_REGIONS}`));
  });

  it("fans out across the whole commercial partition", async () => {
    // The schema test above proves the boundary accepts 34; this one proves the
    // HANDLER's own bound does too, and that all 34 regions actually dispatch.
    // At the default concurrency (8), which is gentler on a parallel node --test
    // run than raising it. multi_region_partial_failure branches on --region, so us-west-2
    // fails by design and the other 33 succeed.
    const prevScenario = process.env.AWS_MCP_FAKE_SCENARIO;
    process.env.AWS_MCP_FAKE_SCENARIO = "multi_region_partial_failure";
    try {
      const res = await tool.handler({
        service: "sts",
        operation: "get-caller-identity",
        regions: COMMERCIAL_PARTITION,
        profile: "default",
      });
      assert.equal(res.ok, true);
      const data = res.data as { regionCount: number; okCount: number; errorCount: number };
      assert.equal(data.regionCount, 34);
      assert.equal(data.okCount, 33);
      assert.equal(data.errorCount, 1);
    } finally {
      if (prevScenario === undefined) delete process.env.AWS_MCP_FAKE_SCENARIO;
      else process.env.AWS_MCP_FAKE_SCENARIO = prevScenario;
    }
  });
});

describe("capAggregateResults -- aggregate response budget", () => {
  // Per-CALL output is capped in aws-cli.ts (5MB of stdout kills the
  // subprocess), but the BATCH had no ceiling: MAX_REGIONS regions x 5MB each is
  // hundreds of MB held in `results` and serialized into one MCP response.
  const bigData = { blob: "x".repeat(4096) };
  const okEntry = (region: string): RegionResult => ({ region, ok: true, command: `aws s3api ...`, data: bigData });

  it("leaves a batch under the budget untouched", () => {
    const input = [okEntry("us-east-1"), okEntry("us-west-2")];
    const out = capAggregateResults(input, 1_000_000, (r) => r.region);
    assert.deepEqual(out.truncatedIds, []);
    assert.deepEqual(out.results, input);
  });

  it("drops data from the entries past the budget and names them", () => {
    const input = Array.from({ length: 8 }, (_, n) => okEntry(`us-east-${n + 1}`));
    // Room for roughly the first two entries.
    const out = capAggregateResults(input, 9_000, (r) => r.region);
    assert.ok(out.truncatedIds.length > 0, "some entries must be trimmed");
    assert.ok(out.truncatedIds.length < input.length, "the early entries must survive intact");
    assert.equal(out.results[0].data, bigData, "the first entry keeps its payload");
    for (const r of out.results) {
      if (out.truncatedIds.includes(r.region)) {
        assert.equal(r.data, undefined, `${r.region} must lose its data`);
        assert.equal(r.truncated, true, `${r.region} must be flagged truncated`);
        assert.equal(r.ok, true, "truncation must not restate a successful call as a failure");
        assert.equal(r.command, "aws s3api ...", "the command attempted is still surfaced");
      } else {
        assert.equal(r.truncated, undefined);
      }
    }
    const total = Buffer.byteLength(JSON.stringify(out.results), "utf8");
    assert.ok(total <= 9_000 + 512, `capped payload should be near the budget, got ${total}`);
  });

  it("keeps an entry that lands EXACTLY on the budget, and drops it one byte short", () => {
    // The keep test is `used + size <= maxBytes`. The cases above clear or blow
    // the budget by a wide margin, so flipping that to `<` (or the budget to
    // `used + size < maxBytes`) passes them all while silently dropping a
    // payload that fit perfectly. Compute the exact fit and pin both sides.
    const a = okEntry("us-east-1");
    const b = okEntry("us-west-2");
    const exactFit = Buffer.byteLength(JSON.stringify(a), "utf8") + Buffer.byteLength(JSON.stringify(b), "utf8");

    const fits = capAggregateResults([a, b], exactFit, (r) => r.region);
    assert.deepEqual(fits.truncatedIds, [], "an exact fit must not truncate anything");
    assert.equal(fits.results[0].data, bigData);
    assert.equal(fits.results[1].data, bigData, "the entry landing exactly on the budget must keep its payload");
    assert.equal(fits.results[1].truncated, undefined);

    const oneByteShort = capAggregateResults([a, b], exactFit - 1, (r) => r.region);
    assert.deepEqual(oneByteShort.truncatedIds, ["us-west-2"], "one byte short drops exactly the last entry");
    assert.equal(oneByteShort.results[0].data, bigData, "the first entry still fits");
    assert.equal(oneByteShort.results[1].data, undefined);
    assert.equal(oneByteShort.results[1].truncated, true);
  });

  it("is first-fit, not a suffix cut: a small entry after a dropped big one keeps its payload", () => {
    // The tool description says entries that do not FIT lose their data, not
    // "later entries". Pin that so the wording and the code cannot drift.
    const big = (region: string): RegionResult => ({ region, ok: true, data: { blob: "x".repeat(6000) } });
    const small: RegionResult = { region: "eu-west-1", ok: true, data: { n: 1 } };
    const out = capAggregateResults([big("us-east-1"), big("us-west-2"), small], 7_000, (r) => r.region);
    assert.deepEqual(out.truncatedIds, ["us-west-2"]);
    assert.deepEqual(out.results[2].data, { n: 1 }, "the small last entry still fits and keeps its data");
  });

  it("never drops an error entry -- losing the reason a region failed is worse than the bytes", () => {
    const input: RegionResult[] = [
      okEntry("us-east-1"),
      okEntry("us-east-2"),
      { region: "eu-west-1", ok: false, error: "SSO session expired", errorKind: "sso_expired" },
    ];
    const out = capAggregateResults(input, 1, (r) => r.region);
    const err = out.results.find((r) => r.region === "eu-west-1");
    assert.equal(err?.error, "SSO session expired");
    assert.equal(err?.errorKind, "sso_expired");
    assert.equal(err?.truncated, undefined);
    assert.deepEqual(out.truncatedIds, ["us-east-1", "us-east-2"]);
  });
});

describe("runWithConcurrency contract (regression)", () => {
  it("names the offending index when fn rejects", async () => {
    await assert.rejects(
      () =>
        runWithConcurrency([1, 2, 3], 1, async (n) => {
          if (n === 2) throw new Error("boom");
          return n;
        }),
      /task at index 1 rejected, but fn must always resolve/,
    );
  });

  it("preserves the original error as `cause`", async () => {
    const original = new Error("boom");
    await assert.rejects(
      () =>
        runWithConcurrency([1], 1, async () => {
          throw original;
        }),
      (err: Error) => {
        assert.equal((err as Error & { cause?: unknown }).cause, original);
        return true;
      },
    );
  });

  it("floors a non-positive concurrency at 1 instead of returning holes", async () => {
    const r = await runWithConcurrency([1, 2, 3], 0, async (n) => n * 10);
    assert.deepEqual(r, [10, 20, 30]);
  });
});

describe("aws_multi_region aggregate cap -- end-to-end envelope", () => {
  it("flags truncated/truncatedRegions/maxTotalResultBytes and still counts what the CALLS did", async () => {
    // capAggregateResults is unit-tested with a hand-built budget; the handler's
    // own wiring -- the real 5 MB constant, the top-level envelope, and the
    // ordering of the okCount/errorCount tally against the cap -- was not.
    //
    // multi_region_big_payload emits ~2.75 MB per successful region (under the 5 MB
    // per-CALL stdout cap) and fails us-west-2 with an expired SSO token. Three
    // regions in dedup'd input order: us-east-1 fits, the error entry is small
    // and never dropped, and eu-west-1 pushes the aggregate past 5 MB.
    const prevScenario = process.env.AWS_MCP_FAKE_SCENARIO;
    process.env.AWS_MCP_FAKE_SCENARIO = "multi_region_big_payload";
    try {
      const res = await tool.handler({
        service: "s3api",
        operation: "list-buckets",
        regions: ["us-east-1", "us-west-2", "eu-west-1"],
        profile: "default",
      } as never);
      assert.equal(res.ok, true);
      const data = res.data as {
        regionCount: number;
        okCount: number;
        errorCount: number;
        truncated?: boolean;
        truncatedRegions?: string[];
        maxTotalResultBytes?: number;
        results: { region: string; ok: boolean; data?: unknown; error?: string; truncated?: boolean }[];
      };

      assert.equal(data.truncated, true, "the envelope must tell the caller the batch was capped");
      assert.deepEqual(data.truncatedRegions, ["eu-west-1"], "only the region past the budget loses its data");
      assert.equal(data.maxTotalResultBytes, 5 * 1024 * 1024, "the envelope names the budget that was applied");

      // The counts describe the CALLS, not the survivors: eu-west-1's call
      // succeeded and is still counted ok even though its payload was dropped.
      assert.equal(data.regionCount, 3);
      assert.equal(data.okCount, 2, "a truncated-but-successful call still counts as ok");
      assert.equal(data.errorCount, 1);

      const east = data.results.find((r) => r.region === "us-east-1");
      assert.ok(east?.data, "the first region's payload fits and is kept");
      const west = data.results.find((r) => r.region === "us-west-2");
      assert.equal(west?.ok, false);
      assert.equal(west?.truncated, undefined, "an error entry is never truncated");
      assert.ok(west?.error && west.error.length > 0, "the failure reason survives the cap");
      const eu = data.results.find((r) => r.region === "eu-west-1");
      assert.equal(eu?.ok, true, "truncation must not restate a successful call as a failure");
      assert.equal(eu?.truncated, true);
      assert.equal(eu?.data, undefined, "the over-budget payload is dropped, not string-truncated");
    } finally {
      if (prevScenario === undefined) delete process.env.AWS_MCP_FAKE_SCENARIO;
      else process.env.AWS_MCP_FAKE_SCENARIO = prevScenario;
    }
  });
});

describe("aws_multi_region -- progress reporting", () => {
  // Fanning out across up to MAX_REGIONS regions is the second-longest wait this server
  // imposes, and unlike the CCAPI poll loop it has a REAL denominator: the
  // deduped region list. So these reports carry (completed, total).
  interface ProgressCall {
    progress: number;
    total?: number;
    message?: string;
  }
  const recordingCtx = (): { ctx: ToolContext; calls: ProgressCall[] } => {
    const calls: ProgressCall[] = [];
    return {
      ctx: {
        reportProgress: (progress, total, message) => {
          calls.push({ progress, total, message });
        },
      },
      calls,
    };
  };
  const withScenario = async (scenario: string, fn: () => Promise<void>): Promise<void> => {
    const prev = process.env.AWS_MCP_FAKE_SCENARIO;
    process.env.AWS_MCP_FAKE_SCENARIO = scenario;
    try {
      await fn();
    } finally {
      if (prev === undefined) delete process.env.AWS_MCP_FAKE_SCENARIO;
      else process.env.AWS_MCP_FAKE_SCENARIO = prev;
    }
  };

  it("reports one update per region, monotonically, with the region count as total", async () => {
    await withScenario("call_json_success", async () => {
      const { ctx, calls } = recordingCtx();
      const regions = ["us-east-1", "us-west-2", "eu-west-1"];
      const res = await tool.handler({ service: "s3api", operation: "list-buckets", regions, profile: "default" }, ctx);

      assert.equal(res.ok, true);
      assert.equal(calls.length, 3, "one report per region");
      assert.deepEqual(
        calls.map((c) => c.progress),
        [1, 2, 3],
        "the completion counter is the progress value",
      );
      for (let n = 1; n < calls.length; n++) {
        assert.ok(calls[n].progress > calls[n - 1].progress, "progress must increase monotonically");
      }
      for (const c of calls) {
        assert.equal(c.total, 3, "the denominator IS known here -- the deduped region count");
      }
      // Each report names the region that settled; across the batch that is
      // every region, in whatever order they finished.
      const named = regions.filter((r) => calls.some((c) => (c.message ?? "").startsWith(`${r}:`)));
      assert.deepEqual(named.sort(), [...regions].sort(), "every region is named in exactly one message");
    });
  });

  it("reports on COMPLETION, not dispatch -- each message carries the region's settled outcome", async () => {
    // The real proof that the report fires after the region settles: the
    // ok/failed label is unknowable at dispatch time. multi_region_partial_failure fails
    // us-west-2 (expired SSO) and succeeds everywhere else, so a
    // dispatch-time report could not produce these two different labels.
    await withScenario("multi_region_partial_failure", async () => {
      const { ctx, calls } = recordingCtx();
      const res = await tool.handler(
        { service: "s3api", operation: "list-buckets", regions: ["us-east-1", "us-west-2"], profile: "default" },
        ctx,
      );

      assert.equal(res.ok, true);
      const data = res.data as { okCount: number; errorCount: number };
      assert.equal(data.okCount, 1);
      assert.equal(data.errorCount, 1);

      assert.equal(calls.length, 2);
      const east = calls.find((c) => (c.message ?? "").startsWith("us-east-1:"));
      const west = calls.find((c) => (c.message ?? "").startsWith("us-west-2:"));
      assert.match(east?.message ?? "", /us-east-1: ok/, "the successful region is reported as ok");
      assert.match(west?.message ?? "", /us-west-2: failed/, "the failed region is reported as failed");
      // The counter never runs ahead of what has settled: the last report is
      // the total, and no report exceeds it.
      assert.equal(Math.max(...calls.map((c) => c.progress)), 2);
      for (const c of calls) {
        assert.ok(c.progress <= (c.total ?? 0), "completed can never exceed total");
      }
    });
  });

  it("uses the DEDUPED region count as the denominator", async () => {
    // regionCount in the envelope is the deduped count, and the progress total
    // has to agree with it -- otherwise a caller who repeated a region watches
    // a bar that stops short of its own total.
    await withScenario("call_json_success", async () => {
      const { ctx, calls } = recordingCtx();
      const res = await tool.handler(
        {
          service: "s3api",
          operation: "list-buckets",
          regions: ["us-east-1", "us-east-1", "us-west-2"],
          profile: "default",
        },
        ctx,
      );

      const data = res.data as { regionCount: number };
      assert.equal(data.regionCount, 2);
      assert.equal(calls.length, 2, "the duplicate is collapsed before dispatch, so it never reports");
      for (const c of calls) {
        assert.equal(c.total, 2, "total tracks regionCount, not the raw input length");
      }
      assert.equal(calls[calls.length - 1].progress, 2, "the run ends exactly on the total");
    });
  });

  it("a no-op ctx (the no-progressToken path) changes nothing about the result", async () => {
    await withScenario("call_json_success", async () => {
      const input = {
        service: "s3api",
        operation: "list-buckets",
        regions: ["us-east-1", "us-west-2"],
        profile: "default",
      };
      const reported = await tool.handler(input, { reportProgress: () => {} });
      const bare = await tool.handler(input);

      assert.equal(reported.ok, true);
      assert.deepEqual(reported.data, bare.data, "the envelope must not depend on whether progress was reported");
    });
  });

  it("a throwing reportProgress cannot abandon the batch", async () => {
    // runWithConcurrency's contract is that `fn` MUST resolve: a rejection
    // fails the whole Promise.all and abandons every other in-flight region.
    // Progress is advisory, so a client-side notification failure must never
    // cost the caller their results.
    await withScenario("call_json_success", async () => {
      const res = await tool.handler(
        { service: "s3api", operation: "list-buckets", regions: ["us-east-1", "us-west-2"], profile: "default" },
        {
          reportProgress: () => {
            throw new Error("transport exploded");
          },
        },
      );

      assert.equal(res.ok, true);
      const data = res.data as { okCount: number; results: unknown[] };
      assert.equal(data.okCount, 2, "every region still ran and reported its result");
      assert.equal(data.results.length, 2);
    });
  });
});

describe("aws_multi_region -- cancellation kills in-flight regions", () => {
  it("a client cancel ends the regions already running instead of waiting out their timeout", async () => {
    const readyPath = join(tmpdir(), `aws-mcp-mr-abort-${process.pid}-${randomUUID()}`);
    const prevScenario = process.env.AWS_MCP_FAKE_SCENARIO;
    const prevReady = process.env.AWS_MCP_FAKE_READY_OUT;
    process.env.AWS_MCP_FAKE_SCENARIO = "abort_hang";
    process.env.AWS_MCP_FAKE_READY_OUT = readyPath;
    try {
      const pids = (): string[] =>
        existsSync(readyPath) ? readFileSync(readyPath, "utf-8").split("\n").filter(Boolean) : [];
      const ac = new AbortController();
      const pending = tool.handler(
        { service: "s3api", operation: "list-buckets", regions: ["us-east-1", "us-west-2"], profile: "default" },
        { reportProgress: () => {}, signal: ac.signal },
      );
      // Both regions running, so neither is the never-started kind that
      // onCancelled reports -- the kill is what has to produce "cancelled".
      const deadline = Date.now() + 20_000;
      while (pids().length < 2) {
        if (Date.now() > deadline) throw new Error("both regions' fake-aws children never announced themselves");
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
      const abortedAt = Date.now();
      ac.abort();
      const res = await pending;
      const elapsed = Date.now() - abortedAt;
      // abort_hang outlives the 60s default timeout, so only the kill settles
      // this quickly.
      assert.ok(elapsed < 15_000, `settled ${elapsed}ms after the abort`);
      const results = (res.data as { results: RegionResult[] }).results;
      assert.equal(results.length, 2);
      for (const r of results) {
        assert.equal(r.ok, false, r.region);
        assert.equal(r.errorKind, "cancelled", r.region);
      }
    } finally {
      if (prevScenario === undefined) delete process.env.AWS_MCP_FAKE_SCENARIO;
      else process.env.AWS_MCP_FAKE_SCENARIO = prevScenario;
      if (prevReady === undefined) delete process.env.AWS_MCP_FAKE_READY_OUT;
      else process.env.AWS_MCP_FAKE_READY_OUT = prevReady;
      rmSync(readyPath, { force: true });
    }
  });
});
