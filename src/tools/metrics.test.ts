import assert from "node:assert/strict";
import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { _resetSession } from "../session.js";
import { modeHonouringTmpBase } from "../testing/tmpdir-modes.js";
import { buildMetricDataQueries, metricsTools, pickAutoPeriodSeconds, resolveTime } from "./metrics.js";

// Two cases here send ~100 queries, which is past the inline cap, so the payload
// rides the private params temp file -- and runAwsCall takes that directory from
// os.tmpdir(). On a filesystem that ignores chmod the write is refused by design
// (see private-file.ts), which would fail these cases for a reason that has
// nothing to do with metrics. node:test runs each file in its own process, so
// pointing TMPDIR at a base that honours modes is contained to this file.
const PRIVATE_TMP_BASE = modeHonouringTmpBase();
if (PRIVATE_TMP_BASE !== null) process.env.TMPDIR = PRIVATE_TMP_BASE;

const tool = metricsTools.find((t) => t.name === "aws_metrics_query");
if (!tool) throw new Error("metricsTools missing aws_metrics_query");

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_AWS = join(__dirname, "..", "testing", "fake-aws.js");

// Tests in this file mutate `process.env.AWS_MCP_FAKE_SCENARIO` and
// `AWS_MCP_FAKE_ARGV_OUT` per-case to steer fake-aws.ts. Two isolation
// layers keep these safe:
//   - WITHIN this file: node:test runs subtests sequentially by default,
//     so before/it/afterEach mutations don't bleed between cases. The
//     afterEach below clears both vars.
//   - ACROSS files: `node --test dist/**/*.test.js` spawns one worker
//     process per test file, so a sibling file mutating the same env vars
//     can't reach into this process. Cross-file isolation is structural,
//     not a fragile coordination contract.
// The matching note in testing/fake-aws.ts documents the constraint on the
// producer side.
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
  delete process.env.AWS_MCP_FAKE_SCENARIO;
  delete process.env.AWS_MCP_FAKE_ARGV_OUT;
});

describe("resolveTime", () => {
  const NOW = new Date("2026-05-16T12:00:00Z").getTime();

  it("returns now for 'now'", () => {
    assert.equal(resolveTime("now", NOW)?.toISOString(), "2026-05-16T12:00:00.000Z");
  });

  it("parses relative shorthand: minutes/hours/days/weeks", () => {
    assert.equal(resolveTime("15m", NOW)?.toISOString(), "2026-05-16T11:45:00.000Z");
    assert.equal(resolveTime("2h", NOW)?.toISOString(), "2026-05-16T10:00:00.000Z");
    assert.equal(resolveTime("1d", NOW)?.toISOString(), "2026-05-15T12:00:00.000Z");
    assert.equal(resolveTime("1w", NOW)?.toISOString(), "2026-05-09T12:00:00.000Z");
    assert.equal(resolveTime("30s", NOW)?.toISOString(), "2026-05-16T11:59:30.000Z");
  });

  it("parses ISO 8601 verbatim", () => {
    assert.equal(resolveTime("2026-05-01T00:00:00Z", NOW)?.toISOString(), "2026-05-01T00:00:00.000Z");
  });

  it("returns null on garbage input", () => {
    assert.equal(resolveTime("garbage", NOW), null);
    assert.equal(resolveTime("", NOW), null);
    assert.equal(resolveTime("5x", NOW), null); // unknown unit
    assert.equal(resolveTime("h", NOW), null); // missing number
  });

  it("returns null for a relative offset past Date's range instead of an Invalid Date", () => {
    // '20000000w' is ~1.2e16 ms, beyond Date's +/-8.64e15: `new Date(now - ms)`
    // is an Invalid Date, truthy, which used to slip past every `!date` guard.
    assert.equal(resolveTime("20000000w", NOW), null);
    assert.equal(resolveTime("99999999999999999999d", NOW), null);
  });

  it("rejects a bare number instead of letting Date read it as a date", () => {
    // '5' fails the relative-time pattern (no unit) and used to fall through to
    // `new Date("5")`, which V8 parses as 2001-05-01 -- a dropped unit turned
    // into a 25-year window with nothing rejecting it locally.
    for (const bad of ["5", "0", "2026", "15.5"]) {
      assert.equal(resolveTime(bad, NOW), null, `expected bare number '${bad}' to be rejected`);
    }
  });

  it("rejects an offset-less date-time (it would resolve in the host's local zone)", () => {
    // `new Date()` reads a date-time WITHOUT an offset as LOCAL time, and the
    // handler .toISOString()s the result into the request -- so the same input
    // meant different windows on different hosts.
    for (const bad of ["2026-05-16T10:00:00", "2026-05-16T10:00", "2026-05-16T10:00:00.500"]) {
      assert.equal(resolveTime(bad, NOW), null, `expected offset-less '${bad}' to be rejected`);
    }
  });

  it("accepts explicit offsets and resolves them to the same instant", () => {
    assert.equal(resolveTime("2026-05-16T10:00:00Z", NOW)?.toISOString(), "2026-05-16T10:00:00.000Z");
    assert.equal(resolveTime("2026-05-16T06:00:00-04:00", NOW)?.toISOString(), "2026-05-16T10:00:00.000Z");
    assert.equal(resolveTime("2026-05-16T12:00:00+02:00", NOW)?.toISOString(), "2026-05-16T10:00:00.000Z");
  });

  it("accepts a date-only value as UTC midnight (unambiguous, so no offset needed)", () => {
    assert.equal(resolveTime("2026-05-16", NOW)?.toISOString(), "2026-05-16T00:00:00.000Z");
  });

  it("rejects impossible calendar dates instead of letting Date roll them over", () => {
    // V8 reads '2026-02-30' as March 2 and 'T24:00:00Z' as the next midnight,
    // so a typo silently moved the window.
    for (const bad of [
      "2026-02-30",
      "2026-02-31T10:00:00Z",
      "2026-02-29",
      "2026-04-31",
      "2026-13-01",
      "2026-00-10",
      "2026-05-00",
      "2026-05-16T24:00:00Z",
      "2026-05-16T23:60:00Z",
      "2026-05-16T23:59:60Z",
      "2026-05-16T10:00:00+24:00",
    ]) {
      assert.equal(resolveTime(bad, NOW), null, `expected impossible '${bad}' to be rejected`);
    }
  });

  it("accepts Feb 29 in a leap year and the last second of a day", () => {
    assert.equal(resolveTime("2024-02-29", NOW)?.toISOString(), "2024-02-29T00:00:00.000Z");
    assert.equal(resolveTime("2000-02-29T12:00:00Z", NOW)?.toISOString(), "2000-02-29T12:00:00.000Z");
    assert.equal(resolveTime("2026-05-16T23:59:59.999Z", NOW)?.toISOString(), "2026-05-16T23:59:59.999Z");
    assert.equal(resolveTime("2026-04-30T00:00:00-04:00", NOW)?.toISOString(), "2026-04-30T04:00:00.000Z");
  });
});

describe("pickAutoPeriodSeconds", () => {
  it("picks 60s for ranges up to 3h", () => {
    const start = new Date("2026-05-16T09:00:00Z").getTime();
    const end = new Date("2026-05-16T12:00:00Z").getTime();
    assert.equal(pickAutoPeriodSeconds(start, end), 60);
  });

  it("picks 300s for ranges up to 24h (exact boundary)", () => {
    // Code uses rangeMs <= PERIOD_24H_MS, so exactly 24h falls in this tier.
    const start = new Date("2026-05-15T12:00:00Z").getTime();
    const end = new Date("2026-05-16T12:00:00Z").getTime();
    assert.equal(pickAutoPeriodSeconds(start, end), 300);
  });

  it("picks 900s for ranges between 24h and 15d", () => {
    const start = new Date("2026-05-01T00:00:00Z").getTime();
    const end = new Date("2026-05-15T00:00:00Z").getTime();
    assert.equal(pickAutoPeriodSeconds(start, end), 900);
  });

  it("picks 3600s for ranges beyond 15d", () => {
    const start = new Date("2026-01-01T00:00:00Z").getTime();
    const end = new Date("2026-05-01T00:00:00Z").getTime();
    assert.equal(pickAutoPeriodSeconds(start, end), 3600);
  });

  it("handles zero/negative ranges as 60s (defensive)", () => {
    const t = new Date("2026-05-16T12:00:00Z").getTime();
    assert.equal(pickAutoPeriodSeconds(t, t), 60);
    assert.equal(pickAutoPeriodSeconds(t, t - 1000), 60);
  });
});

describe("buildMetricDataQueries", () => {
  it("shapes a metric-stat query with defaults (Stat=Average, Period=auto)", () => {
    const out = buildMetricDataQueries(
      [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization", dimensions: { InstanceId: "i-abc" } }],
      300,
    );
    assert.deepEqual(out, [
      {
        Id: "cpu",
        MetricStat: {
          Metric: {
            Namespace: "AWS/EC2",
            MetricName: "CPUUtilization",
            Dimensions: [{ Name: "InstanceId", Value: "i-abc" }],
          },
          Period: 300,
          Stat: "Average",
        },
      },
    ]);
  });

  it("honors explicit statistic + period + unit + label + returnData", () => {
    const out = buildMetricDataQueries(
      [
        {
          id: "lat",
          namespace: "AWS/Lambda",
          metricName: "Duration",
          statistic: "p99",
          period: 60,
          unit: "Milliseconds",
          label: "p99 latency",
          returnData: false,
        },
      ],
      300,
    );
    assert.deepEqual(out, [
      {
        Id: "lat",
        Label: "p99 latency",
        ReturnData: false,
        MetricStat: {
          Metric: { Namespace: "AWS/Lambda", MetricName: "Duration" },
          Period: 60,
          Stat: "p99",
          Unit: "Milliseconds",
        },
      },
    ]);
  });

  it("shapes an expression-only query (no MetricStat block)", () => {
    const out = buildMetricDataQueries([{ id: "sum", expression: "SUM([m1, m2])", label: "total" }], 300);
    assert.deepEqual(out, [{ Id: "sum", Label: "total", Expression: "SUM([m1, m2])" }]);
  });

  it("canonicalizes simple stats to PascalCase regardless of input casing", () => {
    // CloudWatch's MetricStat.Stat is case-sensitive on simple stats:
    // 'average' bounces server-side, 'Average' is accepted. The validator
    // accepts case-folded forms; the wire shaper must canonicalize.
    for (const input of ["average", "AVERAGE", "Average"]) {
      const out = buildMetricDataQueries(
        [{ id: "x", namespace: "AWS/EC2", metricName: "CPUUtilization", statistic: input }],
        60,
      );
      assert.equal(out[0].MetricStat?.Stat, "Average", `input '${input}' should canonicalize to 'Average'`);
    }
    const sumOut = buildMetricDataQueries(
      [{ id: "x", namespace: "AWS/EC2", metricName: "CPUUtilization", statistic: "sum" }],
      60,
    );
    assert.equal(sumOut[0].MetricStat?.Stat, "Sum");
  });

  it("canonicalizes extended stats to lowercase regardless of input casing", () => {
    // CloudWatch's MetricStat.Stat is also case-sensitive on extended stats,
    // but in the OPPOSITE direction: 'p99' is accepted, 'P99' bounces. The
    // validator's /i regex accepts both shapes; the wire shaper must lower.
    const cases: Array<[string, string]> = [
      ["P99", "p99"],
      ["P99.9", "p99.9"],
      ["Tm95", "tm95"],
      ["TC90", "tc90"],
      ["WM99", "wm99"],
      ["IQM", "iqm"],
    ];
    for (const [input, expected] of cases) {
      const out = buildMetricDataQueries(
        [{ id: "x", namespace: "AWS/EC2", metricName: "CPUUtilization", statistic: input }],
        60,
      );
      assert.equal(out[0].MetricStat?.Stat, expected, `input '${input}' should canonicalize to '${expected}'`);
    }
  });

  it("omits Dimensions when none are given", () => {
    const out = buildMetricDataQueries([{ id: "x", namespace: "AWS/SQS", metricName: "NumberOfMessagesReceived" }], 60);
    const metric = out[0].MetricStat?.Metric as { Dimensions?: unknown } | undefined;
    assert.ok(metric, "MetricStat.Metric should be present");
    assert.equal(metric.Dimensions, undefined);
  });

  it("omits Dimensions when q.dimensions is an empty object (was a CloudWatch ValidationError)", () => {
    // Object.entries({}) is [], and [] is truthy. A naive
    // `dimensions ? { Dimensions: dimensions } : {}` would emit
    // `Dimensions: []`, which CloudWatch rejects with a ValidationError.
    // Treat empty the same as undefined.
    const out = buildMetricDataQueries(
      [{ id: "x", namespace: "AWS/SQS", metricName: "NumberOfMessagesReceived", dimensions: {} }],
      60,
    );
    const metric = out[0].MetricStat?.Metric as { Dimensions?: unknown } | undefined;
    assert.ok(metric, "MetricStat.Metric should be present");
    assert.equal(metric.Dimensions, undefined);
  });
});

describe("aws_metrics_query schema", () => {
  it("accepts a minimal valid input (one metric-stat query)", () => {
    const r = tool.inputSchema.safeParse({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" }],
    });
    assert.equal(r.success, true);
  });

  it("accepts an expression-only query", () => {
    const r = tool.inputSchema.safeParse({
      queries: [{ id: "expr", expression: "SUM([m1, m2])" }],
    });
    assert.equal(r.success, true);
  });

  it("rejects empty queries array", () => {
    const r = tool.inputSchema.safeParse({ queries: [] });
    assert.equal(r.success, false);
  });

  it("rejects more than 100 queries", () => {
    const queries = Array.from({ length: 101 }, (_, i) => ({
      id: `q${i}`,
      namespace: "AWS/EC2",
      metricName: "CPUUtilization",
    }));
    const r = tool.inputSchema.safeParse({ queries });
    assert.equal(r.success, false);
  });

  it("rejects query id that doesn't match /^[a-z][A-Za-z0-9_]*$/", () => {
    for (const id of ["Cpu", "1cpu", "cpu-1", "cpu.utilization"]) {
      const r = tool.inputSchema.safeParse({
        queries: [{ id, namespace: "AWS/EC2", metricName: "CPUUtilization" }],
      });
      assert.equal(r.success, false, `expected id '${id}' to be rejected`);
    }
  });

  it("rejects unknown scanBy value", () => {
    const r = tool.inputSchema.safeParse({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" }],
      scanBy: "wrong",
    });
    assert.equal(r.success, false);
  });
});

describe("aws_metrics_query handler validation", () => {
  it("rejects duplicate query ids", async () => {
    const r = await tool.handler({
      queries: [
        { id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" },
        { id: "cpu", namespace: "AWS/EC2", metricName: "DiskReadOps" },
      ],
    } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /Duplicate query id/);
  });

  it("rejects a query that mixes metric-stat fields with expression", async () => {
    const r = await tool.handler({
      queries: [{ id: "bad", namespace: "AWS/EC2", expression: "SUM([m1])" }],
    } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /mixes metric-stat fields/);
  });

  it("rejects statistic or unit on an expression query instead of dropping them", async () => {
    // An expression has no MetricStat, so buildMetricDataQueries had nowhere to
    // put either field and the caller got a series with no hint p99 was ignored.
    for (const extra of [{ statistic: "p99" }, { unit: "Seconds" }]) {
      const r = await tool.handler({
        queries: [{ id: "e", expression: "m1*2", ...extra }],
      } as never);
      assert.equal(r.ok, false, JSON.stringify(extra));
      assert.match(r.error ?? "", /mixes metric-stat fields/);
    }
  });

  it("rejects a query with neither metric-stat nor expression", async () => {
    const r = await tool.handler({ queries: [{ id: "empty" }] } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /neither metric-stat .* nor 'expression'/);
  });

  it("rejects a metric-stat query missing metricName", async () => {
    const r = await tool.handler({
      queries: [{ id: "partial", namespace: "AWS/EC2" }],
    } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /must include BOTH 'namespace' and 'metricName'/);
  });

  it("rejects an invalid statistic", async () => {
    const r = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization", statistic: "BadStat" }],
    } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /invalid statistic/);
    // NEGATIVE contract: this guard returns before runAwsCall, so nothing
    // classified the failure. An ABSENT errorKind means "unclassified" --
    // never "nonzero_exit", and never a manufactured "bad_input".
    assert.equal(r.errorKind, undefined);
    assert.equal(r.suggestion, undefined);
  });

  it("accepts extended percentile statistics (p99, p99.9, tm95)", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_empty";
    for (const stat of ["p99", "p99.9", "tm95", "tc90", "iqm"]) {
      const r = await tool.handler({
        queries: [{ id: "x", namespace: "AWS/EC2", metricName: "CPUUtilization", statistic: stat }],
      } as never);
      assert.equal(r.ok, true, `expected stat '${stat}' to be accepted`);
    }
  });

  it("rejects extended stats CloudWatch refuses: no suffix, a suffix over 100, PR shorthand", async () => {
    // The old regex made the numeric suffix optional and unbounded, so all of
    // these passed locally and bounced at CloudWatch.
    for (const stat of ["p", "tm", "P", "p999", "p100.5", "tm101", "pr99", "TM(:)", "TM(10%:190%)", "p(1:2)"]) {
      const r = await tool.handler({
        queries: [{ id: "x", namespace: "AWS/EC2", metricName: "CPUUtilization", statistic: stat }],
      } as never);
      assert.equal(r.ok, false, `expected stat '${stat}' to be rejected`);
      assert.match(r.error ?? "", /invalid statistic/);
    }
  });

  it("rejects a range statistic whose lower bound is not below its upper bound", async () => {
    for (const stat of ["TM(90%:10%)", "TM(50%:50%)", "PR(300:10)", "wm(1000:150)"]) {
      const r = await tool.handler({
        queries: [{ id: "x", namespace: "AWS/EC2", metricName: "CPUUtilization", statistic: stat }],
      } as never);
      assert.equal(r.ok, false, `expected stat '${stat}' to be rejected`);
      assert.match(r.error ?? "", /invalid statistic/);
      assert.match(r.error ?? "", /lower bound .* must be less than the upper bound/);
    }
    // Mixed kinds (percent vs absolute) cannot be ordered locally and pass.
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_empty";
    const mixed = await tool.handler({
      queries: [{ id: "x", namespace: "AWS/EC2", metricName: "CPUUtilization", statistic: "TM(90%:10)" }],
    } as never);
    assert.equal(mixed.ok, true, mixed.error);
  });

  it("accepts the documented range forms and keeps their upper-case prefix", () => {
    const stats = ["TM(10%:90%)", "TM(:95%)", "wm(150:1000)", "PR(:300)", "PR(10:200)", "tc(5%:)", "TS(80%:)"];
    const built = buildMetricDataQueries(
      stats.map((statistic, n) => ({ id: `q${n}`, namespace: "AWS/EC2", metricName: "CPUUtilization", statistic })),
      60,
    );
    assert.deepEqual(
      built.map((q) => q.MetricStat?.Stat),
      ["TM(10%:90%)", "TM(:95%)", "WM(150:1000)", "PR(:300)", "PR(10:200)", "TC(5%:)", "TS(80%:)"],
    );
  });

  it("lets a range-form statistic through the handler", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_empty";
    for (const stat of ["TM(10%:90%)", "PR(:300)", "p100", "p0"]) {
      const r = await tool.handler({
        queries: [{ id: "x", namespace: "AWS/EC2", metricName: "CPUUtilization", statistic: stat }],
      } as never);
      assert.equal(r.ok, true, `expected stat '${stat}' to be accepted`);
    }
  });

  it("rejects iqm with a numeric suffix (CloudWatch only accepts bare 'iqm')", async () => {
    // CloudWatch's IQM (interquartile mean) stat takes no numeric suffix.
    // 'iqm99' and 'iqm0.5' are rejected server-side; the validator must catch
    // them before the wire call so the error is actionable. Pinning this so a
    // future regex refactor that re-admits the suffix doesn't silently regress.
    for (const stat of ["iqm99", "iqm0.5", "iqm1", "IQM99"]) {
      const r = await tool.handler({
        queries: [{ id: "x", namespace: "AWS/EC2", metricName: "CPUUtilization", statistic: stat }],
      } as never);
      assert.equal(r.ok, false, `expected stat '${stat}' to be rejected`);
      assert.match(r.error ?? "", /invalid statistic/);
    }
  });

  it("accepts bare 'iqm' and 'IQM' (case-insensitive, no suffix)", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_empty";
    for (const stat of ["iqm", "IQM", "Iqm"]) {
      const r = await tool.handler({
        queries: [{ id: "x", namespace: "AWS/EC2", metricName: "CPUUtilization", statistic: stat }],
      } as never);
      assert.equal(r.ok, true, `expected stat '${stat}' to be accepted`);
    }
  });

  it("accepts simple statistics regardless of casing (average, AVERAGE, Average)", async () => {
    // The extended-stat regex is /i, so case-folding the simple list keeps the
    // two paths consistent -- 'average' was previously rejected while 'p99'
    // was accepted.
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_empty";
    for (const stat of ["average", "AVERAGE", "Average", "sum", "MAXIMUM"]) {
      const r = await tool.handler({
        queries: [{ id: "x", namespace: "AWS/EC2", metricName: "CPUUtilization", statistic: stat }],
      } as never);
      assert.equal(r.ok, true, `expected stat '${stat}' to be accepted`);
    }
  });

  it("echoes the effective profile + region in the response", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_empty";
    const r = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" }],
      profile: "prod",
      region: "us-west-2",
    } as never);
    assert.equal(r.ok, true);
    const data = r.data as { profile: string; region: string };
    assert.equal(data.profile, "prod");
    assert.equal(data.region, "us-west-2");
  });

  it("falls back to the session profile/region when no override is passed", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_empty";
    // No profile/region in the call -- handler resolves via getProfile() /
    // getRegion(). With no session override and no env vars set, these fall
    // back to "default" / "us-east-1" per session.ts.
    const prevProfile = process.env.AWS_PROFILE;
    const prevRegion = process.env.AWS_REGION;
    const prevDefaultRegion = process.env.AWS_DEFAULT_REGION;
    delete process.env.AWS_PROFILE;
    delete process.env.AWS_REGION;
    delete process.env.AWS_DEFAULT_REGION;
    try {
      const r = await tool.handler({
        queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" }],
      } as never);
      assert.equal(r.ok, true);
      const data = r.data as { profile: string; region: string };
      assert.equal(data.profile, "default");
      assert.equal(data.region, "us-east-1");
    } finally {
      if (prevProfile !== undefined) process.env.AWS_PROFILE = prevProfile;
      if (prevRegion !== undefined) process.env.AWS_REGION = prevRegion;
      if (prevDefaultRegion !== undefined) process.env.AWS_DEFAULT_REGION = prevDefaultRegion;
    }
  });

  it("surfaces nextToken + hasMore=true when CloudWatch truncates", async () => {
    // No maxDataPoints and no nextToken: the shape the AWS CLI auto-paginates.
    // metrics_paginated models that drain (merged pages, duplicate ids, no
    // NextToken), so this only sees the first page's cursor because the call
    // passes --no-paginate.
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_paginated";
    const r = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" }],
    } as never);
    assert.equal(r.ok, true);
    const data = r.data as {
      nextToken: string | null;
      hasMore: boolean;
      series: Array<{ values: number[] }>;
      commandArgv: string[];
    };
    assert.ok(data.commandArgv.includes("--no-paginate"), data.commandArgv.join(" "));
    assert.equal(data.hasMore, true);
    assert.equal(typeof data.nextToken, "string");
    assert.ok((data.nextToken as string).length > 0);
    assert.equal(data.series.length, 1, "one page, one series entry per query id");
    assert.equal(data.series[0].values.length, 2);
  });

  it("returns hasMore=false and nextToken=null on the resume call (last page)", async () => {
    // Same scenario, different shape: the fake inspects --cli-input-json for
    // a NextToken and switches behavior. Driving both pages through the same
    // scenario keeps the test self-contained.
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_paginated";
    const r = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" }],
      nextToken: "eyJtZXRyaWNzIjoiYWJjIn0=",
    } as never);
    assert.equal(r.ok, true);
    const data = r.data as { nextToken: string | null; hasMore: boolean; series: Array<{ values: number[] }> };
    assert.equal(data.hasMore, false);
    assert.equal(data.nextToken, null);
    assert.equal(data.series[0].values.length, 1);
  });

  it("forwards nextToken as CloudWatch's NextToken in --cli-input-json", async () => {
    const argvOut = join(tmpdir(), `metrics-resume-argv-${process.pid}-${Date.now()}.json`);
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_echo_argv";
    process.env.AWS_MCP_FAKE_ARGV_OUT = argvOut;
    try {
      const r = await tool.handler({
        queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" }],
        nextToken: "resume-cursor-xyz",
      } as never);
      assert.equal(r.ok, true);
      const argv = JSON.parse(readFileSync(argvOut, "utf-8")) as string[];
      const jsonIdx = argv.indexOf("--cli-input-json");
      assert.notEqual(jsonIdx, -1);
      const payload = JSON.parse(argv[jsonIdx + 1]) as { NextToken?: string };
      assert.equal(payload.NextToken, "resume-cursor-xyz");
    } finally {
      try {
        unlinkSync(argvOut);
      } catch {
        // best-effort
      }
    }
  });

  it("includes both colliding indices in the duplicate-id error", async () => {
    const r = await tool.handler({
      queries: [
        { id: "a", namespace: "AWS/EC2", metricName: "CPUUtilization" },
        { id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" },
        { id: "b", namespace: "AWS/EC2", metricName: "DiskReadOps" },
        { id: "cpu", namespace: "AWS/EC2", metricName: "DiskWriteOps" },
      ],
    } as never);
    assert.equal(r.ok, false);
    // Names BOTH offending indices (the new occurrence and the first one).
    assert.match(r.error ?? "", /queries\[3\]/);
    assert.match(r.error ?? "", /queries\[1\]/);
  });

  it("rejects invalid startTime", async () => {
    const r = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" }],
      startTime: "garbage",
    } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /Invalid startTime/);
  });

  it("rejects when endTime is not after startTime", async () => {
    const r = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" }],
      startTime: "2026-05-16T12:00:00Z",
      endTime: "2026-05-16T11:00:00Z",
    } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /endTime .* must be after startTime/);
  });

  it("rejects an explicit period that is not a positive multiple of 60", async () => {
    const r = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization", period: 45 }],
    } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /invalid period 45/);
    assert.match(r.error ?? "", /positive multiple of 60/);
  });

  it("accepts the high-resolution periods 1, 5, 10, 20 and 30", async () => {
    // CloudWatch accepts these for StorageResolution=1 metrics (CLI model,
    // MetricStat.Period); the old multiple-of-60 rule refused them locally.
    // The StartTime-age restriction on sub-minute periods is CloudWatch's to
    // enforce, so nothing here adds one.
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_empty";
    for (const period of [1, 5, 10, 20, 30]) {
      const r = await tool.handler({
        queries: [{ id: "cpu", namespace: "Custom/App", metricName: "Latency", period }],
        startTime: "15m",
      } as never);
      assert.equal(r.ok, true, `period ${period}: ${r.error}`);
    }
    for (const period of [2, 15, 45, 90]) {
      const r = await tool.handler({
        queries: [{ id: "cpu", namespace: "Custom/App", metricName: "Latency", period }],
        startTime: "15m",
      } as never);
      assert.equal(r.ok, false, `period ${period}`);
      assert.match(r.error ?? "", new RegExp(`invalid period ${period}`));
    }
  });

  it("rejects an oversized relative startTime with the invalid-startTime message, not a RangeError", async () => {
    // '20000000w' resolved to an Invalid Date that passed every guard, and
    // startDate.toISOString() then threw "Invalid time value".
    const r = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" }],
      startTime: "20000000w",
    } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /Invalid startTime '20000000w'/);
  });

  it("passes an over-cap request through with maxDataPoints UNSET -- CloudWatch pages it", async () => {
    // 71 days at period=60s -> ceil(6,134,400 / 60) = 102,240 datapoints, over
    // the ~100,800 page ceiling. Unset maxDataPoints IS that ceiling (CloudWatch's
    // default), so this must behave exactly like maxDataPoints: 100800 below --
    // paged, not rejected. It used to be rejected while the explicit 100800 ran.
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_empty";
    const unset = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization", period: 60 }],
      startTime: "2026-01-01T00:00:00Z",
      endTime: "2026-03-13T00:00:00Z",
    } as never);
    assert.equal(unset.ok, true, unset.error);
    const explicit = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization", period: 60 }],
      startTime: "2026-01-01T00:00:00Z",
      endTime: "2026-03-13T00:00:00Z",
      maxDataPoints: 100_800,
    } as never);
    assert.equal(explicit.ok, true, explicit.error);
  });

  it("rejects an explicit period+range over the cap when maxDataPoints is above the ceiling", async () => {
    const r = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization", period: 60 }],
      startTime: "2026-01-01T00:00:00Z",
      endTime: "2026-03-13T00:00:00Z",
      maxDataPoints: 200_000,
    } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /exceeding CloudWatch's per-request cap/);
    assert.match(r.error ?? "", /Widen the period or narrow the time range/);
    assert.match(r.error ?? "", /lower it to at most 100800, or omit it/);
  });

  it("accepts an over-cap query when maxDataPoints bounds the response", async () => {
    // Same 71-day / 60s shape as the case above -- 102,240 estimated points --
    // but the caller set maxDataPoints, which is CloudWatch's page size: at most
    // that many points come back and the rest is paged behind NextToken. The
    // estimate describes no single response; rejecting on it refuses a call
    // CloudWatch serves page by page.
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_empty";
    const r = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization", period: 60 }],
      startTime: "2026-01-01T00:00:00Z",
      endTime: "2026-03-13T00:00:00Z",
      maxDataPoints: 1000,
    } as never);
    assert.equal(r.ok, true);
  });

  it("accepts an over-cap AGGREGATE when maxDataPoints bounds the response", async () => {
    // The aggregate arm has to agree with the per-query arm: 100 x 10,080 =
    // 1,008,000 estimated points, all of them bounded by the caller's
    // maxDataPoints, which is a PER-REQUEST bound just like the cap itself.
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_empty";
    const queries = Array.from({ length: 100 }, (_, n) => ({
      id: `q${n}`,
      namespace: "AWS/EC2",
      metricName: "CPUUtilization",
      period: 60,
    }));
    const r = await tool.handler({
      queries,
      startTime: "2026-01-01T00:00:00Z",
      endTime: "2026-01-08T00:00:00Z",
      maxDataPoints: 5000,
    } as never);
    assert.equal(r.ok, true);
  });

  it("accepts an over-cap AUTO-PICKED period when maxDataPoints bounds the response", async () => {
    // The auto-pick arm agrees too: a 25-year range floors at 3600s and crosses
    // the cap with no explicit period anywhere, but the caller's bound applies
    // to it exactly as it does to an explicit one.
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_empty";
    const r = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" }],
      startTime: "2001-01-01T00:00:00Z",
      endTime: "2026-01-01T00:00:00Z",
      maxDataPoints: 500,
    } as never);
    assert.equal(r.ok, true);
  });

  it("still rejects when maxDataPoints is itself above CloudWatch's cap", async () => {
    // maxDataPoints only bounds the request below the ceiling when it is under
    // it. A caller asking for 500,000 points has not bounded anything
    // CloudWatch will honour, so the hard rejection stands and names why.
    const r = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization", period: 60 }],
      startTime: "2026-01-01T00:00:00Z",
      endTime: "2026-03-13T00:00:00Z",
      maxDataPoints: 500_000,
    } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /exceeding CloudWatch's per-request cap/);
    assert.match(r.error ?? "", /maxDataPoints \(500000\) is itself above the cap/);
  });

  it("still rejects an invalid period even when maxDataPoints is set", async () => {
    // The bound excuses the datapoint ESTIMATE, not the period-shape check --
    // CloudWatch rejects 45 (neither a high-resolution period nor a multiple of
    // 60) regardless.
    const r = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization", period: 45 }],
      maxDataPoints: 100,
    } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /positive multiple of 60/);
  });

  it("rejects a batch whose datapoints only exceed the cap in AGGREGATE (maxDataPoints above it)", async () => {
    // CloudWatch's ~100,800 ceiling is per REQUEST, not per query. 100 queries
    // at 60s over 7 days is 10,080 points each -- every one passes on its own,
    // and together they are 1,008,000. With maxDataPoints above the ceiling the
    // response is unbounded, so the aggregate arm must catch it.
    const queries = Array.from({ length: 100 }, (_, n) => ({
      id: `q${n}`,
      namespace: "AWS/EC2",
      metricName: "CPUUtilization",
      period: 60,
    }));
    const r = await tool.handler({
      queries,
      startTime: "2026-01-01T00:00:00Z",
      endTime: "2026-01-08T00:00:00Z",
      maxDataPoints: 500_000,
    } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /These 100 queries would request 1008000 datapoints/);
    assert.match(r.error ?? "", /applies to the whole request, not to each query/);
  });

  it("rejects an AUTO-PICKED period that exceeds the cap on a very wide range (maxDataPoints above it)", async () => {
    // The auto-pick was documented as 'capped safe by construction'. It floors
    // at 3600s, so a range past ~11.5 years crosses the cap with no explicit
    // period anywhere in the input.
    const r = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" }],
      startTime: "2001-01-01T00:00:00Z",
      endTime: "2026-01-01T00:00:00Z",
      maxDataPoints: 500_000,
    } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /the auto-picked period 3600s/);
    assert.match(r.error ?? "", /exceeding CloudWatch's per-request cap/);
  });

  it("does not count returnData:false queries against the cap", async () => {
    // They compute an intermediate value for an expression without returning a
    // series, so they cost nothing against the response cap. Same 100 x 10,080
    // shape (and above-ceiling maxDataPoints) as the aggregate-rejection case
    // above, which must therefore run.
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_empty";
    const queries = Array.from({ length: 100 }, (_, n) => ({
      id: `q${n}`,
      namespace: "AWS/EC2",
      metricName: "CPUUtilization",
      period: 60,
      returnData: false,
    }));
    const r = await tool.handler({
      queries,
      startTime: "2026-01-01T00:00:00Z",
      endTime: "2026-01-08T00:00:00Z",
      maxDataPoints: 500_000,
    } as never);
    assert.equal(r.ok, true);
  });

  it("accepts an estimate of EXACTLY the datapoint cap and rejects one point more", async () => {
    // Every other cap case clears the ceiling by thousands of points, so an
    // off-by-one in the comparison (`>=` instead of `>`) survives them all.
    // The check is `estimate > 100800`, so exactly 100,800 must run. Only a
    // maxDataPoints above the ceiling leaves the estimate unclamped.
    // 70 days at period=60s -> 6,048,000s / 60 = 100,800 exactly.
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_empty";
    const atCap = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization", period: 60 }],
      startTime: "2026-01-01T00:00:00Z",
      endTime: "2026-03-12T00:00:00Z",
      maxDataPoints: 500_000,
    } as never);
    assert.equal(atCap.ok, true, `exactly 100800 datapoints is AT the cap, not over it: ${atCap.error ?? ""}`);

    // One more minute of range is one more datapoint, and that one is over.
    const overCap = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization", period: 60 }],
      startTime: "2026-01-01T00:00:00Z",
      endTime: "2026-03-12T00:01:00Z",
      maxDataPoints: 500_000,
    } as never);
    assert.equal(overCap.ok, false);
    assert.match(overCap.error ?? "", /would request 100801 datapoints/);
    assert.match(overCap.error ?? "", /exceeding CloudWatch's per-request cap of 100800/);
  });

  it("treats maxDataPoints AT the cap as a real bound and one above it as no bound", async () => {
    // The clamp is Math.min(estimate, callerCap) > CLOUDWATCH_MAX_DATAPOINTS.
    // Both arms of the boundary matter: 100,800 clamps the estimate down TO the
    // ceiling (allowed -- CloudWatch pages at that size), 100,801 clamps to one
    // point ABOVE it and bounds nothing CloudWatch will honour.
    // Same 71-day / 60s shape as the cases above: 102,240 estimated.
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_empty";
    const bounded = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization", period: 60 }],
      startTime: "2026-01-01T00:00:00Z",
      endTime: "2026-03-13T00:00:00Z",
      maxDataPoints: 100_800,
    } as never);
    assert.equal(bounded.ok, true, `maxDataPoints exactly at the cap must bound the request: ${bounded.error ?? ""}`);

    const unbounded = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization", period: 60 }],
      startTime: "2026-01-01T00:00:00Z",
      endTime: "2026-03-13T00:00:00Z",
      maxDataPoints: 100_801,
    } as never);
    assert.equal(unbounded.ok, false, "one point above the cap bounds nothing");
    assert.match(unbounded.error ?? "", /exceeding CloudWatch's per-request cap/);
    assert.match(unbounded.error ?? "", /maxDataPoints \(100801\) is itself above the cap/);
  });

  it("accepts a valid explicit period (multiple of 60, under the datapoint cap)", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_empty";
    const r = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization", period: 300 }],
      startTime: "1h",
    } as never);
    assert.equal(r.ok, true);
  });
});

describe("aws_metrics_query handler (fake-aws integration)", () => {
  it("returns shaped series for a successful query", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_success";
    const r = await tool.handler({
      queries: [
        { id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization", dimensions: { InstanceId: "i-abc" } },
        { id: "expr", expression: "cpu * 2", label: "cpu_x2" },
      ],
      startTime: "1h",
    } as never);
    assert.equal(r.ok, true);
    const data = r.data as {
      command: string;
      startTime: string;
      endTime: string;
      periodSeconds: number;
      series: Array<{ id: string; label?: string; timestamps: string[]; values: number[]; statusCode?: string }>;
    };
    assert.equal(data.periodSeconds, 60); // 1h range -> 60s
    assert.equal(data.series.length, 2);
    assert.equal(data.series[0].id, "cpu");
    assert.equal(data.series[0].label, "CPUUtilization");
    assert.deepEqual(data.series[0].values, [42.5, 38.1, 35.7]);
    assert.equal(data.series[0].statusCode, "Complete");
    assert.equal(data.series[1].id, "expr");
  });

  it("echoes each query's effective period (explicit per-query period, not just the top-level auto-pick)", async () => {
    // cpu carries an explicit period that differs from the 1h auto-pick (60s);
    // expr is an expression with no period. The fake returns series ids cpu+expr.
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_success";
    const r = await tool.handler({
      queries: [
        { id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization", period: 300 },
        { id: "expr", expression: "cpu * 2", label: "cpu_x2" },
      ],
      startTime: "1h",
    } as never);
    assert.equal(r.ok, true);
    const data = r.data as { periodSeconds: number; series: Array<{ id: string; period?: number }> };
    assert.equal(data.periodSeconds, 60); // top-level stays the auto-pick
    assert.equal(data.series[0].id, "cpu");
    assert.equal(data.series[0].period, 300); // explicit period echoed, not the 60s auto-pick
    assert.equal(data.series[1].id, "expr");
    assert.equal(data.series[1].period, undefined); // expression, no period sent -> omitted
  });

  it("inherits the auto-picked period for a metric-stat query that omits one", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_success";
    const r = await tool.handler({
      queries: [
        { id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" },
        { id: "expr", expression: "cpu * 2", label: "cpu_x2" },
      ],
      startTime: "1h",
    } as never);
    assert.equal(r.ok, true);
    const data = r.data as { periodSeconds: number; series: Array<{ period?: number }> };
    assert.equal(data.series[0].period, data.periodSeconds); // metric-stat inherits the auto-pick (60s)
    assert.equal(data.series[1].period, undefined); // expression still omits
  });

  it("echoes an expression query's EXPLICIT period (not omitted, not the auto-pick)", async () => {
    // An expression query can carry a period -- buildMetricDataQueries sends it
    // as base.Period -- so the per-series period must reflect it. This is the
    // branch the other two tests miss: expression WITH a period (q?.period fires
    // for an expression query, distinct from expression-without-period which is
    // omitted). The fake returns series ids cpu+expr regardless of input.
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_success";
    const r = await tool.handler({
      queries: [
        { id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" },
        { id: "expr", expression: "cpu * 2", period: 300, label: "cpu_x2" },
      ],
      startTime: "1h",
    } as never);
    assert.equal(r.ok, true);
    const data = r.data as { periodSeconds: number; series: Array<{ id: string; period?: number }> };
    assert.equal(data.periodSeconds, 60); // top-level stays the 1h auto-pick
    const expr = data.series.find((s) => s.id === "expr");
    assert.equal(expr?.period, 300); // explicit period on the expression query is echoed, not omitted
    const cpu = data.series.find((s) => s.id === "cpu");
    assert.equal(cpu?.period, 60); // metric-stat without a period still inherits the auto-pick
  });

  it("returns empty series + empty values when no datapoints exist", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_empty";
    const r = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" }],
    } as never);
    assert.equal(r.ok, true);
    const data = r.data as { series: Array<{ values: number[] }>; messages?: unknown };
    assert.equal(data.series.length, 1);
    assert.deepEqual(data.series[0].values, []);
    // Empty Messages -> we omit the field entirely from the response.
    assert.equal(data.messages, undefined);
  });

  it("surfaces messages when CloudWatch reports PartialData", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_partial_data";
    const r = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" }],
    } as never);
    assert.equal(r.ok, true);
    const data = r.data as {
      series: Array<{ statusCode?: string }>;
      messages?: Array<{ code?: string; value?: string }>;
    };
    assert.equal(data.series[0].statusCode, "PartialData");
    assert.ok(data.messages, "messages should be present when CloudWatch returned warnings");
    assert.equal(data.messages?.[0]?.code, "MaxMetricsExceeded");
  });

  it("surfaces an error envelope on a ValidationError from CloudWatch", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_opaque_failure";
    const opaque = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" }],
    } as never);
    assert.equal(opaque.ok, false);
    // Absent, not an own key holding undefined -- the convention aws-cli.ts and
    // aws_logs_query follow. `r.suggestion === undefined` cannot tell them apart.
    assert.equal(Object.hasOwn(opaque, "suggestion"), false, "suggestion key must be absent");

    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_bad_metric";
    const r = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" }],
    } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /ValidationError/);
    // metrics.ts's single CLI-failure return forwards both new fields. A
    // ValidationError is the shape a model most often causes here (a bad
    // namespace, a missing member), and it takes parseAwsError's
    // parameter-schema branch rather than the IAM one.
    assert.equal(r.errorKind, "nonzero_exit");
    assert.equal(r.suggestion, "Check the operation parameters against the API schema.");
    // Carried structurally AND left in the message: toMcpResult does not
    // re-render `suggestion`, so removing it from `error` would drop the
    // remedy from what the model reads.
    assert.ok(
      (r.error ?? "").endsWith("\n\nSuggestion: Check the operation parameters against the API schema."),
      `error must still end with the suggestion sentence, got: ${r.error}`,
    );
  });

  it("forwards the auth-class kind with no suggestion beside it", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "call_no_creds";
    const r = await tool.handler({
      queries: [{ id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization" }],
      profile: "my-profile",
    } as never);
    assert.equal(r.ok, false);
    assert.equal(r.errorKind, "no_creds");
    // The auth branches build their own profile-aware remedy into `error`, so
    // parseAwsError never runs -- the two fields are independent.
    assert.equal(r.suggestion, undefined);
    assert.match(r.error ?? "", /No credentials found/);
  });

  it("sends MetricDataQueries via --cli-input-json with PascalCase keys", async () => {
    // Verify the wire shape: the agent's flat input gets transformed to the
    // nested PascalCase CloudWatch expects, and lands inside a single
    // --cli-input-json argv entry (no per-field flags that could leak shell-
    // metacharacters from values).
    const argvOut = join(tmpdir(), `metrics-argv-${process.pid}-${Date.now()}.json`);
    process.env.AWS_MCP_FAKE_SCENARIO = "metrics_echo_argv";
    process.env.AWS_MCP_FAKE_ARGV_OUT = argvOut;
    try {
      const r = await tool.handler({
        queries: [
          { id: "cpu", namespace: "AWS/EC2", metricName: "CPUUtilization", dimensions: { InstanceId: "i-abc" } },
        ],
        startTime: "1h",
      } as never);
      assert.equal(r.ok, true);

      const argv = JSON.parse(readFileSync(argvOut, "utf-8")) as string[];
      const jsonIdx = argv.indexOf("--cli-input-json");
      assert.notEqual(jsonIdx, -1, "expected --cli-input-json in argv");
      const payload = JSON.parse(argv[jsonIdx + 1]) as {
        MetricDataQueries: Array<{
          Id: string;
          MetricStat: {
            Metric: { Namespace: string; MetricName: string; Dimensions: Array<{ Name: string; Value: string }> };
            Period: number;
            Stat: string;
          };
        }>;
        StartTime: string;
        EndTime: string;
        ScanBy: string;
      };
      assert.equal(payload.MetricDataQueries.length, 1);
      assert.equal(payload.MetricDataQueries[0].Id, "cpu");
      assert.equal(payload.MetricDataQueries[0].MetricStat.Metric.Namespace, "AWS/EC2");
      assert.equal(payload.MetricDataQueries[0].MetricStat.Metric.MetricName, "CPUUtilization");
      assert.deepEqual(payload.MetricDataQueries[0].MetricStat.Metric.Dimensions, [
        { Name: "InstanceId", Value: "i-abc" },
      ]);
      assert.equal(payload.MetricDataQueries[0].MetricStat.Stat, "Average"); // default
      assert.equal(payload.MetricDataQueries[0].MetricStat.Period, 60); // auto-picked for 1h
      assert.equal(payload.ScanBy, "TimestampDescending"); // default
      // Times should be valid ISO 8601.
      assert.ok(!Number.isNaN(new Date(payload.StartTime).getTime()));
      assert.ok(!Number.isNaN(new Date(payload.EndTime).getTime()));
    } finally {
      try {
        unlinkSync(argvOut);
      } catch {
        // best-effort
      }
    }
  });
});
