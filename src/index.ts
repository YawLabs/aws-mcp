#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { types } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { envLookup } from "./aws-spawn.js";
import { guardUndeclaredArguments } from "./request-guard.js";
import { SERVER_INSTRUCTIONS } from "./server-instructions.js";
import { shutdownLoginSessions } from "./sso.js";
import { assumeTools } from "./tools/assume.js";
import { authTools } from "./tools/auth.js";
import { callTools } from "./tools/call.js";
import { docsTools } from "./tools/docs.js";
import { iamSimulateTools } from "./tools/iam-simulate.js";
import { lambdaTools } from "./tools/lambda.js";
import { logsTools } from "./tools/logs.js";
import { metricsTools } from "./tools/metrics.js";
import { multiAccountTools } from "./tools/multi-account.js";
import { multiRegionTools } from "./tools/multi-region.js";
import { paginateTools } from "./tools/paginate.js";
import { profilesTools } from "./tools/profiles.js";
import { resourceTools } from "./tools/resource.js";
import { scriptTools } from "./tools/script.js";
import { sessionTools } from "./tools/session.js";
import { ssoSetupTools } from "./tools/sso-setup.js";
import type { Tool, ToolContext, ToolResult } from "./tools/tool.js";

/**
 * The MCP tool-call result shape this server emits.
 *
 * Not exported: toMcpResult / errorToMcpResult are the surface, and no .d.ts
 * ships (the published `files` list carries the bin/aws-mcp.mjs launcher and
 * the dist/index.js bundle plus its map, no declarations), so nothing outside
 * this module needs to name the type.
 */
interface McpResult {
  // Index signature so this is assignable to the MCP SDK's CallToolResult
  // ({ [x: string]: unknown; content: [...] }) at the server.tool boundary.
  [x: string]: unknown;
  content: [{ type: "text"; text: string }];
  isError?: true;
}

/**
 * The subset of the SDK's RequestHandlerExtra this server reads. Declared
 * structurally rather than importing RequestHandlerExtra so the bundle does not
 * pin a generic whose shape moves between SDK minors -- every field is
 * optional, so a future SDK dropping one degrades to "no progress" instead of a
 * type error.
 */
interface HandlerExtra {
  signal?: AbortSignal;
  _meta?: { progressToken?: string | number };
  sendNotification?: (n: {
    method: "notifications/progress";
    params: { progressToken: string | number; progress: number; total?: number; message?: string };
  }) => Promise<void>;
}

/**
 * Build the per-call {@link ToolContext} from the SDK's handler extra.
 *
 * Progress is opt-in per the MCP spec: a server may only send
 * `notifications/progress` for a request whose `_meta` carried a
 * `progressToken`. When there is no token (or no transport to send on), the
 * returned `reportProgress` is a no-op, so handlers call it unconditionally
 * instead of every one of them re-implementing the same capability check.
 *
 * `sendNotification` is fire-and-forget: a progress update is advisory, and a
 * transport hiccup delivering one must never fail the tool call that is
 * otherwise succeeding. Rejections are swallowed deliberately -- an unhandled
 * one here would reach logUnhandledRejection as operator-stderr noise on every
 * progress blip, and would take the process down in any embedding that does not
 * install that handler.
 *
 * Exported for direct unit coverage; the registration loop it feeds sits behind
 * the entry-point check and so is unreachable from an `import`.
 */
export function buildToolContext(extra: HandlerExtra | undefined): ToolContext {
  const token = extra?._meta?.progressToken;
  const send = extra?.sendNotification;
  if (token === undefined || token === null || !send) {
    return { reportProgress: () => {}, signal: extra?.signal };
  }
  return {
    reportProgress: (progress, total, message) => {
      void send({
        method: "notifications/progress",
        params: {
          progressToken: token,
          progress,
          ...(total !== undefined ? { total } : {}),
          ...(message ? { message } : {}),
        },
      }).catch(() => {
        // Advisory only -- see the docblock. Never fail the call for this.
      });
    },
    signal: extra?.signal,
  };
}

/**
 * Map a tool handler's {@link ToolResult} envelope to the MCP call result the
 * SDK serializes. Pure and behavior-preserving — the emitted shape must stay
 * byte-identical to the inline mapping the registration loop used previously.
 */
export function toMcpResult(response: ToolResult): McpResult {
  if (!response.ok) {
    // Include rawBody (e.g. aws CLI stderr) in the error so the model can
    // diagnose. Without it the caller only sees the one-line summary and
    // has to guess at the actual AWS-side failure.
    //
    // ...but skip it when the summary ALREADY carries that text. The auth-class
    // messages in aws-cli.ts end with "Underlying error: <stderr>" so the
    // stderr survives handlers that rebuild the message without forwarding
    // rawBody (aws_assume_role does exactly that). Appending rawBody on top of
    // those printed the same stderr twice in one response -- observed against
    // the published 2.0.0 on a bad --profile, and worst on `no_creds` /
    // `expired_creds` / `invalid_creds`, the errors a first-run user is most
    // likely to hit.
    //
    // Compare on the TRIMMED rawBody: the embedded copy went through
    // truncateForErrorMsg(stderr.trim()) while rawBody is the raw stream, so
    // the two differ by trailing CR/LF even when the body is identical. When
    // stderr is long enough to have been truncated the containment check fails
    // and the full body is still appended -- which is the useful outcome, not
    // a duplicate: the summary holds a clipped copy and rawBody completes it.
    const baseError = `Error: ${response.error || "Unknown error"}`;
    const rawTrimmed = response.rawBody?.trim();
    const alreadyInSummary = !!rawTrimmed && baseError.includes(rawTrimmed);
    const errorText = rawTrimmed && !alreadyInSummary ? `${baseError}\n\n${response.rawBody}` : baseError;
    // Deliver the classification as a leading `errorKind: <kind>` line.
    //
    // The text content block is the only path guaranteed to reach every host
    // today. structuredContent needs a declared outputSchema, and the SDK only
    // accepts one through registerTool -- the `server.tool(name, description,
    // shape, annotations, cb)` overload the registration loop below uses has no
    // slot for it. An ok:false result also never renders `data`: this branch
    // returns before the parts assembly below ever sees it. So the wire format
    // is prose, and this line is its machine-readable part.
    //
    // LEADING, not trailing, and spelled with the literal field name. The README
    // tells integrators to anchor on `errorKind` rather than regex the `error`
    // wording, so the token has to BE `errorKind` and has to survive a host that
    // clips a long body -- and rawBody, which runs to 8 KB, is what gets clipped.
    //
    // ONE newline, not two. The blank line is this function's section separator
    // in both branches ("summary, blank line, raw blob"), so the kind rides in
    // the same block as the summary instead of announcing itself as a section --
    // and a result with no rawBody still contains no "\n\n".
    //
    // Composed AFTER errorText so the anti-doubling guard above still compares
    // rawBody against the SUMMARY alone. Folding the kind into `baseError` would
    // put text the CLI never emitted inside the string that containment check
    // reads.
    //
    // `suggestion` is deliberately not rendered here: see ToolResult.
    const kindLine = response.errorKind ? `errorKind: ${response.errorKind}\n` : "";
    return {
      content: [{ type: "text" as const, text: `${kindLine}${errorText}` }],
      isError: true,
    };
  }

  // Emit BOTH when a handler sets both. This used to be
  // `response.rawBody ?? JSON.stringify(...)`, which silently DROPPED `data`
  // whenever rawBody was also present -- so a handler that returned a parsed,
  // summarized envelope alongside the raw CLI output had its envelope thrown
  // away and the model saw only the raw text. Same separator the error branch
  // uses: structured first, raw blob after a blank line.
  //
  // The { success: true } fallback still stands in only when there is nothing
  // at all to report; null/undefined data is "no data", matching the previous
  // `?? { success: true }`.
  const parts: string[] = [];
  if (response.data !== undefined && response.data !== null) {
    parts.push(JSON.stringify(response.data, null, 2));
  }
  if (response.rawBody !== undefined) parts.push(response.rawBody);
  const text = parts.length > 0 ? parts.join("\n\n") : JSON.stringify({ success: true }, null, 2);
  return {
    content: [{ type: "text" as const, text }],
  };
}

/**
 * Map a thrown handler error to an MCP error result, logging message + stack to
 * stderr as a side effect.
 *
 * The MCP response only carries the message; preserving the original stack to
 * stderr means the operator sees what actually went wrong when the model's
 * surfaced error text is too thin to debug from.
 *
 * Log only message + stack rather than the whole err object so any future
 * handler that re-throws an AwsCallResult-shaped value (with rawStdout /
 * rawStderr fields) doesn't dump those into operator stderr verbatim.
 */
export function errorToMcpResult(err: unknown, toolName: string): McpResult {
  const message = err instanceof Error ? err.message : String(err);
  const stack = err instanceof Error ? err.stack : undefined;
  console.error(`[aws-mcp] handler '${toolName}' threw: ${message}`);
  if (stack) console.error(stack);
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    isError: true,
  };
}

/**
 * Log an unhandled promise rejection to stderr and keep serving. Installed on
 * the process in the entry-point block below.
 *
 * Without a handler, Node's default (`--unhandled-rejections=throw`) exits the
 * process, and the rejection that reaches it is not an exotic one: an
 * `aws_script` whose code calls `aws.call(...)` without awaiting it returns its
 * own result first, the CLI call then fails (a service name typo, an unknown
 * profile), and the rejection nobody awaited kills the server a beat AFTER the
 * model was told the call succeeded. Every tool disappears from the session
 * until the host restarts it. Measured over real MCP stdio on Node 22.22.2,
 * both for a name that fails validation locally and for a real `aws` CLI
 * failure (an unknown `--profile`): `tools/call aws_script` answers
 * `{"result":"returned"}`, then the next `tools/list` gets no reply at all and
 * the process has exited 1. With this handler both keep serving, on Node and
 * under oam 0.16.1 / 0.16.2.
 *
 * Process-level rather than a fix in the aws_script bridge: the bridge can only
 * mark its OWN promises handled, which still leaves a script's bare
 * `Promise.reject()` fatal -- and the `void promise.finally(...)` in sso.ts's
 * login dedupe, whose discarded derived promise re-rejects if
 * `doStartSsoLogin` ever rejects. An availability bug this cheap to survive
 * should cost a stderr line, not the session.
 *
 * `uncaughtException` deliberately gets NO equivalent. A synchronous throw that
 * unwound to the top left the code that threw it part-way through its work, and
 * a server that keeps answering from torn state is worse than one the host
 * restarts. A rejected promise is the opposite: a value nobody read.
 *
 * Classified with `types.isNativeError` as well as `instanceof Error`, because
 * the motivating reason fails the `instanceof` test. The aws_script bridge
 * re-throws bridge failures as the script realm's own `Error` (`wrapForRealm` in
 * tools/script.ts, `new fresh.Error(...)`), a different constructor from this
 * realm's, so an `instanceof`-only check would fall through to
 * `String(reason)` -- printing "Error: <message>" and no stack -- for exactly
 * the case this handler exists for.
 *
 * Non-error reasons go through `String(reason)` and are never `inspect`ed, for
 * the same reason errorToMcpResult logs message + stack only: a rejected
 * AwsCallResult-shaped value would otherwise dump rawStdout / rawStderr into
 * operator stderr.
 */
export function logUnhandledRejection(reason: unknown): void {
  const err = types.isNativeError(reason) || reason instanceof Error ? reason : undefined;
  console.error(`[aws-mcp] unhandled promise rejection (server kept running): ${err ? err.message : String(reason)}`);
  if (typeof err?.stack === "string") console.error(err.stack);
}

// Injected at build time by esbuild; falls back to reading package.json for
// plain-tsc builds.
//
// Uses the STATIC createRequire import above, not a dynamic
// `(await import("node:module"))`. The dynamic form was a top-level await --
// which contradicts the deliberately TLA-free `server.connect().then()` form at
// the bottom of this file, whose whole point is that the CJS bundle built for
// the oam binary can't express top-level await. esbuild folds this ternary to `true ? "x" : ...`
// but KEEPS the dead branch, and it used to rewrite the dynamic import to a bare
// `null`, emitting `null.createRequire(...)`. So the fallback was dead code that
// would also have thrown a TypeError had it ever run in a bundled build -- which
// is every build we ship (package.json `files` publishes only the esbuild output).
declare const __VERSION__: string | undefined;
const version =
  typeof __VERSION__ !== "undefined"
    ? __VERSION__
    : (createRequire(import.meta.url)("../package.json") as { version: string }).version;

/**
 * realpath plus a platform-appropriate case fold, or undefined when the path
 * cannot be resolved. Windows paths fold to lower case because the filesystem
 * is case-insensitive there.
 */
function canonicalPath(p: string): string | undefined {
  try {
    const real = realpathSync(p);
    return process.platform === "win32" ? real.toLowerCase() : real;
  } catch {
    return undefined;
  }
}

// True when this module is the process entry point (run as the `aws-mcp` bin),
// false when it's imported (e.g. by index.test.js for the exported pure
// functions). Gates the stdio-server bootstrap below so importing the module
// doesn't connect a transport or print the ready line as a side effect.
//
// A FALSE NEGATIVE here is this server's worst failure mode: no transport is
// connected, nothing is printed, the process just sits there, and the MCP host
// hangs on a handshake that will never be answered. The exact-string URL
// compare alone produces one in two real situations -- a SYMLINKED bin (a
// package manager or a hand-rolled /usr/local/bin link pointing here) and
// Windows drive-letter case drift between launchers (`c:\...` vs `C:\...`) --
// where argv[1] genuinely IS this module. So resolve both sides through
// realpath before concluding otherwise, and when the answer is still "not the
// entry point", say why on stderr instead of vanishing.
const isEntryPoint = (() => {
  const entry = process.argv[1];
  // No argv[1] at all: `node -e`, a REPL, an embedder. Genuinely not an
  // entry point and not worth a diagnostic.
  if (!entry) return false;
  if (import.meta.url === pathToFileURL(entry).href) return true;

  let self: string | undefined;
  try {
    self = import.meta.url ? canonicalPath(fileURLToPath(import.meta.url)) : undefined;
  } catch {
    self = undefined;
  }
  const target = canonicalPath(entry);

  if (self !== undefined && target !== undefined) {
    if (self === target) return true;
    // Two genuinely different files. Overwhelmingly this is the intended
    // case -- a test importing the module -- so only speak up when argv[1]
    // carries OUR filename, which means someone meant to run this server and
    // started a different copy of it. Warning on every import would be noise.
    if (basename(self) === basename(target)) {
      console.error(
        `[aws-mcp] not starting: the process entry point (${target}) is a different file from this module (${self}). ` +
          "Launch the installed dist/index.js, or go through the aws-mcp bin.",
      );
    }
    return false;
  }

  // One side would not resolve: a deleted or unreadable path, or an empty
  // import.meta.url. Neither answer is provable, and guessing
  // "not the entry point" costs a silent hang -- so report it.
  console.error(
    `[aws-mcp] could not resolve the entry point (argv[1]=${entry}, module=${import.meta.url || "<empty>"}); ` +
      "not starting the stdio server. If your MCP host is waiting on a handshake, this is why.",
  );
  return false;
})();

const subcommand = process.argv[2];
if (isEntryPoint && (subcommand === "version" || subcommand === "--version")) {
  console.log(version);
  process.exit(0);
}

const allTools: readonly Tool[] = [
  ...authTools,
  ...sessionTools,
  ...callTools,
  ...profilesTools,
  ...ssoSetupTools,
  ...paginateTools,
  ...assumeTools,
  ...logsTools,
  ...metricsTools,
  ...resourceTools,
  ...multiRegionTools,
  ...multiAccountTools,
  ...iamSimulateTools,
  ...lambdaTools,
  ...docsTools,
  ...scriptTools,
];

// Re-exported so tests can import the exact array the registration loop below
// iterates -- a "tool count" assertion against this export catches both
// (a) a new tool file exported with an empty array, and (b) a typo where
// index.ts references a non-existent array name (the spread would throw at
// module load). Not exposed via the MCP surface.
export { allTools };

/**
 * Tool names appearing more than once in `tools`, in first-seen order.
 *
 * Exported so the registry test can exercise the detector on synthetic input
 * rather than only through the (hopefully always empty) real registry.
 */
export function findDuplicateToolNames(tools: readonly Tool[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const tool of tools) {
    if (seen.has(tool.name)) duplicates.add(tool.name);
    seen.add(tool.name);
  }
  return [...duplicates];
}

// Fail loudly on a duplicate tool name. server.tool() is keyed by name, so a
// second registration of an existing name REPLACES the first: the shadowed
// tool stays in allTools, still counts toward the ready line's tool total, and
// is simply unreachable over MCP. Nothing in the SDK complains.
//
// This runs at module load, outside the isEntryPoint gate, so a merge that
// collides two names breaks the test run as well as the server rather than
// shipping a tool that silently does not exist.
const duplicateToolNames = findDuplicateToolNames(allTools);
if (duplicateToolNames.length > 0) {
  throw new Error(
    `[aws-mcp] duplicate tool name(s) in the registry: ${duplicateToolNames.join(", ")}. ` +
      "server.tool() is keyed by name, so the later registration would silently shadow the earlier one. " +
      "Rename one of them in its tools/*.ts module.",
  );
}

/**
 * Each tool's declared top-level argument names, keyed by tool name: the
 * schema keys server.tool() registers, so the request guard and the zod strip
 * agree on what "undeclared" means.
 */
export function declaredArgumentsByTool(tools: readonly Tool[]): Map<string, Set<string>> {
  return new Map(tools.map((tool) => [tool.name, new Set(Object.keys(tool.inputSchema.shape))]));
}

/**
 * Ask Windows to stop searching the current directory when it resolves a bare
 * executable name, unless the host already asked.
 *
 * Without `NoDefaultCurrentDirectoryInExePath`, Windows looks in the process's
 * current directory BEFORE `PATH`, so an `aws.exe` sitting in whatever
 * directory the host started this server in -- often the open project -- runs
 * instead of the AWS CLI, with the caller's AWS environment. Measured through
 * the shipped `runAwsCall` on Node 22.22.2: a planted copy of node.exe named
 * `aws.exe` ran; oam 0.16.2 never searched the working directory. Claude Code
 * sets the variable for itself, but hosts on the MCP SDK's default stdio
 * transport commonly pass only a short list of variables that does not include
 * it, and start the server in their own working directory.
 *
 * Setting it at run time is enough, and it is enough for the `aws` children
 * too: Windows evaluates the setting in the PARENT at spawn time, so a child
 * given an explicit `env` that omits the variable is still covered (verified on
 * Node 22.22.2 -- the planted binary ran with the variable deleted and the real
 * CLI ran once it was assigned). The CLI's own helpers inherit the variable
 * through the environment, so a planted `session-manager-plugin.exe` no longer
 * resolves from the working directory either.
 *
 * `env` and `platform` are parameters so the unit tests can drive both branches
 * on any host. The existing-value check goes through envLookup, which matches
 * every casing on win32: a plain object is case-sensitive where win32's own
 * `process.env` is not, and a host may have set any casing.
 *
 * 2.4.0's absolute-path resolver makes this redundant for the calls this server
 * makes itself. It stays as defense in depth, and because it also covers the
 * bare names the CLI resolves.
 */
export function hardenWindowsExeSearch(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== "win32") return;
  if (envLookup(env, "NoDefaultCurrentDirectoryInExePath", platform) !== undefined) return;
  env.NoDefaultCurrentDirectoryInExePath = "1";
}

// Only bootstrap the stdio server when run as the bin entry point. When the
// module is imported (e.g. by index.test.js for toMcpResult/errorToMcpResult),
// skip connecting a transport and printing the ready line.
if (isEntryPoint) {
  // First, before any tool can spawn anything.
  hardenWindowsExeSearch();

  // Then the availability backstop, before a transport exists to accept the
  // call that could leave a promise rejected. Installed here rather than at
  // module load so importing this module never changes the host process's
  // rejection semantics -- including the test runner's, which must keep
  // failing on an unhandled rejection.
  process.on("unhandledRejection", logUnhandledRejection);

  const server = new McpServer(
    {
      name: "@yawlabs/aws-mcp",
      // The display name hosts and registries show. `name` stays the package id
      // that clients match on; without a `title` the spec says to fall back to it,
      // and "AWS MCP Server" -- what server.json used to carry -- is character for
      // character AWS's own product name, so a registry listing both showed two
      // different servers under one label.
      title: "Yaw Labs AWS MCP",
      version,
    },
    // Routing guidance only; see server-instructions.ts for the byte ceiling.
    { instructions: SERVER_INSTRUCTIONS },
  );

  for (const tool of allTools) {
    server.tool(tool.name, tool.description, tool.inputSchema.shape, tool.annotations, async (input, extra) => {
      try {
        return toMcpResult(await tool.handler(input, buildToolContext(extra)));
      } catch (err) {
        return errorToMcpResult(err, tool.name);
      }
    });
  }

  const transport = new StdioServerTransport();
  // Refuse a tools/call whose UNDECLARED arguments are bulky (a 1 MB string
  // under a key the tool does not take) with a JSON-RPC error, before McpServer
  // strips them unread. Declared arguments are never measured, so large real
  // inputs are unaffected; see request-guard.ts.
  guardUndeclaredArguments(transport, declaredArgumentsByTool(allTools));
  // When the client goes away, take any in-flight `aws sso login` children and
  // their timers with us, so a browser-login poll does not outlive the session
  // as an orphan. Two signals, because the SDK's stdio transport does not close
  // itself on stdin EOF: the protocol's onclose (an explicit close), and stdin
  // ending (the host exited or closed the pipe). Whichever fires first runs it,
  // once. No process.exit here: the event loop drains and the process ends on
  // its own once nothing is left holding it open.
  let loginSessionsShutDown = false;
  const onClientGone = (): void => {
    if (loginSessionsShutDown) return;
    loginSessionsShutDown = true;
    shutdownLoginSessions();
  };
  server.server.onclose = onClientGone;
  process.stdin.once("end", onClientGone);
  process.stdin.once("close", onClientGone);
  // Non-top-level-await form so the CJS bundle (esbuild, for the oam binary)
  // builds -- CJS output cannot emit top-level await.
  server
    .connect(transport)
    .then(() => {
      console.error(`@yawlabs/aws-mcp v${version} ready (${allTools.length} tools)`);
    })
    .catch((err: unknown) => {
      process.stderr.write(`aws-mcp: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
