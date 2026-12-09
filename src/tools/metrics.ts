import { z } from "zod";
import { runAwsCall } from "../aws-cli.js";
import { getProfile, getRegion } from "../session.js";
import { resolveTime } from "./logs.js";
import { extractNextToken } from "./paginate.js";
import type { Tool, ToolContext, ToolResult } from "./tool.js";

/**
 * aws_metrics_query wraps `cloudwatch get-metric-data`, the multi-metric /
 * expression-capable API (NOT the legacy `get-metric-statistics`, which is
 * single-metric and missing math expressions).
 *
 * The pain this solves: "average CPU on this Lambda over the last hour" is
 * a one-liner with CloudWatch but the raw MetricDataQueries JSON shape is
 * verbose and easy to get wrong. This tool takes flat-friendly inputs
 * (id, namespace, metricName, dimensions{}, statistic, optional period)
 * and shapes them into the PascalCase nested structure CloudWatch wants.
 *
 * Pairs with aws_logs_tail (the Logs counterpart) -- the metric side of
 * the same observability question the agent gets asked all the time.
 *
 * Response shape: this tool flat-promotes useful fields (series, periodSeconds,
 * startTime, endTime, profile, region, nextToken, hasMore) at the top level
 * INSTEAD of nesting under a {result: ...} envelope. That follows the
 * semantic-tool convention used by aws_resource_get / aws_resource_list /
 * aws_resource_status, not the thin CLI-proxy convention used by aws_call /
 * aws_paginate (which DO nest under `result`). Both shapes are intentional:
 * the proxy tools forward an opaque AWS response so wrapping in `result`
 * keeps the proxy boundary obvious, while the semantic tools shape a typed
 * response and flat-promote so callers can destructure without a step.
 * Don't "fix" this to add a `result` envelope -- it would be a SemVer-major
 * break and the semantic-tool sibling convention is the right one here.
 */

// Statistic vocabulary CloudWatch accepts on a MetricStat.Stat field: the
// simple stats below plus the extended stats documented at
// https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/Statistics-definitions.html
const SIMPLE_STATS = ["Average", "Sum", "Maximum", "Minimum", "SampleCount"] as const;
// Shorthand extended stats: "p99", "p99.9", "tm95", "tc90", "wm99", "ts90". The
// number is REQUIRED and is a percentage, so it is bounded to 0-100 in
// isValidStatistic -- a bare 'p' / 'tm' or 'p999' passes no shape CloudWatch
// accepts. Percentile rank (PR) has no shorthand at all; it only exists in the
// range form below.
//
// IQM (interquartile mean) takes NO numeric suffix; CloudWatch rejects
// 'iqm99' / 'iqm0.5' with a ValidationError, so it only matches the bare
// token 'iqm' (case-insensitive).
const EXTENDED_STAT_RE = /^(?:(p|tm|tc|wm|ts)(\d{1,3}(?:\.\d{1,3})?)|iqm)$/i;
// Range form: TM(10%:90%), TM(:95%), WM(150:1000), PR(:300), PR(10:200). Either
// bound may be omitted, not both; a bound with '%' is a percentage (0-100), one
// without is an absolute value. CloudWatch documents the prefix in upper case,
// so canonicalizeStatistic upper-cases the prefix and leaves the bounds as typed.
const RANGE_STAT_RE = /^(tm|tc|wm|ts|pr)\((\d+(?:\.\d+)?%?)?:(\d+(?:\.\d+)?%?)?\)$/i;

function isPercentBound(b: string | undefined): boolean {
  return b === undefined || !b.endsWith("%") || Number(b.slice(0, -1)) <= 100;
}

function isValidStatistic(s: string): boolean {
  // Case-fold the simple list so 'average', 'AVERAGE', 'Average' all pass --
  // the extended-stat regexes are already case-insensitive (/i), so a
  // case-sensitive simple list would reject 'average' while accepting 'p99'.
  const lower = s.toLowerCase();
  if (SIMPLE_STATS.some((stat) => stat.toLowerCase() === lower)) return true;
  const ext = s.match(EXTENDED_STAT_RE);
  if (ext) return ext[2] === undefined || Number(ext[2]) <= 100;
  const range = s.match(RANGE_STAT_RE);
  if (range) {
    if (range[2] === undefined && range[3] === undefined) return false;
    if (!isPercentBound(range[2]) || !isPercentBound(range[3])) return false;
    return rangeBoundsOrdered(range[2], range[3]);
  }
  return false;
}

/**
 * Both bounds present and of the same kind (both percentages or both absolute
 * values) must satisfy lower < upper: 'TM(90%:10%)' or 'TM(50%:50%)' names an
 * empty or inverted slice, a typo better caught here with a pointed message
 * than sent to CloudWatch. Mixed kinds cannot be compared locally, so they pass.
 */
function rangeBoundsOrdered(lower: string | undefined, upper: string | undefined): boolean {
  if (lower === undefined || upper === undefined) return true;
  if (lower.endsWith("%") !== upper.endsWith("%")) return true;
  return Number.parseFloat(lower) < Number.parseFloat(upper);
}

/**
 * Canonicalize a stat to the exact form CloudWatch's MetricStat.Stat field
 * expects. The wire format is case-sensitive on BOTH branches:
 *   - Simple stats want PascalCase: 'Average' is accepted, 'average' gets a
 *     ValidationError.
 *   - Extended stats want lowercase: 'p99' / 'tm95' are accepted, 'P99' /
 *     'Tm95' get a ValidationError.
 *   - Range-form stats keep the upper-case prefix CloudWatch documents
 *     ('TM(10%:90%)', 'PR(:300)'); only the prefix is folded, the bounds are
 *     sent as typed.
 * isValidStatistic accepts case-folded forms on both branches (the simple
 * list is folded explicitly, the extended-stat regex carries /i), so the
 * schema doesn't reject 'average' or 'P99' -- but we MUST canonicalize
 * before sending so the agent's mixed-case input doesn't bounce server-side.
 * The trailing `return s` is defense-in-depth for inputs that somehow reach
 * this function without passing isValidStatistic first.
 */
function canonicalizeStatistic(s: string): string {
  const lower = s.toLowerCase();
  for (const stat of SIMPLE_STATS) {
    if (stat.toLowerCase() === lower) return stat;
  }
  if (EXTENDED_STAT_RE.test(s)) return lower;
  if (RANGE_STAT_RE.test(s)) {
    const open = s.indexOf("(");
    return `${s.slice(0, open).toUpperCase()}${s.slice(open)}`;
  }
  return s;
}

// CloudWatch requires query Ids match /^[a-z][A-Za-z0-9_]*$/ and be unique
// within a request. Mirror the spec; the handler additionally checks for
// duplicates across the input list.
const QUERY_ID_RE = /^[a-z][A-Za-z0-9_]*$/;

// CloudWatch hard-caps GetMetricData at 500 queries per request. We cap
// lower so a malformed input doesn't burn the per-call latency budget
// before the API would reject it; 100 covers every realistic agent case.
const MAX_QUERIES = 100;

// CloudWatch's GetMetricData page ceiling: ~100,800 datapoints PER REQUEST
// (1,440 points/day over 70 days) -- not per query. `period` itself must be 1,
// 5, 10, 20 or 30 (high-resolution metrics only) or a positive multiple of 60 --
// the rule in the CLI model's MetricStat.Period documentation (isValidPeriod).
//
// The number is a PAGE size, not a reject threshold. `MaxDatapoints` (this
// tool's `maxDataPoints`) is "the maximum number of data points the request
// should return before paginating" (CLI model, cloudwatch 2010-08-01), and its
// default and ceiling are this same 100,800. So a request whose estimated
// datapoints exceed it -- per query, or summed across the batch -- is served
// page by page behind NextToken (this tool's nextToken / hasMore) whether or not
// the caller set maxDataPoints. It does NOT coarsen the period. Omitting
// maxDataPoints therefore behaves exactly like maxDataPoints: 100800; the one
// request still rejected locally is a maxDataPoints ABOVE the ceiling with an
// estimate above it too, since that value bounds nothing CloudWatch honours.
const CLOUDWATCH_MAX_DATAPOINTS = 100_800;

// High-resolution (StorageResolution=1) metrics also accept these sub-minute
// periods. CloudWatch additionally ties them to the StartTime's age (1s data is
// only kept for 3 hours, for one); that rule is deliberately NOT mirrored here --
// CloudWatch answers it itself.
const HIGH_RESOLUTION_PERIODS: readonly number[] = [1, 5, 10, 20, 30];

function isValidPeriod(period: number): boolean {
  return HIGH_RESOLUTION_PERIODS.includes(period) || (period > 0 && period % 60 === 0);
}

// Pick a sane period granularity scaled to the requested range so a wide
// window doesn't default to a needlessly fine resolution: minutes for a few
// hours, coarser steps as the range grows to days/weeks. The tiers exist to
// give a useful default shape (someone asking for 7 days almost never wants 1s
// points), NOT to defend against the datapoint cap: the last tier floors at
// 3600s, so any range beyond ~11.5 years crosses CLOUDWATCH_MAX_DATAPOINTS on
// the auto-pick alone. The handler therefore checks the auto-picked period too.
const PERIOD_3H_MS = 3 * 60 * 60 * 1000;
const PERIOD_24H_MS = 24 * 60 * 60 * 1000;
const PERIOD_15D_MS = 15 * 24 * 60 * 60 * 1000;

export function pickAutoPeriodSeconds(startMs: number, endMs: number): number {
  const rangeMs = Math.max(0, endMs - startMs);
  if (rangeMs <= PERIOD_3H_MS) return 60;
  if (rangeMs <= PERIOD_24H_MS) return 300;
  if (rangeMs <= PERIOD_15D_MS) return 900;
  return 3600;
}

// The window parser (`resolveTime`) and the relative-time vocab it extends now
// both live in logs.ts, beside `aws_logs_tail`'s `since` and `aws_logs_query`'s
// start/end. It moved out of this file when aws_logs_query needed the same
// parser: logs.ts importing it back from here would close a module cycle
// (logs -> metrics -> logs), and one-directional sharing is what the vocab
// already did. Re-exported because metrics.test.ts imports it from this module,
// and because the offset-mandatory rule it encodes was written for this tool.
export { resolveTime };

/** Per-query input from the MCP caller. PascalCase fields land in CloudWatch's
 * MetricDataQueries shape; we keep the wire schema camelCase to match every
 * other tool in this server. */
interface MetricsQueryInput {
  id: string;
  namespace?: string;
  metricName?: string;
  dimensions?: Record<string, string>;
  statistic?: string;
  period?: number;
  expression?: string;
  label?: string;
  returnData?: boolean;
  unit?: string;
}

interface CloudWatchMetricStat {
  Metric: {
    Namespace: string;
    MetricName: string;
    Dimensions?: Array<{ Name: string; Value: string }>;
  };
  Period: number;
  Stat: string;
  Unit?: string;
}

interface CloudWatchMetricDataQuery {
  Id: string;
  Label?: string;
  ReturnData?: boolean;
  MetricStat?: CloudWatchMetricStat;
  Expression?: string;
  Period?: number;
}

/**
 * Shape a list of flat MetricsQueryInput into CloudWatch's nested
 * MetricDataQueries array. Each query is one of two flavors:
 *   - metric-stat: requires namespace + metricName, optional dimensions,
 *     statistic (default Average), period (defaults to autoPeriod)
 *   - expression: requires expression, no metric-stat fields
 * Mixing the two on one query (both expression AND namespace) is rejected
 * by the caller-side validation, not here.
 */
export function buildMetricDataQueries(
  inputs: readonly MetricsQueryInput[],
  autoPeriod: number,
): CloudWatchMetricDataQuery[] {
  return inputs.map((q): CloudWatchMetricDataQuery => {
    const base: CloudWatchMetricDataQuery = { Id: q.id };
    if (q.label !== undefined) base.Label = q.label;
    if (q.returnData !== undefined) base.ReturnData = q.returnData;
    if (q.expression !== undefined) {
      base.Expression = q.expression;
      if (q.period !== undefined) base.Period = q.period;
      return base;
    }
    // metric-stat flavor: namespace + metricName guaranteed by the caller-
    // side guard. Defaults: Stat=Average, Period=autoPeriod. Treat an empty
    // dimensions map ({}) the same as no dimensions: Object.entries({}) is []
    // and [] is truthy, so a naive `dimensions ? ...` test would emit
    // `Dimensions: []`, which CloudWatch rejects with a ValidationError.
    const dimEntries = q.dimensions ? Object.entries(q.dimensions) : [];
    const stat: CloudWatchMetricStat = {
      Metric: {
        Namespace: q.namespace as string,
        MetricName: q.metricName as string,
        ...(dimEntries.length > 0 ? { Dimensions: dimEntries.map(([Name, Value]) => ({ Name, Value })) } : {}),
      },
      Period: q.period ?? autoPeriod,
      Stat: q.statistic !== undefined ? canonicalizeStatistic(q.statistic) : "Average",
    };
    if (q.unit !== undefined) stat.Unit = q.unit;
    base.MetricStat = stat;
    return base;
  });
}

interface CloudWatchMetricDataResult {
  Id?: string;
  Label?: string;
  Timestamps?: string[];
  Values?: number[];
  StatusCode?: string;
}

interface CloudWatchMetricDataResponse {
  MetricDataResults?: CloudWatchMetricDataResult[];
  Messages?: Array<{ Code?: string; Value?: string }>;
  NextToken?: string;
}

export const metricsTools: readonly Tool[] = [
  {
    name: "aws_metrics_query",
    description:
      "Query CloudWatch metrics via GetMetricData (the modern multi-metric / expression-capable API, not the legacy get-metric-statistics). Pass `queries` as a flat array of {id, namespace, metricName, dimensions?, statistic?, period?, expression?, label?}; the tool shapes them into MetricDataQueries for you. `startTime`/`endTime` accept relative shorthand ('15m', '1h', '1d', '1w'), 'now', or ISO 8601 WITH an explicit offset ('2026-05-16T10:00:00Z' / '...-04:00' -- an offset-less date-time is rejected rather than silently read in the host's local zone; a date-only '2026-05-16' is read as UTC midnight); endTime defaults to 'now'. Period is auto-picked from the time range when omitted (60s for <=3h, 300s for <=24h, 900s for <=15d, 3600s otherwise) to give a wide window a coarser default resolution; a request with more datapoints than one response holds (CloudWatch's ~100,800 page ceiling, the default for maxDataPoints) is paged, not rejected. Returns {series: [{id, label?, timestamps, values, period?, statusCode?}], messages?, periodSeconds, startTime, endTime, profile, region, nextToken, hasMore, command, commandArgv}; startTime/endTime are the RESOLVED absolute ISO 8601 window. Each series' `period` is the effective granularity for that query (its explicit period, or the auto-pick it inherited); it is omitted for an expression query that didn't set one. The top-level `periodSeconds` is always the auto-pick. Each call fetches ONE page: when CloudWatch has more (past maxDataPoints, or a large SEARCH expression), `hasMore` is true and `nextToken` carries the resume cursor -- call again with the same queries, `nextToken`, AND the echoed absolute `startTime`/`endTime` to fetch the next page. Resent relative times ('1h', 'now') re-resolve against the clock and shift the window. Use for 'show me the CPU on this instance for the last hour', 'sum lambda invocations across these 3 functions', or expression-based 'p99 latency divided by average latency' lookups.",
    annotations: {
      title: "Query CloudWatch metrics (GetMetricData)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      queries: z
        .array(
          z.object({
            id: z
              .string()
              .regex(QUERY_ID_RE, "id must match /^[a-z][A-Za-z0-9_]*$/ (CloudWatch's MetricDataQuery.Id contract)"),
            namespace: z
              .string()
              .min(1)
              .optional()
              .describe("AWS metric namespace, e.g. 'AWS/Lambda', 'AWS/EC2'. Required unless `expression` is set."),
            metricName: z
              .string()
              .min(1)
              .optional()
              .describe("Metric name, e.g. 'Invocations', 'CPUUtilization'. Required unless `expression` is set."),
            dimensions: z
              .record(z.string(), z.string())
              .optional()
              .describe("Dimension Name -> Value map, e.g. {FunctionName: 'my-fn'}."),
            statistic: z
              .string()
              .optional()
              .describe(
                "Statistic: Average | Sum | Maximum | Minimum | SampleCount, an extended stat like 'p99', 'p99.9', 'tm95', 'iqm', or a range form like 'TM(10%:90%)' / 'PR(:300)'. Default 'Average'. Metric-stat queries only; rejected on an expression query.",
              ),
            period: z
              .number()
              .int()
              .positive()
              .optional()
              .describe(
                "Period in seconds: a positive multiple of 60, or 1, 5, 10, 20 or 30 for high-resolution metrics. Defaults to an auto-pick from the time range (60s/300s/900s/3600s).",
              ),
            expression: z
              .string()
              .min(1)
              .optional()
              .describe(
                "CloudWatch metric math expression, e.g. 'SUM([m1, m2])' or 'AVG(METRICS(\"AWS/Lambda\"))'. Mutually exclusive with namespace/metricName/dimensions. Validated server-side by CloudWatch; malformed values surface as a downstream ValidationError rather than a local rejection.",
              ),
            label: z.string().optional().describe("Human-readable label for the series in the response."),
            returnData: z
              .boolean()
              .optional()
              .describe(
                "Set false to compute this query but not return its data (useful for intermediate values in expressions). Default true.",
              ),
            unit: z
              .string()
              .optional()
              .describe(
                "Restrict to a specific Unit (e.g. 'Seconds', 'Bytes'). Default: no filter. Metric-stat queries only; rejected on an expression query. Validated server-side by CloudWatch; malformed values surface as a downstream ValidationError rather than a local rejection.",
              ),
          }),
        )
        .min(1)
        .max(MAX_QUERIES)
        .describe(`1-${MAX_QUERIES} queries. Each is either a metric-stat (namespace + metricName) or an expression.`),
      startTime: z
        .string()
        .optional()
        .describe(
          "Relative shorthand ('15m', '1h', '1d', '1w'), 'now', or an ISO 8601 timestamp with an explicit offset ('2026-05-16T10:00:00Z', '2026-05-16T10:00:00-04:00'). A date-only '2026-05-16' is read as UTC midnight; an offset-less date-time is rejected (it would resolve in the server host's local zone). A bare number like '5' is rejected -- write '5m'. Default '1h' (one hour ago).",
        ),
      endTime: z
        .string()
        .optional()
        .describe(
          "Same forms as startTime: relative shorthand, 'now', or ISO 8601 with an explicit offset. Default 'now'.",
        ),
      scanBy: z
        .enum(["TimestampAscending", "TimestampDescending"])
        .optional()
        .describe("Sort order for returned datapoints. Default 'TimestampDescending' (matches CloudWatch's default)."),
      maxDataPoints: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Page size: the most datapoints one response returns before CloudWatch paginates (default and ceiling ~100,800). It does NOT coarsen the period -- the remainder comes back behind `nextToken` / `hasMore: true`; widen `period` for a coarser series. Omitting it is the same as setting the ceiling: a wide range or large batch is paged either way. A value ABOVE the ceiling bounds nothing, so a request whose estimate also exceeds the ceiling is rejected. Forwarded as CloudWatch's MaxDatapoints (single 'p') field; the camelCase schema name follows this server's convention.",
        ),
      nextToken: z
        .string()
        .optional()
        .describe(
          "Resume cursor from a previous call's `nextToken`. Omit for the first page. Forwarded as CloudWatch's NextToken; only meaningful when a prior call returned `hasMore: true`.",
        ),
      profile: z.string().optional().describe("Override session profile for this call."),
      region: z.string().optional().describe("Override session region for this call."),
      timeoutMs: z.number().int().positive().optional().describe("Timeout in milliseconds. Default 60000 (60s)."),
    }),
    handler: async (input: unknown, ctx?: ToolContext): Promise<ToolResult> => {
      const i = input as {
        queries: MetricsQueryInput[];
        startTime?: string;
        endTime?: string;
        scanBy?: "TimestampAscending" | "TimestampDescending";
        maxDataPoints?: number;
        nextToken?: string;
        profile?: string;
        region?: string;
        timeoutMs?: number;
      };

      // Cross-field validation that zod can't express cleanly: per-query
      // "exactly one of (namespace+metricName) or expression" + statistic
      // shape check + id-uniqueness across the batch.
      const seenIds = new Map<string, number>();
      for (let qi = 0; qi < i.queries.length; qi++) {
        const q = i.queries[qi];
        const firstIdx = seenIds.get(q.id);
        if (firstIdx !== undefined) {
          return {
            ok: false,
            error: `Duplicate query id '${q.id}' at queries[${qi}]; first seen at queries[${firstIdx}]. Each MetricDataQuery.Id must be unique in a batch.`,
          };
        }
        seenIds.set(q.id, qi);

        // statistic and unit are MetricStat members too: on an expression query
        // buildMetricDataQueries has nowhere to put them, so they would be dropped
        // without a word. Counting them here turns that into a rejection.
        const hasMetricStat =
          q.namespace !== undefined ||
          q.metricName !== undefined ||
          q.dimensions !== undefined ||
          q.statistic !== undefined ||
          q.unit !== undefined;
        const hasExpression = q.expression !== undefined;
        if (hasMetricStat && hasExpression) {
          return {
            ok: false,
            error: `Query '${q.id}' mixes metric-stat fields (namespace/metricName/dimensions/statistic/unit) with 'expression'. Pick one shape per query -- an expression's statistic comes from the metric-stat queries it references.`,
          };
        }
        if (!hasMetricStat && !hasExpression) {
          return {
            ok: false,
            error: `Query '${q.id}' has neither metric-stat (namespace+metricName) nor 'expression'. One is required.`,
          };
        }
        if (hasMetricStat && (q.namespace === undefined || q.metricName === undefined)) {
          return {
            ok: false,
            error: `Query '${q.id}' must include BOTH 'namespace' and 'metricName' (or use 'expression' instead).`,
          };
        }
        if (q.statistic !== undefined && !isValidStatistic(q.statistic)) {
          const range = q.statistic.match(RANGE_STAT_RE);
          if (
            range &&
            isPercentBound(range[2]) &&
            isPercentBound(range[3]) &&
            !rangeBoundsOrdered(range[2], range[3])
          ) {
            return {
              ok: false,
              error: `Query '${q.id}' has invalid statistic '${q.statistic}': the lower bound (${range[2]}) must be less than the upper bound (${range[3]}), e.g. TM(10%:90%).`,
            };
          }
          return {
            ok: false,
            error: `Query '${q.id}' has invalid statistic '${q.statistic}'. Use Average | Sum | Maximum | Minimum | SampleCount, an extended stat with a 0-100 percentage like p99 / p99.9 / tm95 (or iqm), or a range form like TM(10%:90%) / PR(:300).`,
          };
        }
      }

      const now = Date.now();
      const startStr = i.startTime ?? "1h";
      const endStr = i.endTime ?? "now";
      const startDate = resolveTime(startStr, now);
      const endDate = resolveTime(endStr, now);
      if (!startDate) {
        return {
          ok: false,
          error: `Invalid startTime '${startStr}'. Use relative shorthand ('15m', '1h', '1d', '1w'), 'now', or ISO 8601 WITH an explicit offset ('2026-05-16T10:00:00Z', '2026-05-16T10:00:00-04:00'); a date-only '2026-05-16' is read as UTC midnight. An offset-less date-time is rejected because it would be read in the host's local zone, and a bare number is rejected because Date reads it as a date, not a duration -- write '5m', not '5'.`,
        };
      }
      if (!endDate) {
        return {
          ok: false,
          error: `Invalid endTime '${endStr}'. Use 'now', relative shorthand ('15m', '1h', '1d', '1w'), or ISO 8601 WITH an explicit offset ('2026-05-16T10:00:00Z', '2026-05-16T10:00:00-04:00'); a date-only '2026-05-16' is read as UTC midnight. An offset-less date-time and a bare number are both rejected -- see startTime.`,
        };
      }
      if (endDate.getTime() <= startDate.getTime()) {
        return {
          ok: false,
          error: `endTime (${endDate.toISOString()}) must be after startTime (${startDate.toISOString()}).`,
        };
      }

      // Validate each period's shape, and the datapoint volume against the page
      // ceiling. `callerCap` is the page size CloudWatch will use (see the note
      // on CLOUDWATCH_MAX_DATAPOINTS): the caller's maxDataPoints, or the
      // ceiling itself when unset, since that is CloudWatch's default. No more
      // than that many points come back in one response and the rest is paged,
      // so the estimate is clamped to it on BOTH arms -- per query and the batch
      // aggregate (the ceiling is per REQUEST). Only a maxDataPoints above the
      // ceiling leaves the clamped estimate over it, and that request bounces
      // here. The auto-picked period is checked like an explicit one (it floors
      // at 3600s, so it is not safe by construction for very wide ranges).
      const rangeSeconds = (endDate.getTime() - startDate.getTime()) / 1000;
      const periodSeconds = pickAutoPeriodSeconds(startDate.getTime(), endDate.getTime());
      const callerCap = i.maxDataPoints ?? CLOUDWATCH_MAX_DATAPOINTS;
      // Only reachable with a maxDataPoints above the ceiling (see callerCap).
      const overCapHint = ` maxDataPoints (${i.maxDataPoints}) is itself above the cap, so it does not bound this request below it: lower it to at most ${CLOUDWATCH_MAX_DATAPOINTS}, or omit it, and CloudWatch pages the response (resume with nextToken).`;
      let totalDatapoints = 0;
      for (const q of i.queries) {
        if (q.period !== undefined && !isValidPeriod(q.period)) {
          return {
            ok: false,
            error: `Query '${q.id}' has invalid period ${q.period}. CloudWatch requires period to be a positive multiple of 60 (seconds), or 1, 5, 10, 20 or 30 for a high-resolution metric.`,
          };
        }
        // returnData:false computes an intermediate value for an expression
        // without returning a series, so it costs nothing against the cap.
        if (q.returnData === false) continue;
        const effectivePeriod = q.period ?? periodSeconds;
        const datapoints = Math.ceil(rangeSeconds / effectivePeriod);
        if (Math.min(datapoints, callerCap) > CLOUDWATCH_MAX_DATAPOINTS) {
          const periodPhrase =
            q.period !== undefined ? `period ${q.period}s` : `the auto-picked period ${effectivePeriod}s`;
          return {
            ok: false,
            error: `Query '${q.id}' with ${periodPhrase} over the requested range (${startDate.toISOString()} to ${endDate.toISOString()}) would request ${datapoints} datapoints, exceeding CloudWatch's per-request cap of ${CLOUDWATCH_MAX_DATAPOINTS}. Widen the period or narrow the time range.${overCapHint}`,
          };
        }
        totalDatapoints += datapoints;
      }
      if (Math.min(totalDatapoints, callerCap) > CLOUDWATCH_MAX_DATAPOINTS) {
        return {
          ok: false,
          error: `These ${i.queries.length} queries would request ${totalDatapoints} datapoints in a single GetMetricData call over the requested range (${startDate.toISOString()} to ${endDate.toISOString()}), exceeding CloudWatch's per-request cap of ${CLOUDWATCH_MAX_DATAPOINTS}. The cap applies to the whole request, not to each query. Widen the periods, narrow the time range, or split the queries across calls.${overCapHint}`,
        };
      }

      const metricDataQueries = buildMetricDataQueries(i.queries, periodSeconds);

      const params: Record<string, unknown> = {
        MetricDataQueries: metricDataQueries,
        StartTime: startDate.toISOString(),
        EndTime: endDate.toISOString(),
        ScanBy: i.scanBy ?? "TimestampDescending",
      };
      if (i.maxDataPoints !== undefined) params.MaxDatapoints = i.maxDataPoints;
      if (i.nextToken !== undefined) params.NextToken = i.nextToken;

      // Mirror runAwsCall's resolution so the response echoes back the
      // EFFECTIVE profile/region the CLI was invoked with -- not the user's
      // raw input (which may be undefined). Same fallback chain as
      // runAwsCall in aws-cli.ts (opts override -> session -> env -> default).
      const effectiveProfile = i.profile ?? getProfile();
      const effectiveRegion = i.region ?? getRegion();

      // --no-paginate, always: GetMetricData is a paginated operation in the CLI
      // model (limit_key MaxDatapoints, token NextToken), so with neither member
      // in the payload the CLI drains every page itself -- measured on aws-cli
      // 2.34.3 against a loopback stub: three requests, no NextToken on stdout,
      // and one query's data split into three MetricDataResults entries sharing
      // its Id. With the flag the CLI sends one request and prints the page as
      // CloudWatch returned it, NextToken included, so nextToken / hasMore mean
      // the same thing on every call. A fixed literal, so not a paramfile concern.
      const result = await runAwsCall({
        service: "cloudwatch",
        operation: "get-metric-data",
        profile: i.profile,
        region: i.region,
        timeoutMs: i.timeoutMs,
        outputFormat: "json",
        params,
        extraFlags: ["--no-paginate"],
        // A client cancel kills the call instead of letting it run to timeoutMs.
        signal: ctx?.signal,
      });

      if (!result.ok) {
        // `||`, not `??`: an empty-string rawStderr is not nullish, so `??`
        // would hand back "" instead of falling back to stdout. Conditional
        // spread so `suggestion` is absent rather than explicitly undefined,
        // matching how aws-cli.ts builds the field.
        return {
          ok: false,
          error: result.error,
          errorKind: result.kind,
          ...(result.suggestion !== undefined ? { suggestion: result.suggestion } : {}),
          rawBody: result.rawStderr || result.rawStdout,
        };
      }

      const raw = (result.data ?? {}) as CloudWatchMetricDataResponse;
      // Echo each series' EFFECTIVE period by mapping it back to its input
      // query. The top-level `periodSeconds` only reflects the auto-pick; a
      // query that supplies its own `period` uses that instead, and without a
      // per-series period the caller can't tell the real granularity apart
      // from the auto-pick. Metric-stat queries without an explicit period
      // inherit the auto-pick; expression queries without one let CloudWatch
      // decide, so we emit nothing rather than a value that was never sent.
      const queryById = new Map(i.queries.map((q) => [q.id, q]));
      const series = (raw.MetricDataResults ?? []).map((r) => {
        // queryById.get(r.Id ?? '') silently resolves to undefined when r.Id is
        // absent, so effectivePeriod is also undefined and the `period` field is
        // omitted from that series entry. CloudWatch always echoes the Id field
        // in practice, so this case should not arise in production; the
        // fallthrough is intentional defense-in-depth rather than a silent bug.
        const q = queryById.get(r.Id ?? "");
        const effectivePeriod = q?.period ?? (q && q.expression === undefined ? periodSeconds : undefined);
        return {
          id: r.Id ?? "",
          ...(r.Label !== undefined ? { label: r.Label } : {}),
          timestamps: r.Timestamps ?? [],
          values: r.Values ?? [],
          ...(effectivePeriod !== undefined ? { period: effectivePeriod } : {}),
          ...(r.StatusCode !== undefined ? { statusCode: r.StatusCode } : {}),
        };
      });
      const messages = raw.Messages?.filter((m) => m.Code || m.Value).map((m) => ({
        code: m.Code,
        value: m.Value,
      }));
      const nextToken = extractNextToken(raw);

      return {
        ok: true,
        data: {
          command: result.command,
          commandArgv: result.commandArgv,
          profile: effectiveProfile,
          region: effectiveRegion,
          startTime: startDate.toISOString(),
          endTime: endDate.toISOString(),
          periodSeconds,
          series,
          nextToken,
          hasMore: nextToken !== null,
          ...(messages && messages.length > 0 ? { messages } : {}),
        },
      };
    },
  },
];
