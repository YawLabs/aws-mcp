import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { _resetSession } from "../session.js";
import { iamSimulateTools, parseSimulationResults } from "./iam-simulate.js";

const tool = iamSimulateTools.find((t) => t.name === "aws_iam_simulate");
if (!tool) throw new Error("iamSimulateTools missing aws_iam_simulate");

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_AWS = join(__dirname, "..", "testing", "fake-aws.js");

// What EvalResourceName carries since IAM's 2026-07-30 change for any action
// that has an ARN format: an ARN TEMPLATE, not a resource anyone asked about.
// The ${...} are IAM's own placeholders inside a plain string -- nothing here is
// JS interpolation.
// biome-ignore lint/suspicious/noTemplateCurlyInString: IAM's own ARN template in a plain string, not JS interpolation
const ARN_TEMPLATE = "arn:${Partition}:s3:::${BucketName}/${KeyName}";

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
});

describe("aws_iam_simulate schema", () => {
  it("accepts a minimal valid input", () => {
    const r = tool.inputSchema.safeParse({
      principalArn: "arn:aws:iam::123456789012:user/jeff",
      actions: ["lambda:CreateFunction"],
    });
    assert.equal(r.success, true);
  });

  it("rejects empty actions", () => {
    const r = tool.inputSchema.safeParse({
      principalArn: "arn:aws:iam::123456789012:user/jeff",
      actions: [],
    });
    assert.equal(r.success, false);
  });

  it("rejects more than 50 actions", () => {
    const actions = Array.from({ length: 51 }, (_, i) => `s3:Action${i}`);
    const r = tool.inputSchema.safeParse({ principalArn: "arn:aws:iam::123456789012:user/x", actions });
    assert.equal(r.success, false);
  });

  it("rejects an unsupported contextKeyType", () => {
    const r = tool.inputSchema.safeParse({
      principalArn: "arn:aws:iam::123456789012:user/x",
      actions: ["s3:GetObject"],
      contextEntries: [{ contextKeyName: "k", contextKeyType: "garbage", contextKeyValues: ["v"] }],
    });
    assert.equal(r.success, false);
  });
});

describe("aws_iam_simulate handler validation", () => {
  it("rejects a non-ARN principal", async () => {
    const r = await tool.handler({ principalArn: "not-an-arn", actions: ["s3:GetObject"] } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /principalArn/);
  });

  it("rejects an ARN with a wrong-length account ID (AWS account IDs are 12 digits)", async () => {
    // The pre-tightening regex matched [0-9]{0,32}, so 3-digit "accounts"
    // passed schema-shape validation only to fail server-side with a less
    // actionable error. Tightening to exactly-12-or-empty produces a clear
    // upfront rejection.
    const r = await tool.handler({
      principalArn: "arn:aws:iam::123:user/jeff",
      actions: ["s3:GetObject"],
    } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /principalArn/);
  });

  it("accepts an ARN with an empty account segment (AWS-managed global resources)", async () => {
    // Some global-service ARNs legitimately have an empty account segment.
    // The new regex permits empty OR exactly 12 digits; this pins the
    // empty-case allowlist so a future tightening that requires non-empty
    // gets caught here. We expect this to PASS the principalArn check; it
    // may still fail downstream on a CLI call, but the validation step
    // returning a principalArn error would be wrong.
    const r = await tool.handler({
      principalArn: "arn:aws:iam:::role/some-global-role",
      actions: ["s3:GetObject"],
    } as never);
    // We only care that the principalArn check itself does NOT fire. The
    // call may still error on action / CLI, so just assert the error (if
    // any) doesn't mention principalArn.
    if (!r.ok) {
      assert.doesNotMatch(r.error ?? "", /Invalid principalArn/);
    }
  });

  it("rejects an ARN missing the service segment", async () => {
    // pre-tightening regex accepted [a-z0-9-]{0,32} for service, so an ARN
    // with an empty service ('arn:aws::us-east-1:123:resource') slipped
    // through. Service is required by the AWS spec.
    const r = await tool.handler({
      principalArn: "arn:aws::us-east-1:123456789012:user/jeff",
      actions: ["s3:GetObject"],
    } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /principalArn/);
  });

  it("rejects malformed action shapes", async () => {
    const r = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:user/x",
      actions: ["no-colon-here"],
    } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /Invalid action/);
    // NEGATIVE contract: this guard returns before runAwsCall, so nothing
    // classified the failure. An ABSENT errorKind means "unclassified" --
    // never "nonzero_exit", and never a manufactured "bad_input".
    assert.equal(r.errorKind, undefined);
    assert.equal(r.suggestion, undefined);
  });

  it("accepts the '?' wildcard and a non-lowercase service prefix in actions", async () => {
    // IAM action names are case-insensitive and its policy grammar has two
    // wildcards, '*' and '?'. The old ACTION_RE refused 'S3:GetObject' and
    // 's3:Get?bject' as "Invalid action" before IAM ever saw them.
    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_advisory_and_filter";
    for (const action of ["S3:GetObject", "s3:Get?bject", "IAM:List*"]) {
      const r = await tool.handler({
        principalArn: "arn:aws:iam::123456789012:user/x",
        actions: [action],
      } as never);
      assert.equal(r.ok, true, `${action}: ${r.error}`);
    }
  });

  it("offers an example principalArn that its own check accepts", async () => {
    // The invalid-principalArn error used to suggest 'arn:aws:iam::123:user/jeff',
    // which the same 12-digit-account check rejects. Feed the example back in.
    const r = await tool.handler({ principalArn: "not-an-arn", actions: ["s3:GetObject"] } as never);
    assert.equal(r.ok, false);
    const example = /e\.g\. '([^']+)'/.exec(r.error ?? "")?.[1];
    assert.ok(example, `the error should carry an example ARN, got: ${r.error}`);
    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_advisory_and_filter";
    const again = await tool.handler({ principalArn: example, actions: ["s3:GetObject"] } as never);
    assert.doesNotMatch(again.error ?? "", /Invalid principalArn/);
  });

  it("rejects resources with a leading hyphen (shape check)", async () => {
    const r = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:user/x",
      actions: ["s3:GetObject"],
      resources: ["--evil"],
    } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /Invalid resource/);
  });
});

describe("aws_iam_simulate principalArn guard -- STS assumed-role sessions", () => {
  // aws_whoami reports arn:aws:sts::<account>:assumed-role/<role>/<session> for
  // every SSO and assume-role session, which makes it the ARN a model reaches
  // for first. ARN_RE accepts any service segment, so it used to sail through to
  // IAM, which rejects it: PolicySourceArn takes a user, group or role ARN only.
  // The tool does not rebuild the role ARN, because the session ARN drops the
  // role's PATH (SSO roles live under aws-reserved/sso.amazonaws.com/).
  it("rejects the session ARN and names the get-role lookup", async () => {
    const r = await tool.handler({
      principalArn: "arn:aws:sts::123456789012:assumed-role/AWSReservedSSO_Admin_abc/jeff@example.com",
      actions: ["s3:GetObject"],
    } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /assumed-role session ARN/);
    assert.match(r.error ?? "", /get-role/);
    // The role NAME has to be echoed, or the caller can't run the lookup.
    assert.match(r.error ?? "", /AWSReservedSSO_Admin_abc/);
    // NEGATIVE contract, and the no-spawn proof: this returns before runAwsCall,
    // so nothing classified the failure. With AWS_MCP_FAKE_SCENARIO unset (the
    // afterEach clears it), a spawn would reach fake-aws's default branch, exit
    // 2, and come back errorKind "nonzero_exit".
    assert.equal(r.errorKind, undefined);
    assert.equal(r.suggestion, undefined);
  });

  it("rejects it in every partition", async () => {
    const r = await tool.handler({
      principalArn: "arn:aws-cn:sts::123456789012:assumed-role/Admin/session-1",
      actions: ["s3:GetObject"],
    } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /assumed-role session ARN/);
    assert.match(r.error ?? "", /RoleName: 'Admin'/);
  });

  it("does not fire on an IAM role ARN whose PATH contains the same words", async () => {
    // Both of these are valid PolicySourceArns: an SSO role's real IAM ARN, and
    // a role deliberately pathed 'assumed-role/'. Guarding on the words rather
    // than on the sts: service segment would reject the exact ARN the error
    // above tells the caller to pass.
    for (const principalArn of [
      "arn:aws:iam::123456789012:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_Admin_abc",
      "arn:aws:iam::123456789012:role/assumed-role/x",
    ]) {
      const r = await tool.handler({ principalArn, actions: ["s3:GetObject"] } as never);
      // The call may still fail downstream (no scenario is set, so the fake
      // exits 2); only the guard itself is under test.
      if (!r.ok) assert.doesNotMatch(r.error ?? "", /assumed-role session ARN/);
    }
  });
});

describe("parseSimulationResults", () => {
  it("returns empty array for non-array input", () => {
    assert.deepEqual(parseSimulationResults(null), []);
    assert.deepEqual(parseSimulationResults(undefined), []);
    assert.deepEqual(parseSimulationResults("string"), []);
  });

  it("flattens SourcePolicyId from MatchedStatements", () => {
    const out = parseSimulationResults([
      {
        EvalActionName: "s3:GetObject",
        EvalResourceName: "arn:aws:s3:::my-bucket/*",
        EvalDecision: "allowed",
        MatchedStatements: [
          { SourcePolicyId: "ReadOnly", SourcePolicyType: "IAM Policy" },
          { SourcePolicyId: "ExtraAccess", SourcePolicyType: "IAM Policy" },
        ],
      },
    ]);
    assert.equal(out.length, 1);
    assert.deepEqual(out[0].matchedStatementIds, ["ReadOnly", "ExtraAccess"]);
  });

  it("surfaces missingContextValues only when non-empty", () => {
    const withCtx = parseSimulationResults([
      {
        EvalActionName: "a",
        EvalResourceName: "*",
        EvalDecision: "allowed",
        MissingContextValues: ["aws:RequestTag/X"],
      },
    ]);
    assert.deepEqual(withCtx[0].missingContextValues, ["aws:RequestTag/X"]);

    const withoutCtx = parseSimulationResults([
      { EvalActionName: "a", EvalResourceName: "*", EvalDecision: "allowed", MissingContextValues: [] },
    ]);
    assert.equal(withoutCtx[0].missingContextValues, undefined);
  });

  it("maps OrganizationsDecisionDetail.AllowedByOrganizations", () => {
    const out = parseSimulationResults([
      {
        EvalActionName: "a",
        EvalResourceName: "*",
        EvalDecision: "allowed",
        OrganizationsDecisionDetail: { AllowedByOrganizations: true },
      },
      {
        EvalActionName: "b",
        EvalResourceName: "*",
        EvalDecision: "explicitDeny",
        OrganizationsDecisionDetail: { AllowedByOrganizations: false },
      },
    ]);
    assert.equal(out[0].organizationsDecision, "allowed");
    assert.equal(out[1].organizationsDecision, "denied");
  });

  it("maps PermissionsBoundaryDecisionDetail.AllowedByPermissionsBoundary", () => {
    const out = parseSimulationResults([
      {
        EvalActionName: "a",
        EvalResourceName: "*",
        EvalDecision: "explicitDeny",
        PermissionsBoundaryDecisionDetail: { AllowedByPermissionsBoundary: false },
      },
    ]);
    assert.equal(out[0].permissionsBoundaryDecision, "denied");
  });

  it("falls back to '*' resource and 'unknown' decision on malformed entries", () => {
    const out = parseSimulationResults([{ EvalActionName: "a" }]);
    assert.equal(out[0].resource, "*");
    assert.equal(out[0].decision, "unknown");
  });
});

describe("parseSimulationResults -- per-resource results (2026-07-30 shape)", () => {
  // Since 2026-07-30 IAM returns ONE EvaluationResult per action whose
  // EvalDecision is the most restrictive answer across every resource and whose
  // EvalResourceName is an ARN TEMPLATE. The per-resource answers live only in
  // ResourceSpecificResults. Reading just the top level collapsed 'can X do
  // these actions to these three buckets' into one row per action that said
  // deny for all three and named none of them.
  it("expands one row per resource, each with its own decision, ids and missing keys", () => {
    const out = parseSimulationResults([
      {
        EvalActionName: "s3:GetObject",
        EvalResourceName: ARN_TEMPLATE,
        EvalDecision: "explicitDeny",
        // The parent's ids are the UNION across resources, which is exactly what
        // must not be copied onto a row.
        MatchedStatements: [
          { SourcePolicyId: "AllowA", SourcePolicyType: "IAM Policy" },
          { SourcePolicyId: "DenyB", SourcePolicyType: "IAM Policy" },
        ],
        MissingContextValues: ["aws:RequestTag/Project"],
        ResourceSpecificResults: [
          {
            EvalResourceName: "arn:aws:s3:::probe-a/k",
            EvalResourceDecision: "allowed",
            MatchedStatements: [{ SourcePolicyId: "AllowA", SourcePolicyType: "IAM Policy" }],
            MissingContextValues: [],
          },
          {
            EvalResourceName: "arn:aws:s3:::probe-b/k",
            EvalResourceDecision: "explicitDeny",
            MatchedStatements: [{ SourcePolicyId: "DenyB", SourcePolicyType: "IAM Policy" }],
            MissingContextValues: ["aws:RequestTag/Project"],
          },
        ],
      },
    ]);
    assert.equal(out.length, 2);
    assert.deepEqual(
      out.map((r) => r.resource),
      ["arn:aws:s3:::probe-a/k", "arn:aws:s3:::probe-b/k"],
    );
    for (const r of out) assert.doesNotMatch(r.resource, /\$\{/, "no row may carry IAM's ARN template");
    assert.equal(out[0].decision, "allowed");
    assert.equal(out[1].decision, "explicitDeny");
    assert.deepEqual(out[0].matchedStatementIds, ["AllowA"]);
    assert.deepEqual(out[1].matchedStatementIds, ["DenyB"]);
    assert.equal(out[0].missingContextValues, undefined);
    assert.deepEqual(out[1].missingContextValues, ["aws:RequestTag/Project"]);
  });

  it("reads a result whose per-resource entry mirrors its top level identically", () => {
    // SYNTHETIC: nobody here has observed the real pre-2026-07-30 response. The
    // API reference says that shape returned one result per resource, each
    // carrying the same aggregate decision, with the resource repeated in
    // ResourceSpecificResults. The point of the test is that reading RSR is safe
    // in that shape too -- one code path, no version sniffing.
    const er = {
      EvalActionName: "s3:GetObject",
      EvalResourceName: "arn:aws:s3:::probe-a/k",
      EvalDecision: "allowed",
      MatchedStatements: [{ SourcePolicyId: "AllowA", SourcePolicyType: "IAM Policy" }],
      MissingContextValues: [],
    };
    const expanded = parseSimulationResults([
      {
        ...er,
        ResourceSpecificResults: [
          {
            EvalResourceName: "arn:aws:s3:::probe-a/k",
            EvalResourceDecision: "allowed",
            MatchedStatements: [{ SourcePolicyId: "AllowA", SourcePolicyType: "IAM Policy" }],
            MissingContextValues: [],
          },
        ],
      },
    ]);
    assert.deepEqual(expanded, parseSimulationResults([er]));
  });

  it("never lets a malformed ResourceSpecificResults drop the action", () => {
    // An entry with no usable EvalResourceName can't be attributed to a
    // resource. Skipping every one of them must leave the action's own answer
    // standing, not an empty results array.
    const out = parseSimulationResults([
      {
        EvalActionName: "s3:GetObject",
        EvalResourceName: "arn:aws:s3:::b/k",
        EvalDecision: "allowed",
        ResourceSpecificResults: [null, 42, { EvalResourceDecision: "allowed" }, { EvalResourceName: "" }],
      },
    ]);
    assert.equal(out.length, 1);
    assert.equal(out[0].resource, "arn:aws:s3:::b/k");
    assert.equal(out[0].decision, "allowed");
  });

  it("reports an entry with no EvalResourceDecision as unknown", () => {
    const out = parseSimulationResults([
      { EvalActionName: "a", EvalDecision: "allowed", ResourceSpecificResults: [{ EvalResourceName: "arn:x" }] },
    ]);
    assert.equal(out.length, 1);
    assert.equal(out[0].resource, "arn:x");
    assert.equal(out[0].decision, "unknown");
  });

  it("carries the action-level Organizations verdict onto rows, except an allowed one", () => {
    // AWS reports OrganizationsDecisionDetail per ACTION. An SCP deny cannot
    // coexist with an allow, so the allowed row reads "allowed" and only the
    // non-allowed row inherits the action's aggregate deny.
    const mixed = parseSimulationResults([
      {
        EvalActionName: "ec2:RunInstances",
        EvalResourceName: ARN_TEMPLATE,
        EvalDecision: "explicitDeny",
        OrganizationsDecisionDetail: { AllowedByOrganizations: false },
        ResourceSpecificResults: [
          { EvalResourceName: "arn:a", EvalResourceDecision: "allowed" },
          { EvalResourceName: "arn:b", EvalResourceDecision: "explicitDeny" },
        ],
      },
    ]);
    assert.equal(mixed[0].organizationsDecision, "allowed");
    assert.equal(mixed[1].organizationsDecision, "denied");

    const allAllowed = parseSimulationResults([
      {
        EvalActionName: "ec2:RunInstances",
        EvalResourceName: ARN_TEMPLATE,
        EvalDecision: "allowed",
        OrganizationsDecisionDetail: { AllowedByOrganizations: true },
        ResourceSpecificResults: [
          { EvalResourceName: "arn:a", EvalResourceDecision: "allowed" },
          { EvalResourceName: "arn:b", EvalResourceDecision: "implicitDeny" },
        ],
      },
    ]);
    assert.equal(allAllowed[0].organizationsDecision, "allowed");
    assert.equal(allAllowed[1].organizationsDecision, "allowed");
  });

  it("prefers an entry's own decision details over the action-level ones", () => {
    // ResourceSpecificResult has its own PermissionsBoundaryDecisionDetail in the
    // model aws-cli 2.34.3 bundles. It has no OrganizationsDecisionDetail there,
    // and 2.34.3 silently drops one if AWS sends it -- but the API reference
    // points at RSR for per-resource Organizations detail, so a future CLI model
    // will render it. Preferring the entry's own value is forward-compatible.
    const out = parseSimulationResults([
      {
        EvalActionName: "s3:GetObject",
        EvalResourceName: ARN_TEMPLATE,
        EvalDecision: "implicitDeny",
        PermissionsBoundaryDecisionDetail: { AllowedByPermissionsBoundary: false },
        OrganizationsDecisionDetail: { AllowedByOrganizations: false },
        ResourceSpecificResults: [
          {
            EvalResourceName: "arn:a",
            EvalResourceDecision: "implicitDeny",
            PermissionsBoundaryDecisionDetail: { AllowedByPermissionsBoundary: true },
            OrganizationsDecisionDetail: { AllowedByOrganizations: true },
          },
          { EvalResourceName: "arn:b", EvalResourceDecision: "implicitDeny" },
        ],
      },
    ]);
    assert.equal(out[0].permissionsBoundaryDecision, "allowed", "the entry's own boundary verdict wins");
    assert.equal(out[0].organizationsDecision, "allowed", "so does its own Organizations verdict");
    assert.equal(out[1].permissionsBoundaryDecision, "denied", "an entry with none inherits the action's");
    assert.equal(out[1].organizationsDecision, "denied");
  });

  it("inherits missing context keys onto a '*' entry only", () => {
    // The API reference reports the missing keys for a '*' simulation on the
    // TOP-LEVEL result, and puts them per resource only when the call named
    // resources. Resource-less calls are the commonest shape, so an RSR-only
    // read would have dropped missingContextValues from exactly the 'can I do
    // this at all?' question. A SPECIFIC ARN must not inherit: the top-level
    // list is a union, so it would blame that ARN for another resource's keys.
    const star = parseSimulationResults([
      {
        EvalActionName: "s3:GetObject",
        EvalResourceName: ARN_TEMPLATE,
        EvalDecision: "implicitDeny",
        MissingContextValues: ["s3:ExistingObjectTag/env"],
        ResourceSpecificResults: [
          { EvalResourceName: "*", EvalResourceDecision: "implicitDeny", MissingContextValues: [] },
        ],
      },
    ]);
    assert.deepEqual(star[0].missingContextValues, ["s3:ExistingObjectTag/env"]);

    const specific = parseSimulationResults([
      {
        EvalActionName: "s3:GetObject",
        EvalResourceName: ARN_TEMPLATE,
        EvalDecision: "implicitDeny",
        MissingContextValues: ["s3:ExistingObjectTag/env"],
        ResourceSpecificResults: [
          { EvalResourceName: "arn:aws:s3:::probe-a/k", EvalResourceDecision: "allowed", MissingContextValues: [] },
        ],
      },
    ]);
    assert.equal(specific[0].missingContextValues, undefined);
  });

  it("reports '*' rather than the ARN template when the call named no resources", () => {
    // The fallback row is the action-level answer, and under the new shape its
    // EvalResourceName is a template. A resource-less call has always reported
    // '*' -- AWS applies ['*'] server-side -- so the option keeps it doing that.
    const er = { EvalActionName: "s3:GetObject", EvalResourceName: ARN_TEMPLATE, EvalDecision: "allowed" };
    assert.equal(parseSimulationResults([er], { resourcesOmitted: true })[0].resource, "*");
    // A call that DID name resources and got no per-resource breakdown keeps
    // AWS's own value, because that is the only resource word AWS gave.
    assert.equal(parseSimulationResults([er])[0].resource, ARN_TEMPLATE);
  });

  it("treats any decision outside IAM's enum as unknown, at both levels", () => {
    // PolicyEvaluationDecisionType is allowed | explicitDeny | implicitDeny. The
    // README promised `unknown` covers a decision that is "missing or
    // unrecognized", but only a missing one landed there: every other string,
    // including "" and a miscased "Allowed", passed through and was counted as
    // a DENY -- a wrong answer dressed as a real one.
    assert.deepEqual(
      parseSimulationResults([
        { EvalActionName: "a", EvalDecision: "garbage" },
        { EvalActionName: "b", EvalDecision: "" },
        { EvalActionName: "c", EvalDecision: "Allowed" },
        { EvalActionName: "d", EvalDecision: "allowed" },
      ]).map((r) => r.decision),
      ["unknown", "unknown", "unknown", "allowed"],
    );
    const perResource = parseSimulationResults([
      {
        EvalActionName: "a",
        EvalDecision: "allowed",
        ResourceSpecificResults: [{ EvalResourceName: "arn:x", EvalResourceDecision: "garbage" }],
      },
    ]);
    assert.equal(perResource[0].decision, "unknown");
  });

  it("yields exactly max(1, usable per-resource entries) rows per EvaluationResult", () => {
    // The invariant that keeps summary.total honest and keeps an action from
    // vanishing: never zero rows for a result, never one row for three answers.
    const out = parseSimulationResults([
      { EvalActionName: "one", EvalResourceName: "*", EvalDecision: "allowed" },
      {
        EvalActionName: "three",
        EvalResourceName: ARN_TEMPLATE,
        EvalDecision: "explicitDeny",
        ResourceSpecificResults: [
          { EvalResourceName: "arn:a", EvalResourceDecision: "allowed" },
          { EvalResourceName: "arn:b", EvalResourceDecision: "explicitDeny" },
          { EvalResourceName: "arn:c", EvalResourceDecision: "implicitDeny" },
        ],
      },
      { EvalActionName: "alsoOne", EvalResourceName: "*", EvalDecision: "allowed", ResourceSpecificResults: [] },
    ]);
    assert.equal(out.length, 5);
    assert.deepEqual(
      out.map((r) => r.action),
      ["one", "three", "three", "three", "alsoOne"],
    );
  });
});

describe("aws_iam_simulate handler (fake-aws integration)", () => {
  // Every fixture in this block is pre-2026-07-30 shape -- no
  // ResourceSpecificResults anywhere -- so these cases all exercise the parser's
  // action-level FALLBACK path. That is why the whole suite stayed green while
  // the per-resource answers were being dropped in production; the per-resource
  // path is covered by the describe below.
  it("returns summary + flattened results for a single allowed action", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_allow";
    const r = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:user/jeff",
      actions: ["lambda:CreateFunction"],
    } as never);
    assert.equal(r.ok, true);
    const data = r.data as {
      summary: { allowed: number; denied: number; unknown: number; total: number };
      results: { action: string; decision: string; matchedStatementIds?: string[] }[];
    };
    assert.deepEqual(data.summary, { allowed: 1, denied: 0, unknown: 0, total: 1 });
    assert.equal(data.results[0].action, "lambda:CreateFunction");
    assert.equal(data.results[0].decision, "allowed");
    assert.deepEqual(data.results[0].matchedStatementIds, ["AdministratorAccess"]);
  });

  it("counts mixed allow/deny correctly and surfaces missing context", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_mixed";
    const r = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:user/x",
      actions: ["s3:GetObject", "s3:DeleteObject"],
      resources: ["arn:aws:s3:::my-bucket/*"],
    } as never);
    assert.equal(r.ok, true);
    const data = r.data as {
      summary: { allowed: number; denied: number; unknown: number; total: number };
      results: { action: string; decision: string; missingContextValues?: string[] }[];
    };
    assert.deepEqual(data.summary, { allowed: 1, denied: 1, unknown: 0, total: 2 });
    const deletes = data.results.find((res) => res.action === "s3:DeleteObject");
    assert.ok(deletes);
    assert.equal(deletes.decision, "explicitDeny");
    assert.deepEqual(deletes.missingContextValues, ["aws:RequestTag/Project"]);
  });

  it("reports implicitDeny with no matched statements", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_implicit_deny";
    const r = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:user/x",
      actions: ["ec2:TerminateInstances"],
    } as never);
    assert.equal(r.ok, true);
    const data = r.data as {
      summary: { denied: number };
      results: { decision: string; matchedStatementIds?: string[] }[];
    };
    assert.equal(data.summary.denied, 1);
    assert.equal(data.results[0].decision, "implicitDeny");
    assert.equal(data.results[0].matchedStatementIds, undefined);
  });

  // --- errorKind / suggestion forwarding (iam-simulate.ts's CLI-failure return) ---

  it("forwards errorKind + suggestion on the single CLI-failure return", async () => {
    // call_access_denied is argv-independent, so simulate-principal-policy's
    // own --action-names / --policy-source-arn argv reaches the same fake
    // branch aws_call does. AccessDenied on iam:SimulatePrincipalPolicy is the
    // common real-world failure for this tool -- the caller is asking about
    // permissions from a principal that lacks permission to ask.
    process.env.AWS_MCP_FAKE_SCENARIO = "call_access_denied";
    const r = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:user/jeff",
      actions: ["lambda:CreateFunction"],
    } as never);
    assert.equal(r.ok, false);
    assert.equal(r.errorKind, "nonzero_exit");
    assert.equal(r.suggestion, "Check IAM permissions for this operation.");
    assert.ok(
      (r.error ?? "").endsWith("\n\nSuggestion: Check IAM permissions for this operation."),
      `error must still end with the suggestion sentence, got: ${r.error}`,
    );
    assert.match(r.rawBody ?? "", /AccessDenied/);
  });

  it("forwards the auth-class kind with no suggestion beside it", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "call_sso_expired";
    const r = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:user/jeff",
      actions: ["lambda:CreateFunction"],
    } as never);
    assert.equal(r.ok, false);
    assert.equal(r.errorKind, "sso_expired");
    // The auth branches build their own profile-aware remedy into `error`, so
    // parseAwsError never runs -- the two fields are independent.
    assert.equal(r.suggestion, undefined);
  });

  it("advisory fields + SourcePolicyId filtering through the handler (Phase-1 scenario)", async () => {
    // iam_simulate_advisory_and_filter emits three EvaluationResults:
    //  [0] s3:GetObject  -- EvalDecision omitted -> decision "unknown" (denied
    //      bucket); sole MatchedStatements SourcePolicyId is the number 42, so
    //      the string-only filter drops it and matchedStatementIds is undefined.
    //  [1] lambda:InvokeFunction -- EvalDecision "allowed" (the one allowed
    //      entry); AllowedByOrganizations:false -> organizationsDecision
    //      "denied"; AllowedByPermissionsBoundary:true ->
    //      permissionsBoundaryDecision "allowed".
    //  [2] ec2:TerminateInstances -- EvalDecision "explicitDeny" (denied);
    //      MatchedStatements mixes string "KeepThis" + null + a missing
    //      SourcePolicyId. The null entry is malformed-but-present (CLI shape
    //      error) and stays dropped; the truly-missing-SourcePolicyId entry
    //      now synthesizes 'inline' from its SourcePolicyType (inline-policy
    //      matches normally come back without a SourcePolicyId).
    //      Result: ["KeepThis", "inline"].
    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_advisory_and_filter";
    const r = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:user/jeff",
      actions: ["s3:GetObject", "lambda:InvokeFunction", "ec2:TerminateInstances"],
    } as never);
    assert.equal(r.ok, true);
    const data = r.data as {
      summary: { allowed: number; denied: number; unknown: number; total: number };
      results: {
        action: string;
        decision: string;
        matchedStatementIds?: string[];
        organizationsDecision?: string;
        permissionsBoundaryDecision?: string;
      }[];
    };

    // unknown (entry [0]) is now counted separately; explicitDeny (entry [2])
    // is the only real deny.
    assert.deepEqual(data.summary, { allowed: 1, denied: 1, unknown: 1, total: 3 });

    const get = data.results.find((res) => res.action === "s3:GetObject");
    assert.ok(get);
    assert.equal(get.decision, "unknown");
    // number SourcePolicyId (42) dropped by the string-only filter.
    assert.equal(get.matchedStatementIds, undefined);
    assert.equal(get.organizationsDecision, undefined);
    assert.equal(get.permissionsBoundaryDecision, undefined);

    const invoke = data.results.find((res) => res.action === "lambda:InvokeFunction");
    assert.ok(invoke);
    assert.equal(invoke.decision, "allowed");
    assert.equal(invoke.organizationsDecision, "denied");
    assert.equal(invoke.permissionsBoundaryDecision, "allowed");
    assert.deepEqual(invoke.matchedStatementIds, ["OrgAllowed"]);

    const terminate = data.results.find((res) => res.action === "ec2:TerminateInstances");
    assert.ok(terminate);
    assert.equal(terminate.decision, "explicitDeny");
    // string "KeepThis" kept; the present-but-null entry stays dropped
    // (malformed CLI shape); the entry truly missing SourcePolicyId now
    // synthesizes "inline" from its SourcePolicyType.
    assert.deepEqual(terminate.matchedStatementIds, ["KeepThis", "inline"]);
  });

  it("accepts a 2048-char resource and rejects a 2049-char one (length cap boundary)", async () => {
    // The handler's resource check rejects resources longer than
    // MAX_RESOURCE_CHARS (2048, IAM's ResourceNameType maximum). The cap is
    // inclusive: exactly 2048 passes validation, 2049 fails. Both strings
    // start with a non-hyphen char so only the length branch is under test.
    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_advisory_and_filter";
    const at2048 = `arn:aws:s3:::${"a".repeat(2048 - "arn:aws:s3:::".length)}`;
    assert.equal(at2048.length, 2048);
    const passes = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:user/jeff",
      actions: ["s3:GetObject"],
      resources: [at2048],
    } as never);
    // 2048 passes the resource check, so the handler runs the fake scenario.
    assert.equal(passes.ok, true);

    const at2049 = `${at2048}a`;
    assert.equal(at2049.length, 2049);
    const rejected = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:user/jeff",
      actions: ["s3:GetObject"],
      resources: [at2049],
    } as never);
    assert.equal(rejected.ok, false);
    assert.match(rejected.error ?? "", /Invalid resource/);
    // The message states the inclusive bound the check enforces, not "< 2048".
    assert.match(rejected.error ?? "", /at most 2048 chars/);
  });

  it("translates contextEntries camelCase -> PascalCase in the CLI argv (regression guard)", async () => {
    // The schema accepts contextEntries: [{ contextKeyName, contextKeyType,
    // contextKeyValues }] from the model; the AWS CLI requires PascalCase
    // ContextKeyName / ContextKeyType / ContextKeyValues inside
    // --cli-input-json. The handler's ContextEntries map does the case translation.
    // A refactor dropping the map would leave camelCase in the CLI payload;
    // the CLI would silently produce missingContextValues for every
    // tag-based policy sim -- a quiet false negative. We capture the argv
    // via the iam_simulate_echo_argv fake-aws scenario (side-channel via
    // AWS_MCP_FAKE_ARGV_OUT, since the handler discards data.argv) and
    // assert the --cli-input-json JSON is PascalCase.
    const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const sideChannelDir = mkdtempSync(join(tmpdir(), "aws-mcp-argv-out-"));
    const argvOutPath = join(sideChannelDir, "argv.json");
    process.env.AWS_MCP_FAKE_ARGV_OUT = argvOutPath;
    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_echo_argv";
    try {
      const r = await tool.handler({
        principalArn: "arn:aws:iam::123456789012:user/jeff",
        actions: ["s3:GetObject"],
        resources: ["arn:aws:s3:::my-bucket/*"],
        contextEntries: [
          {
            contextKeyName: "aws:RequestTag/Project",
            contextKeyType: "string",
            contextKeyValues: ["alpha", "beta"],
          },
        ],
      } as never);
      assert.equal(r.ok, true);

      const argv = JSON.parse(readFileSync(argvOutPath, "utf-8")) as string[];
      const cliInputIdx = argv.indexOf("--cli-input-json");
      assert.ok(cliInputIdx >= 0, "argv should contain --cli-input-json");
      const payloadRaw = argv[cliInputIdx + 1];
      assert.ok(typeof payloadRaw === "string", "--cli-input-json should be followed by a string");
      const payload = JSON.parse(payloadRaw) as {
        PolicySourceArn?: string;
        ActionNames?: string[];
        ResourceArns?: string[];
        ContextEntries?: { ContextKeyName?: string; ContextKeyType?: string; ContextKeyValues?: string[] }[];
      };
      assert.equal(payload.PolicySourceArn, "arn:aws:iam::123456789012:user/jeff");
      assert.deepEqual(payload.ActionNames, ["s3:GetObject"]);
      assert.deepEqual(payload.ResourceArns, ["arn:aws:s3:::my-bucket/*"]);
      assert.ok(Array.isArray(payload.ContextEntries), "ContextEntries should be PascalCase");
      assert.equal(payload.ContextEntries?.[0].ContextKeyName, "aws:RequestTag/Project");
      assert.equal(payload.ContextEntries?.[0].ContextKeyType, "string");
      assert.deepEqual(payload.ContextEntries?.[0].ContextKeyValues, ["alpha", "beta"]);
      // The regression we guard against: leaving camelCase in the payload.
      const entry = payload.ContextEntries?.[0] ?? {};
      assert.equal(Object.hasOwn(entry, "contextKeyName"), false, "camelCase contextKeyName must not leak");
      assert.equal(Object.hasOwn(entry, "contextKeyType"), false, "camelCase contextKeyType must not leak");
      assert.equal(Object.hasOwn(entry, "contextKeyValues"), false, "camelCase contextKeyValues must not leak");
    } finally {
      delete process.env.AWS_MCP_FAKE_ARGV_OUT;
      rmSync(sideChannelDir, { recursive: true, force: true });
    }
  });
});

describe("aws_iam_simulate handler -- per-resource rows (fake-aws, 2026-07-30 shape)", () => {
  // These four scenarios were transcribed from captures the REAL aws-cli 2.34.3
  // rendered from the API reference's documented XML, driven through a local
  // loopback stub. They are what the handler now has to answer correctly, and
  // what no fixture in the block above could show.
  it("answers per resource for a 2-action x 3-resource call", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_rsr_split";
    const r = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:role/newshape",
      actions: ["s3:GetObject", "s3:ListAllMyBuckets"],
      resources: ["arn:aws:s3:::probe-a/k", "arn:aws:s3:::probe-b/k", "arn:aws:s3:::probe-c/k"],
    } as never);
    assert.equal(r.ok, true);
    const data = r.data as {
      summary: { allowed: number; denied: number; unknown: number; total: number };
      results: {
        action: string;
        resource: string;
        decision: string;
        missingContextValues?: string[];
        organizationsDecision?: string;
      }[];
    };
    // 3 per-resource rows for s3:GetObject + 1 fallback row for
    // s3:ListAllMyBuckets, which has no ARN format and so no breakdown.
    assert.deepEqual(data.summary, { allowed: 2, denied: 2, unknown: 0, total: 4 });
    for (const row of data.results) {
      assert.doesNotMatch(row.resource, /\$\{/, `row for ${row.action} leaked IAM's ARN template`);
    }
    const gets = data.results.filter((row) => row.action === "s3:GetObject");
    assert.deepEqual(gets.map((row) => row.resource).sort(), [
      "arn:aws:s3:::probe-a/k",
      "arn:aws:s3:::probe-b/k",
      "arn:aws:s3:::probe-c/k",
    ]);
    // The bug in one assertion: the top-level EvalDecision for this action is
    // explicitDeny, and before the fix that single verdict spoke for all three.
    assert.deepEqual(
      gets.map((row) => row.decision),
      ["allowed", "explicitDeny", "implicitDeny"],
    );
    const probeC = gets.find((row) => row.resource === "arn:aws:s3:::probe-c/k");
    assert.ok(probeC);
    assert.deepEqual(probeC.missingContextValues, ["aws:RequestTag/Project"]);
    // AllowedByOrganizations is true at the action level, so every row reads
    // allowed -- the SCPs are not what denied probe-b.
    for (const row of gets) assert.equal(row.organizationsDecision, "allowed");

    const list = data.results.find((row) => row.action === "s3:ListAllMyBuckets");
    assert.ok(list);
    assert.equal(list.resource, "*");
    assert.equal(list.decision, "allowed");
  });

  it("attributes an SCP deny to the requested ARN, with no statement to name", async () => {
    // The shape behind the description's SCP caveat: explicitDeny with EMPTY
    // MatchedStatements, and AllowedByOrganizations:false the only tell.
    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_scp_deny";
    const r = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:role/scpdeny",
      actions: ["ec2:RunInstances"],
      resources: ["arn:aws:ec2:eu-west-1:123456789012:instance/*"],
    } as never);
    assert.equal(r.ok, true);
    const data = r.data as {
      results: { resource: string; decision: string; matchedStatementIds?: string[]; organizationsDecision?: string }[];
    };
    assert.equal(data.results.length, 1);
    assert.equal(data.results[0].resource, "arn:aws:ec2:eu-west-1:123456789012:instance/*");
    assert.equal(data.results[0].decision, "explicitDeny");
    assert.equal(data.results[0].organizationsDecision, "denied");
    assert.equal(data.results[0].matchedStatementIds, undefined, "an SCP deny never names its statement");
  });

  it("reads each row's own permissions-boundary verdict", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_rsr_boundary";
    const r = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:role/boundary",
      actions: ["s3:GetObject"],
      resources: ["arn:aws:s3:::x-a/k", "arn:aws:s3:::x-b/k"],
    } as never);
    assert.equal(r.ok, true);
    const data = r.data as { results: { resource: string; permissionsBoundaryDecision?: string }[] };
    assert.deepEqual(
      data.results.map((row) => [row.resource, row.permissionsBoundaryDecision]),
      [
        ["arn:aws:s3:::x-a/k", "allowed"],
        ["arn:aws:s3:::x-b/k", "denied"],
      ],
    );
  });

  it("reports '*' for a resource-less call, even when AWS answers with an ARN template", async () => {
    // Pins the handler's resourcesOmitted wiring. Without it the commonest call
    // shape -- "can I do this at all?" -- would answer with IAM's ARN template.
    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_nores_template";
    const omitted = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:role/nores",
      actions: ["s3:GetObject"],
    } as never);
    assert.equal(omitted.ok, true);
    const omittedData = omitted.data as { results: { resource: string; missingContextValues?: string[] }[] };
    assert.equal(omittedData.results[0].resource, "*");
    // And the keys for a '*' simulation, which AWS reports at the top level,
    // still reach the row.
    assert.deepEqual(omittedData.results[0].missingContextValues, ["s3:ExistingObjectTag/env"]);

    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_nores_template";
    const named = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:role/nores",
      actions: ["s3:GetObject"],
      resources: ["arn:aws:s3:::probe-a/k"],
    } as never);
    assert.equal(named.ok, true);
    const namedData = named.data as { results: { resource: string }[] };
    // Documented: a call that DID name resources and got no per-resource
    // breakdown keeps AWS's own EvalResourceName, template and all. It is the
    // only resource word AWS gave, and inventing one would be worse.
    assert.match(namedData.results[0].resource, /\$\{Partition\}/);
  });
});

describe("aws_iam_simulate request bounds", () => {
  // Results are actions x resources, one row per pair, so the resource cap is
  // what bounds the response. The serialized REQUEST is not capped: runAwsCall
  // moves a large --cli-input-json into a temp file rather than argv.
  it("rejects more than 50 resources at both the schema and the handler", async () => {
    const resources = Array.from({ length: 51 }, (_, n) => `arn:aws:s3:::bucket-${n}/*`);
    assert.equal(
      tool.inputSchema.safeParse({
        principalArn: "arn:aws:iam::123456789012:user/jeff",
        actions: ["s3:GetObject"],
        resources,
      }).success,
      false,
      "precondition: the schema rejects 51 resources",
    );
    const r = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:user/jeff",
      actions: ["s3:GetObject"],
      resources,
    } as never);
    assert.equal(r.ok, false, "handler must agree with the schema");
    assert.match(r.error ?? "", /Too many resources: 51 requested, max 50/);
  });

  it("rejects more than 50 actions at the handler too, before any spawn", async () => {
    const actions = Array.from({ length: 51 }, (_, n) => `s3:Action${n}`);
    const r = await tool.handler({ principalArn: "arn:aws:iam::123456789012:user/jeff", actions } as never);
    assert.equal(r.ok, false, "handler must agree with the schema");
    assert.match(r.error ?? "", /Too many actions: 51 requested, max 50/);
  });

  it("caps principalArn at 2048 chars and never echoes the whole value", async () => {
    const principalArn = `arn:aws:iam::123456789012:role/${"a".repeat(3000)}`;
    assert.equal(
      tool.inputSchema.safeParse({ principalArn, actions: ["s3:GetObject"] }).success,
      false,
      "the schema rejects an over-long principalArn",
    );
    const r = await tool.handler({ principalArn, actions: ["s3:GetObject"] } as never);
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /Must be at most 2048 chars/);
    assert.ok((r.error ?? "").length < 300, `the error must not echo the 3000-char value, got ${r.error?.length}`);

    // The shape-check message is sliced too, for a value under the cap.
    const bad = `not-an-arn-${"x".repeat(2000)}`;
    const r2 = await tool.handler({ principalArn: bad, actions: ["s3:GetObject"] } as never);
    assert.equal(r2.ok, false);
    assert.match(r2.error ?? "", /Invalid principalArn/);
    assert.ok((r2.error ?? "").length < 400, `the shape error must quote a slice, got ${r2.error?.length}`);
  });

  it("sends a large request within the count caps to the CLI instead of refusing it", async () => {
    // 50 resources is legal by count, and at ~2000 chars each the serialized
    // --cli-input-json is ~100 KB. A former byte guard refused anything over
    // 24,000 chars as an argv overflow, but runAwsCall carries params over
    // INLINE_CLI_INPUT_JSON_MAX_CHARS in a temp file, so the request must reach
    // the spawn and IAM decides whether it is too large.
    const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const resources = Array.from({ length: 50 }, (_, n) => `arn:aws:s3:::bucket-${n}/${"a".repeat(1980)}`);
    for (const r of resources) assert.ok(r.length <= 2048, "precondition: each ARN is under the per-resource cap");
    const sideChannelDir = mkdtempSync(join(tmpdir(), "aws-mcp-argv-out-"));
    const argvOutPath = join(sideChannelDir, "argv.json");
    process.env.AWS_MCP_FAKE_ARGV_OUT = argvOutPath;
    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_echo_argv";
    try {
      const r = await tool.handler({
        principalArn: "arn:aws:iam::123456789012:user/jeff",
        actions: ["s3:GetObject"],
        resources,
      } as never);
      assert.equal(r.ok, true, `the request must reach the CLI, got: ${r.error}`);
      const argv = JSON.parse(readFileSync(argvOutPath, "utf-8")) as string[];
      const cliInput = argv[argv.indexOf("--cli-input-json") + 1] ?? "";
      assert.ok(cliInput.startsWith("file://"), "a request this large travels by temp file, not argv");
    } finally {
      delete process.env.AWS_MCP_FAKE_ARGV_OUT;
      rmSync(sideChannelDir, { recursive: true, force: true });
    }
  });
});

describe("aws_iam_simulate response shape", () => {
  it("surfaces pagination state and drops the duplicated raw evaluationResults", async () => {
    // IsTruncated/Marker were read by nobody, so `summary.total` was reported
    // as if it were the complete answer. hasMore/marker now say otherwise on a
    // resumed page that is itself truncated; on a complete one they are
    // false/null, which is every first call (see the pagination describe below).
    // `evaluationResults` used to echo the entire raw array next to the flat
    // `results` derived from it -- double payload, no consumer.
    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_advisory_and_filter";
    const r = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:user/jeff",
      actions: ["s3:GetObject", "lambda:InvokeFunction", "ec2:TerminateInstances"],
    } as never);
    assert.equal(r.ok, true);
    const data = r.data as Record<string, unknown>;
    assert.equal(data.hasMore, false, "a complete page reports hasMore:false");
    assert.equal(data.marker, null, "a complete page carries no resume cursor");
    assert.equal(
      Object.hasOwn(data, "evaluationResults"),
      false,
      "the raw EvaluationResults array must not be echoed alongside `results`",
    );
    assert.ok(Array.isArray(data.results), "the flat results array is still the payload");
  });
});

describe("aws_iam_simulate pagination -- merged first call and resume", () => {
  // The CLI follows IAM's IsTruncated/Marker itself, so a FIRST call is always
  // complete and hasMore/marker are false/null. Supplying a Marker turns that
  // auto-pagination off, and only then can a response carry either field. All
  // three branches were verified by driving aws-cli/2.34.3 against a three-page
  // local stub (iam-simulate planning, 2026-09-19); the fake models the CLI's
  // output, not IAM's, because the fake's job is to stand in for the CLI.
  it("reports a first call as complete -- the CLI already merged IAM's pages", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_truncated";
    const r = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:user/jeff",
      actions: ["s3:GetObject", "s3:DeleteObject", "s3:PutObject"],
      resources: ["arn:aws:s3:::my-bucket/*"],
    } as never);
    assert.equal(r.ok, true);
    const data = r.data as {
      hasMore: boolean;
      marker: string | null;
      summary: { allowed: number; denied: number; unknown: number; total: number };
      results: { action: string; decision: string }[];
    };
    assert.equal(data.hasMore, false, "a first call cannot be truncated: the CLI followed every page");
    assert.equal(data.marker, null, "and so carries no resume cursor");
    // All three of the stub's pages, merged by the CLI before the handler saw a
    // byte. The old fake emitted page 1 alone with IsTruncated:true here, so
    // this suite used to assert a total the real CLI never produces.
    assert.deepEqual(data.summary, { allowed: 2, denied: 1, unknown: 0, total: 3 });
    assert.equal(data.results.length, 3);
  });

  it("reports a resumed page that is itself truncated, and echoes IAM's Marker verbatim", async () => {
    // Same scenario: the fake switches on the Marker in --cli-input-json, so
    // every page is driven through the real handler in one self-contained set.
    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_truncated";
    const r = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:user/jeff",
      actions: ["s3:GetObject", "s3:DeleteObject", "s3:PutObject"],
      resources: ["arn:aws:s3:::my-bucket/*"],
      marker: "obs2-iam-marker-page2==",
    } as never);
    assert.equal(r.ok, true);
    const data = r.data as {
      hasMore: boolean;
      marker: string | null;
      summary: { allowed: number; denied: number; unknown: number; total: number };
      results: { action: string; decision: string }[];
    };
    assert.equal(data.hasMore, true, "IsTruncated:true on a resumed page must surface as hasMore:true");
    assert.equal(data.marker, "obs2-iam-marker-page3==", "the next cursor must be echoed byte-for-byte");
    // summary covers only THIS page -- the whole point of surfacing hasMore is
    // that total:1 is not the complete answer to a 3-action request.
    assert.deepEqual(data.summary, { allowed: 0, denied: 1, unknown: 0, total: 1 });
    assert.equal(data.results[0].action, "s3:DeleteObject", "the resume call must return the page it asked for");
    assert.equal(data.results[0].decision, "explicitDeny");
  });

  it("reports the last page as complete", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_truncated";
    const r = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:user/jeff",
      actions: ["s3:GetObject", "s3:DeleteObject", "s3:PutObject"],
      resources: ["arn:aws:s3:::my-bucket/*"],
      marker: "obs2-iam-marker-page3==",
    } as never);
    assert.equal(r.ok, true);
    const data = r.data as {
      hasMore: boolean;
      marker: string | null;
      results: { action: string; decision: string }[];
    };
    assert.equal(data.hasMore, false, "IsTruncated:false with no Marker is the end of the batch");
    assert.equal(data.marker, null);
    assert.equal(data.results[0].action, "s3:PutObject");
  });

  it("does not claim hasMore without a cursor: IsTruncated with no Marker becomes a warning", async () => {
    // A one-off shim rather than a fake-aws scenario: it only has to print one
    // malformed page.
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "aws-mcp-iam-trunc-"));
    const shim = join(dir, "shim.mjs");
    const page = {
      EvaluationResults: [{ EvalActionName: "s3:GetObject", EvalResourceName: "*", EvalDecision: "allowed" }],
      IsTruncated: true,
    };
    writeFileSync(shim, `process.stdout.write(${JSON.stringify(JSON.stringify(page))});\n`);
    const prevPrefix = process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS;
    process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = JSON.stringify([shim]);
    try {
      const r = await tool.handler({
        principalArn: "arn:aws:iam::123456789012:user/jeff",
        actions: ["s3:GetObject"],
        marker: "resume-me",
      } as never);
      assert.equal(r.ok, true, r.error);
      const data = r.data as { hasMore: boolean; marker: string | null; warning?: string };
      assert.equal(data.hasMore, false, "no cursor means nothing the caller can resume");
      assert.equal(data.marker, null);
      assert.match(data.warning ?? "", /IsTruncated: true but returned no Marker/);
    } finally {
      if (prevPrefix === undefined) delete process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS;
      else process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = prevPrefix;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("carries no warning on a well-formed truncated page", async () => {
    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_truncated";
    const r = await tool.handler({
      principalArn: "arn:aws:iam::123456789012:user/jeff",
      actions: ["s3:GetObject", "s3:DeleteObject", "s3:PutObject"],
      resources: ["arn:aws:s3:::my-bucket/*"],
      marker: "obs2-iam-marker-page2==",
    } as never);
    assert.equal(r.ok, true);
    assert.equal(Object.hasOwn(r.data as object, "warning"), false);
  });

  it("forwards `marker` to the CLI as PascalCase Marker inside --cli-input-json", async () => {
    // The resume input is only useful if it reaches IAM. The schema takes
    // camelCase `marker`; the CLI requires PascalCase `Marker` in the
    // --cli-input-json payload (the handler's `params.Marker` assignment). A refactor dropping
    // that assignment would leave the tool advertising a resume cursor it never
    // sends -- every "next page" call would silently re-fetch page 1. Captured
    // via the iam_simulate_echo_argv side channel, as the contextEntries case does.
    const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const sideChannelDir = mkdtempSync(join(tmpdir(), "aws-mcp-marker-out-"));
    const argvOutPath = join(sideChannelDir, "argv.json");
    process.env.AWS_MCP_FAKE_ARGV_OUT = argvOutPath;
    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_echo_argv";
    try {
      const r = await tool.handler({
        principalArn: "arn:aws:iam::123456789012:user/jeff",
        actions: ["s3:GetObject"],
        marker: "obs2-resume-cursor-xyz",
      } as never);
      assert.equal(r.ok, true);

      const argv = JSON.parse(readFileSync(argvOutPath, "utf-8")) as string[];
      const cliInputIdx = argv.indexOf("--cli-input-json");
      assert.ok(cliInputIdx >= 0, "argv should contain --cli-input-json");
      const payload = JSON.parse(argv[cliInputIdx + 1]) as Record<string, unknown>;
      assert.equal(payload.Marker, "obs2-resume-cursor-xyz");
      assert.equal(Object.hasOwn(payload, "marker"), false, "camelCase marker must not leak to the CLI");
    } finally {
      delete process.env.AWS_MCP_FAKE_ARGV_OUT;
      rmSync(sideChannelDir, { recursive: true, force: true });
    }
  });

  it("omits Marker entirely on a first-page call", async () => {
    // The other half of the forwarding contract: an absent `marker` must not
    // materialize as Marker:undefined/null in the payload, which IAM rejects.
    const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const sideChannelDir = mkdtempSync(join(tmpdir(), "aws-mcp-nomarker-out-"));
    const argvOutPath = join(sideChannelDir, "argv.json");
    process.env.AWS_MCP_FAKE_ARGV_OUT = argvOutPath;
    process.env.AWS_MCP_FAKE_SCENARIO = "iam_simulate_echo_argv";
    try {
      const r = await tool.handler({
        principalArn: "arn:aws:iam::123456789012:user/jeff",
        actions: ["s3:GetObject"],
      } as never);
      assert.equal(r.ok, true);
      const argv = JSON.parse(readFileSync(argvOutPath, "utf-8")) as string[];
      const payload = JSON.parse(argv[argv.indexOf("--cli-input-json") + 1]) as Record<string, unknown>;
      assert.equal(Object.hasOwn(payload, "Marker"), false);
    } finally {
      delete process.env.AWS_MCP_FAKE_ARGV_OUT;
      rmSync(sideChannelDir, { recursive: true, force: true });
    }
  });
});

describe("parseSimulationResults -- inline-policy matches (no SourcePolicyId)", () => {
  // Inline policies (and certain implicit sources) come back from IAM with
  // SourcePolicyType + StartPosition but no SourcePolicyId. Without a
  // fallback, the flat matchedStatementIds is empty and the agent sees an
  // allowed/denied decision with no statement attribution -- the flat field
  // the tool exists to provide is wrong. The fallback only fires on TRULY-
  // ABSENT SourcePolicyId; present-but-malformed (null, number) is still
  // dropped (those are CLI-shape errors, not inline-policy signals).
  it("synthesizes 'inline#L<line>' from SourcePolicyType + StartPosition.Line", () => {
    const out = parseSimulationResults([
      {
        EvalActionName: "s3:GetObject",
        EvalResourceName: "arn:aws:s3:::b/*",
        EvalDecision: "allowed",
        MatchedStatements: [
          { SourcePolicyType: "IAM Policy", StartPosition: { Line: 5, Column: 9 } },
          { SourcePolicyType: "IAM Policy", StartPosition: { Line: 12 } },
        ],
      },
    ]);
    assert.deepEqual(out[0].matchedStatementIds, ["inline#L5", "inline#L12"]);
  });

  it("falls back to bare 'inline' when StartPosition.Line is absent", () => {
    const out = parseSimulationResults([
      {
        EvalActionName: "s3:GetObject",
        EvalResourceName: "*",
        EvalDecision: "allowed",
        MatchedStatements: [{ SourcePolicyType: "IAM Policy" }],
      },
    ]);
    assert.deepEqual(out[0].matchedStatementIds, ["inline"]);
  });

  it("prefers a present SourcePolicyId over the fallback, regardless of SourcePolicyType", () => {
    const out = parseSimulationResults([
      {
        EvalActionName: "s3:GetObject",
        EvalResourceName: "*",
        EvalDecision: "allowed",
        MatchedStatements: [{ SourcePolicyId: "ReadOnly", SourcePolicyType: "IAM Policy", StartPosition: { Line: 1 } }],
      },
    ]);
    assert.deepEqual(out[0].matchedStatementIds, ["ReadOnly"]);
  });

  it("still drops MALFORMED-but-present SourcePolicyId (null / number)", () => {
    // CLI-shape errors stay invisible -- they are not inline-policy matches,
    // and surfacing 'inline' for them would mask the upstream bug.
    const out = parseSimulationResults([
      {
        EvalActionName: "s3:GetObject",
        EvalResourceName: "*",
        EvalDecision: "allowed",
        MatchedStatements: [
          { SourcePolicyId: null, SourcePolicyType: "IAM Policy" },
          { SourcePolicyId: 42, SourcePolicyType: "IAM Policy" },
        ],
      },
    ]);
    assert.equal(out[0].matchedStatementIds, undefined);
  });

  it("skips entries with no SourcePolicyType at all (cannot synthesize anything)", () => {
    const out = parseSimulationResults([
      {
        EvalActionName: "s3:GetObject",
        EvalResourceName: "*",
        EvalDecision: "allowed",
        MatchedStatements: [{ StartPosition: { Line: 5 } }],
      },
    ]);
    assert.equal(out[0].matchedStatementIds, undefined);
  });
});
