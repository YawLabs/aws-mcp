import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { MAX_REGIONS } from "./multi-region.js";
import { paginateTools } from "./paginate.js";
import { buildPaginateAll, runScript, type ScriptHandlers, type ScriptTimers, scriptTools } from "./script.js";
import type { Tool } from "./tool.js";

/**
 * Values returned from the vm sandbox carry the vm realm's prototypes, not
 * the outer realm's, so `assert.deepEqual` (strict) rejects them even when
 * structurally identical. JSON round-trip strips the prototype so assertions
 * compare plain values.
 */
function plain<T>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}

const tool = scriptTools.find((t) => t.name === "aws_script");
if (!tool) throw new Error("scriptTools missing aws_script");

/**
 * Build a fresh mock handler set per test. Each method records the calls it
 * received and returns whatever the test scripted. Tests that don't supply a
 * handler get a default that throws -- catching scripts that reach for tools
 * the test didn't intend to mock.
 */
// Partial one level deeper than `Partial<ScriptHandlers>` for the nested
// groups: a plain Partial leaves `resource` / `docs` all-or-nothing, so every
// test stubbing one resource verb had to spell out the other five -- and
// adding a verb to the bridge then broke each of those literals. The merge
// below already treats each key independently.
type MockOverrides = Partial<Omit<ScriptHandlers, "resource" | "docs">> & {
  resource?: Partial<ScriptHandlers["resource"]>;
  docs?: Partial<ScriptHandlers["docs"]>;
};

function makeMockHandlers(overrides: MockOverrides = {}): {
  handlers: ScriptHandlers;
  calls: { method: string; input: unknown }[];
} {
  const calls: { method: string; input: unknown }[] = [];
  const record = (method: string, fn: (input: unknown) => Promise<unknown>) => async (input: unknown) => {
    calls.push({ method, input });
    return fn(input);
  };
  const notImpl = (name: string) => async () => {
    throw new Error(`mock: ${name} not stubbed`);
  };
  const defaults: ScriptHandlers = {
    call: notImpl("call"),
    paginate: notImpl("paginate"),
    paginateAll: notImpl("paginateAll"),
    logsTail: notImpl("logsTail"),
    metricsQuery: notImpl("metricsQuery"),
    iamSimulate: notImpl("iamSimulate"),
    multiRegion: notImpl("multiRegion"),
    assumeRole: notImpl("assumeRole"),
    resource: {
      get: notImpl("resource.get"),
      list: notImpl("resource.list"),
      create: notImpl("resource.create"),
      update: notImpl("resource.update"),
      delete: notImpl("resource.delete"),
      status: notImpl("resource.status"),
      diff: notImpl("resource.diff"),
    },
    docs: {
      search: notImpl("docs.search"),
      read: notImpl("docs.read"),
    },
  };
  const merged: ScriptHandlers = {
    call: overrides.call ? record("call", overrides.call) : defaults.call,
    paginate: overrides.paginate ? record("paginate", overrides.paginate) : defaults.paginate,
    paginateAll: overrides.paginateAll
      ? (record(
          "paginateAll",
          overrides.paginateAll as (input: unknown) => Promise<unknown>,
        ) as ScriptHandlers["paginateAll"])
      : defaults.paginateAll,
    logsTail: overrides.logsTail ? record("logsTail", overrides.logsTail) : defaults.logsTail,
    metricsQuery: overrides.metricsQuery ? record("metricsQuery", overrides.metricsQuery) : defaults.metricsQuery,
    iamSimulate: overrides.iamSimulate ? record("iamSimulate", overrides.iamSimulate) : defaults.iamSimulate,
    multiRegion: overrides.multiRegion ? record("multiRegion", overrides.multiRegion) : defaults.multiRegion,
    assumeRole: overrides.assumeRole ? record("assumeRole", overrides.assumeRole) : defaults.assumeRole,
    resource: {
      get: overrides.resource?.get ? record("resource.get", overrides.resource.get) : defaults.resource.get,
      list: overrides.resource?.list ? record("resource.list", overrides.resource.list) : defaults.resource.list,
      create: overrides.resource?.create
        ? record("resource.create", overrides.resource.create)
        : defaults.resource.create,
      update: overrides.resource?.update
        ? record("resource.update", overrides.resource.update)
        : defaults.resource.update,
      delete: overrides.resource?.delete
        ? record("resource.delete", overrides.resource.delete)
        : defaults.resource.delete,
      status: overrides.resource?.status
        ? record("resource.status", overrides.resource.status)
        : defaults.resource.status,
      diff: overrides.resource?.diff ? record("resource.diff", overrides.resource.diff) : defaults.resource.diff,
    },
    docs: {
      search: overrides.docs?.search ? record("docs.search", overrides.docs.search) : defaults.docs.search,
      read: overrides.docs?.read ? record("docs.read", overrides.docs.read) : defaults.docs.read,
    },
  };
  return { handlers: merged, calls };
}

describe("aws_script schema", () => {
  it("accepts a minimal call with just code", () => {
    const r = tool.inputSchema.safeParse({ code: "return 1;" });
    assert.equal(r.success, true);
  });

  it("rejects empty code", () => {
    const r = tool.inputSchema.safeParse({ code: "" });
    assert.equal(r.success, false);
  });

  it("accepts an explicit timeoutMs", () => {
    const r = tool.inputSchema.safeParse({ code: "return 1;", timeoutMs: 5000 });
    assert.equal(r.success, true);
  });

  it("rejects timeoutMs above the 5-minute hard cap", () => {
    const r = tool.inputSchema.safeParse({ code: "return 1;", timeoutMs: 10 * 60_000 });
    assert.equal(r.success, false);
  });
});

describe("runScript synchronous evaluation", () => {
  it("returns the value of a `return` statement", async () => {
    const { handlers } = makeMockHandlers();
    const r = await runScript({ code: "return 42;" }, handlers);
    assert.equal(r.data, 42);
  });

  it("returns undefined when no explicit return", async () => {
    const { handlers } = makeMockHandlers();
    const r = await runScript({ code: "1 + 1;" }, handlers);
    assert.equal(r.data, undefined);
  });

  it("captures console.log lines into the logs array", async () => {
    const { handlers } = makeMockHandlers();
    const r = await runScript(
      {
        code: `
          console.log("hello", "world");
          console.warn({ a: 1 });
          return "done";
        `,
      },
      handlers,
    );
    assert.equal(r.data, "done");
    assert.equal(r.logs.length, 2);
    assert.ok(r.logs[0].includes("hello world"));
    assert.ok(r.logs[1].includes('{"a":1}'));
  });
});

describe("runScript with mocked AWS tools", () => {
  it("invokes aws.call and returns the data", async () => {
    const { handlers, calls } = makeMockHandlers({
      call: async (input) => ({
        command: "aws s3api list-buckets",
        result: { Buckets: [{ Name: input ? "b1" : "?" }] },
      }),
    });
    const r = await runScript(
      {
        code: `
          const r = await aws.call({ service: "s3api", operation: "list-buckets" });
          return r.result.Buckets[0].Name;
        `,
      },
      handlers,
    );
    assert.equal(r.data, "b1");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "call");
  });

  it("propagates tool errors as thrown JS Errors caught by user try/catch", async () => {
    const { handlers } = makeMockHandlers({
      call: async () => {
        throw new Error("AccessDenied");
      },
    });
    const r = await runScript(
      {
        code: `
          try {
            await aws.call({ service: "ec2", operation: "describe-instances" });
            return "unreachable";
          } catch (e) {
            return "caught: " + e.message;
          }
        `,
      },
      handlers,
    );
    assert.equal(r.data, "caught: AccessDenied");
  });

  it("chains multiple tool calls and aggregates results", async () => {
    let getCount = 0;
    const { handlers, calls } = makeMockHandlers({
      resource: {
        list: async () => ({
          resources: [{ identifier: "fn1" }, { identifier: "fn2" }, { identifier: "fn3" }],
        }),
        get: async (input) => {
          getCount++;
          const id = (input as { identifier: string }).identifier;
          return { properties: { FunctionName: id, MemorySize: getCount * 256 } };
        },
        create: async () => ({}),
        update: async () => ({}),
        delete: async () => ({}),
        status: async () => ({}),
      },
    });
    const r = await runScript(
      {
        code: `
          const listed = await aws.resource.list({ typeName: "AWS::Lambda::Function" });
          const out = [];
          for (const r of listed.resources) {
            const cfg = await aws.resource.get({ typeName: "AWS::Lambda::Function", identifier: r.identifier });
            if (cfg.properties.MemorySize > 256) out.push(cfg.properties.FunctionName);
          }
          return out;
        `,
      },
      handlers,
    );
    assert.deepEqual(plain(r.data), ["fn2", "fn3"]);
    // 1 list + 3 get
    assert.equal(calls.length, 4);
  });
});

describe("runScript sandbox isolation", () => {
  it("does not expose require / process / fs / globalThis", async () => {
    const { handlers } = makeMockHandlers();
    const r = await runScript(
      {
        code: `
          const present = {
            require: typeof require,
            process: typeof process,
            globalThis: typeof globalThis,
            Buffer: typeof Buffer,
            setTimeout: typeof setTimeout,
          };
          return present;
        `,
      },
      handlers,
    );
    const present = plain(r.data) as Record<string, string>;
    assert.equal(present.require, "undefined");
    assert.equal(present.process, "undefined");
    assert.equal(present.globalThis, "undefined");
    assert.equal(present.Buffer, "undefined");
    assert.equal(present.setTimeout, "undefined");
  });

  it("disables eval and new Function (codeGeneration.strings = false)", async () => {
    const { handlers } = makeMockHandlers();
    const r = await runScript(
      {
        code: `
          let evalBlocked = false;
          try { eval("1+1"); } catch (e) { evalBlocked = true; }
          let funcBlocked = false;
          try { new Function("return 1")(); } catch (e) { funcBlocked = true; }
          return { evalBlocked, funcBlocked };
        `,
      },
      handlers,
    );
    assert.deepEqual(plain(r.data), { evalBlocked: true, funcBlocked: true });
  });

  it("script-side prototype pollution does NOT leak to host Object.prototype", async () => {
    const { handlers } = makeMockHandlers();
    // Make sure host is clean going in. If a previous run leaked, fail loudly.
    assert.equal(
      (Object.prototype as Record<string, unknown>).polluted_by_aws_script,
      undefined,
      "host Object.prototype is dirty before the test runs -- earlier leak?",
    );
    const r = await runScript(
      {
        code: `
          Object.prototype.polluted_by_aws_script = "yes";
          // From inside the sandbox, the script's own Object IS polluted.
          const innerSees = ({}).polluted_by_aws_script;
          return innerSees;
        `,
      },
      handlers,
    );
    // The sandbox's own realm sees the pollution -- that's expected.
    assert.equal(r.data, "yes");
    // The host's Object.prototype must NOT see it.
    assert.equal(
      (Object.prototype as Record<string, unknown>).polluted_by_aws_script,
      undefined,
      "sandbox prototype pollution leaked into host Object.prototype",
    );
  });

  it("does not expose fetch / Request / Response / Headers / AbortController / AbortSignal", async () => {
    const { handlers } = makeMockHandlers();
    const r = await runScript(
      {
        code: `
          return {
            fetch: typeof fetch,
            Request: typeof Request,
            Response: typeof Response,
            Headers: typeof Headers,
            AbortController: typeof AbortController,
            AbortSignal: typeof AbortSignal,
          };
        `,
      },
      handlers,
    );
    assert.deepEqual(plain(r.data), {
      fetch: "undefined",
      Request: "undefined",
      Response: "undefined",
      Headers: "undefined",
      AbortController: "undefined",
      AbortSignal: "undefined",
    });
  });

  it("realm-local Math / JSON / Date / Promise / console still work", async () => {
    const { handlers } = makeMockHandlers();
    const r = await runScript(
      {
        code: `
          const mathOk = Math.max(1, 2, 3) === 3 && typeof Math.PI === "number";
          const jsonOk = JSON.parse(JSON.stringify({ a: 1 })).a === 1;
          const dateOk = typeof (new Date()).getTime() === "number" && typeof Date.now() === "number";
          const promiseOk = (await Promise.resolve(7)) === 7;
          console.log("hello from realm");
          return { mathOk, jsonOk, dateOk, promiseOk };
        `,
      },
      handlers,
    );
    assert.deepEqual(plain(r.data), {
      mathOk: true,
      jsonOk: true,
      dateOk: true,
      promiseOk: true,
    });
    assert.ok(r.logs.some((l) => l.includes("hello from realm")));
  });
});

describe("runScript realm intrinsic contract", () => {
  // Pins the exact membership of the three global categories documented in
  // script.ts (the header comment + the inputSchema description):
  //   1. "available" Node-injected intrinsics (Intl/Atomics/SharedArrayBuffer/
  //      WebAssembly) -- present, but WebAssembly compile/instantiate is
  //      blocked by codeGeneration.wasm:false.
  //   2. "NOT injected" globals (URL, TextEncoder, crypto, ...) -- a BARE
  //      reference throws ReferenceError. (typeof would mask this as
  //      "undefined", so we reference each without typeof.)
  //   3. absent-or-shadowed globals (setInterval, clearTimeout, global,
  //      globalThis, ...) -- `typeof X` is "undefined". Only `globalThis` is
  //      actually shadowed (set to undefined in the context); the rest were
  //      never injected by createContext. `typeof` cannot tell those two
  //      cases apart, and this contract does not need it to.
  it("exposes the available intrinsics (Intl/Atomics/SharedArrayBuffer/WebAssembly)", async () => {
    const { handlers } = makeMockHandlers();
    const r = await runScript(
      {
        code: `
          return {
            Intl: typeof Intl,
            Atomics: typeof Atomics,
            SharedArrayBuffer: typeof SharedArrayBuffer,
            WebAssembly: typeof WebAssembly,
          };
        `,
      },
      handlers,
    );
    const present = plain(r.data) as Record<string, string>;
    assert.notEqual(present.Intl, "undefined", "Intl must be available");
    assert.notEqual(present.Atomics, "undefined", "Atomics must be available");
    assert.equal(present.SharedArrayBuffer, "function", "SharedArrayBuffer must be available");
    assert.notEqual(present.WebAssembly, "undefined", "WebAssembly must be available");
  });

  it("blocks WebAssembly.compile under codeGeneration.wasm:false", async () => {
    // codeGeneration.wasm:false makes WebAssembly.compile reject (the
    // returned promise rejects with a CompileError -- 'Wasm code generation
    // disallowed by embedder'). A bare un-awaited call surfaces the rejection
    // out-of-band, so we await it inside try/catch to capture it cleanly.
    const { handlers } = makeMockHandlers();
    const r = await runScript(
      {
        code: `
          let threw = false, name = "";
          try {
            // Minimal valid wasm magic+version header; compilation is refused
            // by the embedder before it ever parses the bytes.
            await WebAssembly.compile(new Uint8Array([0,97,115,109,1,0,0,0]));
          } catch (e) {
            threw = true; name = e && e.name;
          }
          return { threw, name };
        `,
      },
      handlers,
    );
    const out = plain(r.data) as { threw: boolean; name: string };
    assert.equal(out.threw, true, "WebAssembly.compile must throw/reject under wasm:false");
    assert.match(out.name, /CompileError/, "expected a CompileError from the disabled wasm codegen");
  });

  it("throws ReferenceError for the NOT-injected globals", async () => {
    // `import` is intentionally omitted from the probe list: dynamic import()
    // is blocked at the codeGeneration level (strings: false disables eval and
    // Function; wasm: false disables WebAssembly instantiation), so it fails
    // with a different error class (TypeError / EvalError / SyntaxError) rather
    // than a ReferenceError -- a distinct failure category, not a missing binding.
    const { handlers } = makeMockHandlers();
    const r = await runScript(
      {
        code: `
          // Bare reference (NOT typeof) so an absent binding throws rather
          // than reporting "undefined". Each must be a ReferenceError.
          const probe = (fn) => { try { fn(); return "no-throw"; } catch (e) { return e.name; } };
          return {
            URL: probe(() => URL),
            URLSearchParams: probe(() => URLSearchParams),
            TextEncoder: probe(() => TextEncoder),
            TextDecoder: probe(() => TextDecoder),
            crypto: probe(() => crypto),
            structuredClone: probe(() => structuredClone),
            EventTarget: probe(() => EventTarget),
            MessageChannel: probe(() => MessageChannel),
            performance: probe(() => performance),
            fs: probe(() => fs),
          };
        `,
      },
      handlers,
    );
    const out = plain(r.data) as Record<string, string>;
    for (const [name, result] of Object.entries(out)) {
      assert.equal(result, "ReferenceError", `${name} must throw ReferenceError when referenced`);
    }
  });

  it("reports the absent-or-shadowed globals as typeof 'undefined'", async () => {
    // `globalThis` is shadowed to undefined in the context (script.ts's
    // Object.assign onto ctx); the others are simply absent from a bare
    // createContext({}). Either way `typeof` reports "undefined".
    const { handlers } = makeMockHandlers();
    const r = await runScript(
      {
        code: `
          return {
            setInterval: typeof setInterval,
            setImmediate: typeof setImmediate,
            clearTimeout: typeof clearTimeout,
            clearInterval: typeof clearInterval,
            clearImmediate: typeof clearImmediate,
            queueMicrotask: typeof queueMicrotask,
            global: typeof global,
            globalThis: typeof globalThis,
            BroadcastChannel: typeof BroadcastChannel,
          };
        `,
      },
      handlers,
    );
    const out = plain(r.data) as Record<string, string>;
    for (const [name, t] of Object.entries(out)) {
      assert.equal(t, "undefined", `${name} must be absent or shadowed to undefined`);
    }
  });
});

describe("runScript paginateAll", () => {
  it("loops aws_paginate until hasMore=false and concatenates items", async () => {
    let page = 0;
    const pageData = [
      { result: ["a", "b"], nextToken: "t1", hasMore: true },
      { result: ["c"], nextToken: "t2", hasMore: true },
      { result: ["d", "e"], nextToken: null, hasMore: false },
    ];
    let paginateCalls = 0;
    const fakePaginateTool: Tool = {
      name: "aws_paginate",
      description: "",
      annotations: {},
      inputSchema: z.object({}) as unknown as Tool["inputSchema"],
      handler: async () => {
        paginateCalls++;
        return { ok: true, data: pageData[page++] };
      },
    };
    const { handlers } = makeMockHandlers();
    const customHandlers: ScriptHandlers = {
      ...handlers,
      paginateAll: buildPaginateAll(fakePaginateTool),
    };
    const r = await runScript(
      {
        code: `
          const all = await aws.paginateAll({ service: "s3api", operation: "list-objects-v2", query: "Contents[].Key" });
          return all.items;
        `,
      },
      customHandlers,
    );
    assert.deepEqual(plain(r.data), ["a", "b", "c", "d", "e"]);
    assert.equal(paginateCalls, 3);
  });

  it("respects maxPages safety cap", async () => {
    let paginateCalls = 0;
    const fakePaginateTool: Tool = {
      name: "aws_paginate",
      description: "",
      annotations: {},
      inputSchema: z.object({}) as unknown as Tool["inputSchema"],
      handler: async () => {
        paginateCalls++;
        return { ok: true, data: { result: [paginateCalls], nextToken: `t${paginateCalls}`, hasMore: true } };
      },
    };
    const { handlers } = makeMockHandlers();
    const customHandlers: ScriptHandlers = {
      ...handlers,
      paginateAll: buildPaginateAll(fakePaginateTool),
    };
    const r = await runScript(
      {
        code: `
          const all = await aws.paginateAll({
            service: "s3api", operation: "list-objects-v2", maxPages: 3
          });
          return all.pages;
        `,
      },
      customHandlers,
    );
    assert.equal(r.data, 3);
    assert.equal(paginateCalls, 3);
  });

  it("terminates when a page reports hasMore:true but a null nextToken", async () => {
    // The loop in buildPaginateAll breaks on a false hasMore OR a missing
    // nextToken.
    // A page that claims hasMore:true but hands back a null nextToken would
    // loop forever on the same token if the nextToken guard were missing --
    // assert it stops after the first page.
    let paginateCalls = 0;
    const fakePaginateTool: Tool = {
      name: "aws_paginate",
      description: "",
      annotations: {},
      inputSchema: z.object({}) as unknown as Tool["inputSchema"],
      handler: async () => {
        paginateCalls++;
        return { ok: true, data: { result: ["only-page"], nextToken: null, hasMore: true } };
      },
    };
    const { handlers } = makeMockHandlers();
    const customHandlers: ScriptHandlers = { ...handlers, paginateAll: buildPaginateAll(fakePaginateTool) };
    const r = await runScript(
      {
        code: `
          const all = await aws.paginateAll({ service: "s3api", operation: "list-objects-v2" });
          return { items: all.items, pages: all.pages };
        `,
      },
      customHandlers,
    );
    assert.deepEqual(plain(r.data), { items: ["only-page"], pages: 1 });
    assert.equal(paginateCalls, 1, "a null nextToken must stop the loop after one page");
  });

  it("clamps a caller maxPages above MAX_PAGES_HARD_CAP (1000)", async () => {
    // buildPaginateAll clamps maxPages to [1, MAX_PAGES_HARD_CAP]. A
    // caller asking for 5000 pages against an endless paginator must be
    // clamped to exactly 1000 calls -- the hard cap, not the requested value.
    let paginateCalls = 0;
    const fakePaginateTool: Tool = {
      name: "aws_paginate",
      description: "",
      annotations: {},
      inputSchema: z.object({}) as unknown as Tool["inputSchema"],
      handler: async () => {
        paginateCalls++;
        // Always more pages -- only the hard cap can stop the loop.
        return { ok: true, data: { result: [paginateCalls], nextToken: `t${paginateCalls}`, hasMore: true } };
      },
    };
    const { handlers } = makeMockHandlers();
    const customHandlers: ScriptHandlers = { ...handlers, paginateAll: buildPaginateAll(fakePaginateTool) };
    const r = await runScript(
      {
        code: `
          const all = await aws.paginateAll({ service: "s3api", operation: "list-objects-v2", maxPages: 5000 });
          return all.pages;
        `,
      },
      customHandlers,
    );
    assert.equal(r.data, 1000, "maxPages above the hard cap must clamp to 1000");
    assert.equal(paginateCalls, 1000);
  });

  it("floors maxPages at 1 so maxPages:0 still fetches a page", async () => {
    // The clamp used to be ceiling-only, so `maxPages: 0` skipped the loop
    // and returned {items: [], pages: 0} as a SUCCESS -- indistinguishable
    // from "the list is empty".
    let paginateCalls = 0;
    const fakePaginateTool: Tool = {
      name: "aws_paginate",
      description: "",
      annotations: {},
      inputSchema: z.object({}) as unknown as Tool["inputSchema"],
      handler: async () => {
        paginateCalls++;
        return { ok: true, data: { result: ["a"], nextToken: null, hasMore: false } };
      },
    };
    const { handlers } = makeMockHandlers();
    const customHandlers: ScriptHandlers = { ...handlers, paginateAll: buildPaginateAll(fakePaginateTool) };
    const r = await runScript(
      {
        code: `
          return await aws.paginateAll({ service: "s3api", operation: "list-objects-v2", maxPages: 0 });
        `,
      },
      customHandlers,
    );
    assert.deepEqual(plain(r.data), { items: ["a"], pages: 1, count: 1, hasMore: false, nextToken: null });
    assert.equal(paginateCalls, 1);
  });

  /** A paginator that always has another page, so only maxPages can stop it. */
  function endlessPaginator(): { tool: Tool; calls: () => number } {
    let n = 0;
    return {
      calls: () => n,
      tool: {
        name: "aws_paginate",
        description: "",
        annotations: {},
        inputSchema: z.object({}) as unknown as Tool["inputSchema"],
        handler: async () => {
          n++;
          return { ok: true, data: { result: [n], nextToken: `t${n}`, hasMore: true } };
        },
      },
    };
  }

  it("says hasMore:true with the resume token when it stops at maxPages", async () => {
    // The silent truncation: at the default 50 pages x 100 items a large
    // bucket came back as exactly 5000 keys with nothing saying it was partial.
    const p = endlessPaginator();
    const out = (await buildPaginateAll(p.tool)({ service: "s3api", operation: "list-objects-v2", maxPages: 3 })) as {
      count: number;
      hasMore: boolean;
      nextToken: string | null;
    };
    assert.equal(out.count, 3);
    assert.equal(out.hasMore, true, "a capped run must report that more pages exist");
    assert.equal(out.nextToken, "t3", "the token of the LAST page fetched, so the caller can resume");
  });

  it("stops at the documented default of 50 pages and reports it", async () => {
    const p = endlessPaginator();
    const out = (await buildPaginateAll(p.tool)({ service: "s3api", operation: "list-objects-v2" })) as {
      pages: number;
      hasMore: boolean;
    };
    assert.equal(out.pages, 50);
    assert.equal(p.calls(), 50);
    assert.equal(out.hasMore, true);
  });

  it("reports hasMore:false and nextToken:null when the list really ended", async () => {
    let page = 0;
    const pages = [
      { result: ["a"], nextToken: "t1", hasMore: true },
      { result: ["b"], nextToken: null, hasMore: false },
    ];
    const t: Tool = {
      name: "aws_paginate",
      description: "",
      annotations: {},
      inputSchema: z.object({}) as unknown as Tool["inputSchema"],
      handler: async () => ({ ok: true, data: pages[page++] }),
    };
    const out = await buildPaginateAll(t)({ service: "s3api", operation: "list-objects-v2" });
    assert.deepEqual(out, { items: ["a", "b"], pages: 2, count: 2, hasMore: false, nextToken: null });
  });

  it("falls back to the default for a non-finite maxPages instead of fetching nothing", async () => {
    // Math.max(1, Math.min(NaN, 1000)) is NaN and `i < NaN` is false, so a
    // NaN (cfg.limit * 2 with no cfg.limit) used to return {items: [],
    // pages: 0} as a success without any AWS call -- the case the floor of 1
    // was meant to close.
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, "5" as unknown as number]) {
      const p = endlessPaginator();
      const out = (await buildPaginateAll(p.tool)({
        service: "s3api",
        operation: "list-objects-v2",
        maxPages: bad,
      })) as { pages: number };
      assert.equal(out.pages, 50, `maxPages ${String(bad)} must fall back to the default`);
    }
  });

  it("turns a missing argument into the paginate schema's error, not a host TypeError", async () => {
    const t: Tool = {
      name: "aws_paginate",
      description: "",
      annotations: {},
      inputSchema: z.object({ service: z.string(), operation: z.string() }) as unknown as Tool["inputSchema"],
      handler: async () => ({ ok: true, data: { result: [], nextToken: null, hasMore: false } }),
    };
    const { handlers } = makeMockHandlers();
    const r = await runScript(
      {
        code: `try { await aws.paginateAll(); return "NO THROW"; } catch (e) { return e.message; }`,
      },
      { ...handlers, paginateAll: buildPaginateAll(t) },
    );
    assert.match(String(r.data), /Invalid input for 'aws_paginate'.*service/);
  });
});

describe("runScript cross-realm error bridging", () => {
  it("a thrown host Error appears as `e instanceof Error` inside the script", async () => {
    // Load-bearing assertion for the v0.9.2 realm-isolation fix: bridge
    // handlers throw host-realm Error instances, but the sandbox sees a
    // fresh `Error` extracted from the realm. Without the wrapForRealm
    // shim, `e instanceof Error` is FALSE inside the script -- breaking
    // the documented try/catch pattern.
    const { handlers } = makeMockHandlers({
      call: async () => {
        throw new Error("AccessDenied");
      },
    });
    const r = await runScript(
      {
        code: `
          try {
            await aws.call({ service: "ec2", operation: "describe-instances" });
            return { reached: true };
          } catch (e) {
            return {
              isError: e instanceof Error,
              message: e.message,
              hasName: typeof e.name === "string",
            };
          }
        `,
      },
      handlers,
    );
    const out = plain(r.data) as { isError: boolean; message: string; hasName: boolean };
    assert.equal(out.isError, true, "e instanceof Error must be true inside the script");
    assert.equal(out.message, "AccessDenied");
    assert.equal(out.hasName, true);
  });

  it("propagates custom error props (rawBody, toolName) across the realm boundary", async () => {
    const { handlers } = makeMockHandlers({
      call: async () => {
        const e = new Error("ToolFailed") as Error & { rawBody?: string; toolName?: string };
        e.rawBody = "<xml>boom</xml>";
        e.toolName = "aws_call";
        throw e;
      },
    });
    const r = await runScript(
      {
        code: `
          try {
            await aws.call({ service: "ec2", operation: "describe-instances" });
            return null;
          } catch (e) {
            return { message: e.message, rawBody: e.rawBody, toolName: e.toolName };
          }
        `,
      },
      handlers,
    );
    assert.deepEqual(plain(r.data), {
      message: "ToolFailed",
      rawBody: "<xml>boom</xml>",
      toolName: "aws_call",
    });
  });

  it("non-Error throws (strings, primitives) pass through unchanged", async () => {
    const { handlers } = makeMockHandlers({
      call: async () => {
        throw "plain string boom";
      },
    });
    const r = await runScript(
      {
        code: `
          try {
            await aws.call({ service: "ec2", operation: "describe-instances" });
            return null;
          } catch (e) {
            return { type: typeof e, value: e, isError: e instanceof Error };
          }
        `,
      },
      handlers,
    );
    const out = plain(r.data) as { type: string; value: unknown; isError: boolean };
    assert.equal(out.type, "string");
    assert.equal(out.value, "plain string boom");
    assert.equal(out.isError, false);
  });

  it("bridges a NESTED binding error (aws.resource.*) across the realm with custom props", async () => {
    // wrapForRealm is applied to every nested binding too, not just the
    // top-level aws.call. An error thrown from aws.resource.get must arrive
    // in-realm as `instanceof Error` with its custom props (rawBody,
    // toolName) copied -- same contract as aws.call (runScript's wrapForRealm).
    const { handlers } = makeMockHandlers({
      resource: {
        get: async () => {
          const e = new Error("ResourceNotFound") as Error & { rawBody?: string; toolName?: string };
          e.rawBody = "<error>missing</error>";
          e.toolName = "aws_resource_get";
          throw e;
        },
        list: async () => ({}),
        create: async () => ({}),
        update: async () => ({}),
        delete: async () => ({}),
        status: async () => ({}),
      },
    });
    const r = await runScript(
      {
        code: `
          try {
            await aws.resource.get({ typeName: "AWS::Lambda::Function", identifier: "fn1" });
            return null;
          } catch (e) {
            return { isError: e instanceof Error, message: e.message, rawBody: e.rawBody, toolName: e.toolName };
          }
        `,
      },
      handlers,
    );
    assert.deepEqual(plain(r.data), {
      isError: true,
      message: "ResourceNotFound",
      rawBody: "<error>missing</error>",
      toolName: "aws_resource_get",
    });
  });

  it("bridges a NESTED binding error (aws.docs.*) across the realm with custom props", async () => {
    const { handlers } = makeMockHandlers({
      docs: {
        search: async () => ({}),
        read: async () => {
          const e = new Error("DocFetchFailed") as Error & { rawBody?: string; toolName?: string };
          e.rawBody = "<html>error</html>";
          e.toolName = "aws_docs_read";
          throw e;
        },
      },
    });
    const r = await runScript(
      {
        code: `
          try {
            await aws.docs.read({ url: "https://docs.aws.amazon.com/x.html" });
            return null;
          } catch (e) {
            return { isError: e instanceof Error, message: e.message, rawBody: e.rawBody, toolName: e.toolName };
          }
        `,
      },
      handlers,
    );
    assert.deepEqual(plain(r.data), {
      isError: true,
      message: "DocFetchFailed",
      rawBody: "<html>error</html>",
      toolName: "aws_docs_read",
    });
  });

  it("captureLog survives an object with a throwing toString / @@toPrimitive", async () => {
    const { handlers } = makeMockHandlers();
    // Construct the trap INSIDE the sandbox so the failing path is the
    // String(a) fallback on a sandbox-realm object. JSON.stringify on a
    // circular ref throws first; String() on that same ref then trips the
    // user-defined toString and throws too -- exactly the case we're
    // hardening.
    const r = await runScript(
      {
        code: `
          const a = {};
          a.self = a; // makes JSON.stringify throw
          a.toString = () => { throw new Error("boom-toString"); };
          a[Symbol.toPrimitive] = () => { throw new Error("boom-toPrimitive"); };
          console.log(a);
          return "ok";
        `,
      },
      handlers,
    );
    assert.equal(r.data, "ok");
    assert.equal(r.logs.length, 1);
    assert.ok(
      r.logs[0].includes("[unrepresentable]"),
      `expected '[unrepresentable]' sentinel in log line, got: ${r.logs[0]}`,
    );
  });
});

describe("runScript log capture limits", () => {
  it("caps logs.length at MAX_LOG_LINES (500) and flips truncatedLogs when exceeded", async () => {
    const { handlers } = makeMockHandlers();
    // 501 console.log lines: the 501st must NOT land in logs, and
    // truncatedLogs must flip to true. Loop runs inside the sandbox so we
    // exercise the captureLog path on every call.
    const r = await runScript(
      {
        code: `
          for (let i = 0; i < 501; i++) console.log("line-" + i);
          return "done";
        `,
      },
      handlers,
    );
    assert.equal(r.data, "done");
    assert.equal(r.logs.length, 500, "logs.length must be capped at MAX_LOG_LINES (500)");
    assert.equal(r.truncatedLogs, true, "truncatedLogs must flip true once the cap is hit");
    // The first line is kept; the 501st (index "line-500") is dropped.
    assert.ok(r.logs[0].includes("line-0"));
    assert.ok(r.logs[499].includes("line-499"));
    assert.ok(!r.logs.some((l) => l.includes("line-500")), "line-500 should have been dropped after the cap was hit");
  });

  it("truncates a single log line over MAX_LOG_LINE_CHARS (4096) with a `... [line truncated]` suffix", async () => {
    const { handlers } = makeMockHandlers();
    // 5000-char line: kept content is the first 4096 chars, then the marker.
    // The total emitted line is `[log] <4096 chars>... [line truncated]`.
    const r = await runScript(
      {
        code: `
          console.log("x".repeat(5000));
          return "done";
        `,
      },
      handlers,
    );
    assert.equal(r.data, "done");
    assert.equal(r.logs.length, 1);
    const line = r.logs[0];
    assert.ok(line.startsWith("[log] "), `expected level prefix, got: ${line.slice(0, 20)}...`);
    assert.ok(line.endsWith("... [line truncated]"), "expected the truncation suffix on an over-cap line");
    // 5 char prefix "[log] " (6 with space) + 4096 char payload + suffix.
    // Anchor on the payload length explicitly so a future refactor of the
    // prefix doesn't silently flip this assertion.
    const suffix = "... [line truncated]";
    const payload = line.slice("[log] ".length, line.length - suffix.length);
    assert.equal(payload.length, 4096, `expected payload of exactly MAX_LOG_LINE_CHARS (4096), got ${payload.length}`);
    assert.ok(
      payload.split("").every((c) => c === "x"),
      "payload should be the first 4096 chars of the input, unchanged",
    );
  });

  it("does NOT truncate a line exactly at the char limit (boundary case)", async () => {
    const { handlers } = makeMockHandlers();
    // The cap path is `text.length > MAX_LOG_LINE_CHARS`, so length == 4096
    // must pass through untouched. Anchor the boundary so a future `>=`
    // typo is caught.
    const r = await runScript(
      {
        code: `
          console.log("x".repeat(4096));
          return "done";
        `,
      },
      handlers,
    );
    assert.equal(r.logs.length, 1);
    assert.ok(
      !r.logs[0].endsWith("... [line truncated]"),
      "a line of exactly 4096 chars must not be tagged as truncated",
    );
  });
});

describe("runScript additional aws.* bindings", () => {
  it("invokes aws.resource.diff -- the preview half of preview-then-update", async () => {
    // aws_resource_diff was registered as an MCP tool but never bound into
    // the script bridge, so the one composition it exists for (diff, inspect
    // the changes, then update with the same patch) had to leave the script.
    const { handlers, calls } = makeMockHandlers({
      resource: {
        diff: async () => ({
          before: { MemorySize: 256 },
          after: { MemorySize: 512 },
          changes: [{ op: "replace", path: "/MemorySize", before: 256, after: 512 }],
          changeCount: 1,
        }),
      },
    });
    const r = await runScript(
      {
        code: `
          const d = await aws.resource.diff({
            typeName: "AWS::Lambda::Function",
            identifier: "my-fn",
            patchDocument: [{ op: "replace", path: "/MemorySize", value: 512 }],
          });
          return { count: d.changeCount, path: d.changes[0].path };
        `,
      },
      handlers,
    );
    assert.deepEqual(plain(r.data), { count: 1, path: "/MemorySize" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "resource.diff");
    assert.equal((calls[0].input as { identifier: string }).identifier, "my-fn");
  });

  it("invokes aws.metricsQuery with the script's input", async () => {
    const { handlers, calls } = makeMockHandlers({
      metricsQuery: async () => ({
        series: [{ id: "m1", label: "CPU", timestamps: ["2026-01-01T00:00:00Z"], values: [42] }],
        periodSeconds: 60,
        profile: "default",
        region: "us-east-1",
      }),
    });
    const r = await runScript(
      {
        code: `
          const r = await aws.metricsQuery({
            queries: [{ id: "m1", namespace: "AWS/EC2", metricName: "CPUUtilization" }],
            startTime: "1h",
          });
          return r.series[0].values[0];
        `,
      },
      handlers,
    );
    assert.equal(r.data, 42);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "metricsQuery");
    assert.deepEqual(plain((calls[0].input as { queries: unknown[] }).queries), [
      { id: "m1", namespace: "AWS/EC2", metricName: "CPUUtilization" },
    ]);
  });

  it("invokes aws.iamSimulate with the script's input", async () => {
    // Mock mirrors the real aws_iam_simulate response shape: results[] has
    // flat-promoted { action, decision, ... } (lowercase, transformed from
    // the raw EvalActionName/EvalDecision the underlying CLI returns), plus
    // a summary { allowed, denied, total } envelope. Field on the input is
    // `principalArn`, not `principal` (real schema).
    const { handlers, calls } = makeMockHandlers({
      iamSimulate: async () => ({
        summary: { allowed: 1, denied: 0, total: 1 },
        results: [{ action: "s3:GetObject", resource: "arn:aws:s3:::bucket/key", decision: "allowed" }],
      }),
    });
    const r = await runScript(
      {
        code: `
          const r = await aws.iamSimulate({
            principalArn: "arn:aws:iam::123456789012:role/r",
            actions: ["s3:GetObject"],
            resources: ["arn:aws:s3:::bucket/key"],
          });
          return r.results[0].decision;
        `,
      },
      handlers,
    );
    assert.equal(r.data, "allowed");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "iamSimulate");
    assert.deepEqual(plain((calls[0].input as { actions: string[] }).actions), ["s3:GetObject"]);
  });

  it("invokes aws.multiRegion with the script's input", async () => {
    // Mock mirrors the real aws_multi_region response shape: a flat envelope
    // with service/operation/regionCount/okCount/errorCount plus
    // results: RegionResult[] (each entry { region, ok, data?, error?,
    // errorKind?, command? }). Earlier draft used { regions: {<region>: ...} }
    // which doesn't match the real handler.
    const { handlers, calls } = makeMockHandlers({
      multiRegion: async () => ({
        service: "s3api",
        operation: "list-buckets",
        regionCount: 1,
        okCount: 1,
        errorCount: 0,
        results: [{ region: "us-east-1", ok: true, data: { Buckets: [] } }],
      }),
    });
    const r = await runScript(
      {
        code: `
          const r = await aws.multiRegion({
            service: "s3api",
            operation: "list-buckets",
            regions: ["us-east-1"],
          });
          return r.results.map((x) => x.region);
        `,
      },
      handlers,
    );
    assert.deepEqual(plain(r.data), ["us-east-1"]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "multiRegion");
    assert.deepEqual(plain((calls[0].input as { regions: string[] }).regions), ["us-east-1"]);
  });

  it("invokes aws.assumeRole with the script's input", async () => {
    // Mock mirrors the real aws_assume_role response shape. CRUCIAL: the
    // real handler deliberately does NOT return raw credentials -- it
    // stashes them in ~/.aws/credentials and returns { profile,
    // credentialsPath, expiration, assumedRoleArn, ... }. The whole point
    // of the tool is keeping secrets off the wire. sessionName must also
    // pass the real schema's min(2) / regex; the earlier "s" failed both.
    const { handlers, calls } = makeMockHandlers({
      assumeRole: async () => ({
        profile: "mcp-smoke",
        credentialsPath: "/home/u/.aws/credentials",
        expiration: "2026-01-01T00:00:00Z",
        assumedRoleArn: "arn:aws:sts::123456789012:assumed-role/r/smoke",
      }),
    });
    const r = await runScript(
      {
        code: `
          const r = await aws.assumeRole({
            roleArn: "arn:aws:iam::123456789012:role/r",
            sessionName: "smoke",
          });
          return r.profile;
        `,
      },
      handlers,
    );
    assert.equal(r.data, "mcp-smoke");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "assumeRole");
    assert.equal((calls[0].input as { roleArn: string }).roleArn, "arn:aws:iam::123456789012:role/r");
  });

  it("invokes aws.docs.search with the script's input", async () => {
    const { handlers, calls } = makeMockHandlers({
      docs: {
        search: async () => ({
          results: [{ title: "S3 GetObject", url: "https://docs.aws.amazon.com/..." }],
        }),
        read: async () => ({ content: "" }),
      },
    });
    const r = await runScript(
      {
        code: `
          const r = await aws.docs.search({ query: "s3 get object" });
          return r.results[0].title;
        `,
      },
      handlers,
    );
    assert.equal(r.data, "S3 GetObject");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "docs.search");
    assert.equal((calls[0].input as { query: string }).query, "s3 get object");
  });

  it("invokes aws.docs.read with the script's input", async () => {
    const { handlers, calls } = makeMockHandlers({
      docs: {
        search: async () => ({ results: [] }),
        read: async () => ({ content: "# S3 GetObject\nReturns an object..." }),
      },
    });
    const r = await runScript(
      {
        code: `
          const r = await aws.docs.read({ url: "https://docs.aws.amazon.com/AmazonS3/..." });
          return r.content.startsWith("# S3 GetObject");
        `,
      },
      handlers,
    );
    assert.equal(r.data, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "docs.read");
    assert.equal((calls[0].input as { url: string }).url, "https://docs.aws.amazon.com/AmazonS3/...");
  });
});

describe("runScript timer cleanup on normal completion", () => {
  // The finally-block clear must release the wall-clock timer so a long-lived
  // server running many scripts doesn't accumulate one pending timer per call.
  // Observed through runScript's timer seam rather than a handle count: the
  // timer is unref'd, so neither process._getActiveHandles() nor
  // getActiveResourcesInfo() ever lists it (probed) -- the count-based test
  // this replaces stayed green with the clear deleted.
  function spyTimers(): { timers: ScriptTimers; armed: unknown[]; cleared: unknown[] } {
    const armed: unknown[] = [];
    const cleared: unknown[] = [];
    return {
      armed,
      cleared,
      timers: {
        setTimeout: (fn, ms) => {
          const h = setTimeout(fn, ms);
          armed.push(h);
          return h;
        },
        clearTimeout: (h) => {
          cleared.push(h);
          clearTimeout(h as ReturnType<typeof setTimeout>);
        },
      },
    };
  }

  it("clears the wall-clock timer it armed, on every run that completes before timeoutMs", async () => {
    const { handlers } = makeMockHandlers();
    const spy = spyTimers();
    const RUNS = 20;
    for (let i = 0; i < RUNS; i++) {
      const r = await runScript({ code: "return 1 + 1;", timeoutMs: 300_000, timers: spy.timers }, handlers);
      assert.equal(r.data, 2);
    }
    assert.equal(spy.armed.length, RUNS, "one timer armed per run");
    assert.deepEqual(spy.cleared, spy.armed, "every armed timer is cleared, each exactly once");
  });

  it("clears the timer when the script throws, too", async () => {
    const { handlers } = makeMockHandlers();
    const spy = spyTimers();
    await assert.rejects(
      runScript({ code: `throw new Error("boom");`, timeoutMs: 300_000, timers: spy.timers }, handlers),
    );
    assert.equal(spy.armed.length, 1);
    assert.deepEqual(spy.cleared, spy.armed);
  });
});

describe("runScript timeouts", () => {
  it("rejects an async wall-clock hang within timeoutMs", async () => {
    // The mock resolves at 200ms, the script timeout fires at 100ms. The
    // wall-clock timer wins; we assert on the rejection. We keep the mock
    // delay short and ref'd so its pending Promise drains before the test
    // returns -- node:test flags lingering pending promises as
    // "cancelledByParent" otherwise.
    const { handlers } = makeMockHandlers({
      call: () => new Promise<unknown>((resolve) => setTimeout(() => resolve({ command: "", result: {} }), 200)),
    });
    let caught: Error | undefined;
    try {
      await runScript(
        {
          code: `await aws.call({ service: "s3api", operation: "list-buckets" }); return "unreachable";`,
          timeoutMs: 100,
        },
        handlers,
      );
    } catch (e) {
      caught = e as Error;
    }
    // Let the slow mock's Promise settle before returning so the script's
    // dangling await drains. Cheaper than tracking timer handles.
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.ok(caught, "expected runScript to throw on timeout");
    assert.ok(caught.message.includes("timed out"), `expected timeout message, got: ${caught.message}`);
    // In milliseconds: the seconds rendering rounded every timeoutMs under 500
    // down to "0s".
    assert.match(caught.message, /timed out after 100ms/);
  });

  it("kills a synchronous infinite loop via vm timeout", async () => {
    const started = Date.now();
    const handlerResult = await tool.handler({
      code: "while (true) { /* no yield */ }",
      timeoutMs: 200,
    });
    const elapsed = Date.now() - started;
    assert.equal(handlerResult.ok, false);
    // A spin loop holds the thread, so only the vm layer can stop it; its
    // message is "Script execution timed out after 200ms". Matching the
    // configured 200ms and bounding the elapsed time (well under the 60s
    // default) is what proves the 200ms limit fired, rather than the call
    // failing for some unrelated reason.
    assert.match(handlerResult.error ?? "", /timed out after 200ms/);
    assert.ok(elapsed < 10_000, `took ${elapsed}ms -- the 200ms limit did not fire`);
  });

  it("returns the console lines captured before the timeout", async () => {
    // The captured output is the only record of how far a stalled script
    // got, and it is wanted most at exactly this moment -- it used to be
    // discarded along with the rejected promise.
    const handlerResult = await tool.handler({
      code: `console.log("reached step 1"); while (true) { /* stall */ }`,
      timeoutMs: 200,
    });
    assert.equal(handlerResult.ok, false);
    const data = handlerResult.data as { logs?: string[]; truncatedLogs?: boolean };
    assert.ok(
      data?.logs?.some((l) => l.includes("reached step 1")),
      `expected the pre-timeout log line in data.logs, got ${JSON.stringify(data?.logs)}`,
    );
    // index.ts renders only `error` + `rawBody` for a failed ToolResult, so
    // logs left in `data` alone would never reach the model.
    assert.match(handlerResult.rawBody ?? "", /reached step 1/);
  });
});

describe("isErrorLike matching rule (documented breadth)", () => {
  // The duck-type is "non-null object with a string `message`" -- it has to be,
  // because vm's cross-realm timeout error fails `instanceof Error`. These pin
  // the consequence the docblock now states: the rule is broader than "an
  // Error", so a thrown data payload carrying a string `message` IS treated as
  // a failure, while primitives are not.
  it("treats a thrown plain object with a string message as an error", async () => {
    const handlerResult = await tool.handler({
      code: `console.log("before the throw"); throw { message: "nope", code: 42 };`,
    });
    assert.equal(handlerResult.ok, false);
    // Its own `message`, not String(err) ("[object Object]").
    assert.equal(handlerResult.error, "nope");
    const data = handlerResult.data as { logs?: string[] };
    assert.ok(
      data?.logs?.some((l) => l.includes("before the throw")),
      `expected captured logs on the failure, got ${JSON.stringify(data?.logs)}`,
    );
  });

  it("leaves a thrown primitive untouched and stringifies it", async () => {
    const handlerResult = await tool.handler({ code: `throw "plain string boom";` });
    assert.equal(handlerResult.ok, false);
    assert.equal(handlerResult.error, "plain string boom");
    assert.deepEqual((handlerResult.data as { logs?: string[] })?.logs, []);
  });

  it("leaves a thrown object WITHOUT a string message untouched", async () => {
    const handlerResult = await tool.handler({ code: `throw { code: 42 };` });
    assert.equal(handlerResult.ok, false);
    assert.equal(handlerResult.error, "[object Object]");
  });
});

describe("script bridge schema validation (regression)", () => {
  // unwrap() calls tool.handler DIRECTLY. The MCP boundary validates via
  // server.tool(..., inputSchema.shape, ...) in index.ts, but that never runs
  // for a scripted call -- so before unwrap parsed, every cap living only in a
  // Zod schema was unenforced here. Measured at the time, when the region cap
  // was 32: aws.multiRegion({regions: [...40]}) spawned all 40 CLI subprocesses
  // despite .max(32), and aws.resource.list({maxResults: 5000}) sent
  // --max-results 5000 despite .max(100).
  //
  // These run against the DEFAULT handlers (no injected mocks) so the real
  // unwrap runs. Every case must fail validation BEFORE any spawn -- which is
  // load-bearing, not incidental: these handlers spawn the real `aws` with the
  // developer's own credentials, and the multiRegion case names real regions. So
  // the over-cap counts derive from MAX_REGIONS rather than a literal (a literal
  // 40 stopped being over the cap when F67 raised it to 64, which turned this
  // case into 40 live AWS calls from `npm test`), and the command is pinned at a
  // nonexistent binary so a future regression fails with ENOENT instead of
  // reaching AWS.
  let prevCommand: string | undefined;
  let prevPrefixArgs: string | undefined;
  before(() => {
    prevCommand = process.env.AWS_MCP_TEST_AWS_COMMAND;
    prevPrefixArgs = process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS;
    process.env.AWS_MCP_TEST_AWS_COMMAND = join(
      dirname(fileURLToPath(import.meta.url)),
      "no-such-aws-binary-schema-validation",
    );
    process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = JSON.stringify([]);
  });
  after(() => {
    if (prevCommand === undefined) delete process.env.AWS_MCP_TEST_AWS_COMMAND;
    else process.env.AWS_MCP_TEST_AWS_COMMAND = prevCommand;
    if (prevPrefixArgs === undefined) delete process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS;
    else process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = prevPrefixArgs;
  });

  const cases: Array<[string, string, RegExp]> = [
    [
      "resource.list maxResults above .max(100)",
      `aws.resource.list({typeName:'AWS::SSM::Parameter', maxResults: 5000})`,
      /Invalid input for 'aws_resource_list'.*maxResults/s,
    ],
    [
      "multiRegion region list above .max(MAX_REGIONS)",
      `aws.multiRegion({service:'s3api', operation:'list-buckets', regions: Array.from({length:${MAX_REGIONS + 1}},(_,n)=>'us-east-'+(n+1))})`,
      /Invalid input for 'aws_multi_region'.*regions/s,
    ],
    [
      "multiRegion non-positive concurrency",
      `aws.multiRegion({service:'s3api', operation:'list-buckets', regions:['us-east-1'], concurrency: 0})`,
      /Invalid input for 'aws_multi_region'.*concurrency/s,
    ],
    [
      "iamSimulate action list above .max(50)",
      `aws.iamSimulate({principalArn:'arn:aws:iam::123456789012:user/x', actions: Array.from({length:60},()=> 's3:GetObject')})`,
      /Invalid input for 'aws_iam_simulate'.*actions/s,
    ],
    [
      "missing required field",
      `aws.resource.get({typeName:'AWS::S3::Bucket'})`,
      /Invalid input for 'aws_resource_get'.*identifier/s,
    ],
  ];

  for (const [label, call, expected] of cases) {
    it(`rejects ${label} before reaching the CLI`, async () => {
      const r = await runScript({
        code: `try { await ${call}; return 'NO THROW -- schema was not enforced'; } catch (e) { return e.message; }`,
        timeoutMs: 10_000,
      });
      assert.match(String(r.data), expected);
    });
  }

  it("throws a realm-local Error so script-side `instanceof Error` still works", async () => {
    const r = await runScript({
      code: `try { await aws.resource.get({typeName:'AWS::S3::Bucket'}); return 'NO THROW'; }
             catch (e) { return {isError: e instanceof Error, toolName: e.toolName}; }`,
      timeoutMs: 10_000,
    });
    assert.deepEqual(plain(r.data), { isError: true, toolName: "aws_resource_get" });
  });
});

describe("script bridge -- payloads survive the schema parse (regression)", () => {
  // Every OTHER test in this file injects mock handlers, which bypass unwrap
  // entirely; the validation tests above only cover the REJECTION path, which
  // returns before tool.handler is ever reached. So nothing exercised a
  // successful call through the real unwrap -- meaning nothing would catch a
  // future schema edit (adding .strict(), swapping z.record for z.object) that
  // made `tool.inputSchema.parse` silently STRIP a scripted call's payload.
  // Every aws.* call in every script would quietly lose its params, with the
  // suite still green. These tests run the real bridge against the fake-aws
  // shim and assert the payload reached the CLI intact.
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const FAKE_AWS = join(__dirname, "..", "testing", "fake-aws.js");

  let prevCommand: string | undefined;
  let prevPrefixArgs: string | undefined;
  let prevScenario: string | undefined;
  before(() => {
    prevCommand = process.env.AWS_MCP_TEST_AWS_COMMAND;
    prevPrefixArgs = process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS;
    prevScenario = process.env.AWS_MCP_FAKE_SCENARIO;
    process.env.AWS_MCP_TEST_AWS_COMMAND = process.execPath;
    process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = JSON.stringify([FAKE_AWS]);
    process.env.AWS_MCP_FAKE_SCENARIO = "call_echo_args";
  });
  after(() => {
    if (prevCommand === undefined) delete process.env.AWS_MCP_TEST_AWS_COMMAND;
    else process.env.AWS_MCP_TEST_AWS_COMMAND = prevCommand;
    if (prevPrefixArgs === undefined) delete process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS;
    else process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = prevPrefixArgs;
    if (prevScenario === undefined) delete process.env.AWS_MCP_FAKE_SCENARIO;
    else process.env.AWS_MCP_FAKE_SCENARIO = prevScenario;
  });

  /** Pull the --cli-input-json payload out of a call_echo_args argv dump. */
  function payloadFrom(argv: string[]): unknown {
    const idx = argv.indexOf("--cli-input-json");
    assert.ok(idx >= 0, `--cli-input-json missing from argv: ${JSON.stringify(argv)}`);
    return JSON.parse(argv[idx + 1]);
  }

  it("forwards aws.call params through unwrap's parse unchanged", async () => {
    const r = await runScript({
      code: `const r = await aws.call({service:'s3api', operation:'put-object',
               params:{Bucket:'b', Key:'k', Metadata:{nested:{deep:1}}, Tags:[{K:'v'}]},
               profile:'default', region:'us-east-1'});
             return r.result.argv;`,
      timeoutMs: 30_000,
    });
    assert.deepEqual(payloadFrom(plain(r.data) as string[]), {
      Bucket: "b",
      Key: "k",
      Metadata: { nested: { deep: 1 } },
      Tags: [{ K: "v" }],
    });
  });

  it("preserves nested arrays and objects inside a z.unknown() field", async () => {
    // patchDocument-shaped payload: the op objects carry a `value` typed
    // z.unknown(), the classic spot for a parse to flatten structure.
    const r = await runScript({
      code: `const r = await aws.call({service:'cloudcontrol', operation:'update-resource',
               params:{PatchDocument:[{op:'replace', path:'/Env', value:{A:1, B:[2,3]}}]},
               profile:'default', region:'us-east-1'});
             return r.result.argv;`,
      timeoutMs: 30_000,
    });
    assert.deepEqual(payloadFrom(plain(r.data) as string[]), {
      PatchDocument: [{ op: "replace", path: "/Env", value: { A: 1, B: [2, 3] } }],
    });
  });

  it("still reaches the CLI with the resolved profile and region", async () => {
    const r = await runScript({
      code: `const r = await aws.call({service:'s3api', operation:'list-buckets',
               profile:'default', region:'eu-west-1'});
             return r.result.argv;`,
      timeoutMs: 30_000,
    });
    const argv = plain(r.data) as string[];
    assert.equal(argv[argv.indexOf("--region") + 1], "eu-west-1");
    assert.equal(argv[argv.indexOf("--profile") + 1], "default");
  });
});

describe("buildPaginateAll against the REAL aws_paginate tool (regression)", () => {
  // The existing paginateAll tests build their fake tool with
  // `inputSchema: z.object({})`. Zod strips unknown keys by default, so that
  // schema discards EVERY field -- and the fake handler ignores its input
  // anyway. Those tests therefore cannot detect unwrap's parse dropping
  // `startingToken`, which buildPaginateAll threads in on each iteration.
  //
  // The failure that would slip through is silent, not loud: with the token
  // dropped, every call takes the first-page branch, hasMore stays true, and
  // the loop runs to maxPages returning N duplicate copies of page 1. No error,
  // just wrong data. This drives the loop against the real tool (real schema,
  // real handler, real argv) so a dropped token shows up as a page count.
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const FAKE_AWS = join(__dirname, "..", "testing", "fake-aws.js");

  let prevCommand: string | undefined;
  let prevPrefixArgs: string | undefined;
  let prevScenario: string | undefined;
  before(() => {
    prevCommand = process.env.AWS_MCP_TEST_AWS_COMMAND;
    prevPrefixArgs = process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS;
    prevScenario = process.env.AWS_MCP_FAKE_SCENARIO;
    process.env.AWS_MCP_TEST_AWS_COMMAND = process.execPath;
    process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = JSON.stringify([FAKE_AWS]);
    process.env.AWS_MCP_FAKE_SCENARIO = "paginate_startingtoken_stateful";
  });
  after(() => {
    if (prevCommand === undefined) delete process.env.AWS_MCP_TEST_AWS_COMMAND;
    else process.env.AWS_MCP_TEST_AWS_COMMAND = prevCommand;
    if (prevPrefixArgs === undefined) delete process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS;
    else process.env.AWS_MCP_TEST_AWS_PREFIX_ARGS = prevPrefixArgs;
    if (prevScenario === undefined) delete process.env.AWS_MCP_FAKE_SCENARIO;
    else process.env.AWS_MCP_FAKE_SCENARIO = prevScenario;
  });

  const realPaginate = paginateTools.find((t) => t.name === "aws_paginate");
  if (!realPaginate) throw new Error("paginateTools missing aws_paginate");

  it("threads startingToken through the real schema and stops after the final page", async () => {
    const paginateAll = buildPaginateAll(realPaginate);
    const out = (await paginateAll({
      service: "s3api",
      operation: "list-buckets",
      profile: "default",
      region: "us-east-1",
      maxPages: 10,
    })) as { items: unknown[]; pages: number; count: number };

    // Exactly 2 pages: page 1 carries NextToken, the resume call (which only
    // happens if --starting-token actually reached the CLI) returns the final
    // page with none. A dropped token would loop to maxPages (10) instead.
    assert.equal(out.pages, 2, "a dropped startingToken would re-fetch page 1 until maxPages");
    assert.equal(out.count, 2, "one page-1 body + one page-2 body");
    // Page 2's body echoes the token the CLI actually received.
    const second = out.items[1] as { StartingTokenSeen?: string };
    assert.equal(second.StartingTokenSeen, "page2-cursor", "the resume cursor must survive unwrap's parse");
  });

  it("still honors maxPages when the token IS threaded", async () => {
    // maxPages is a buildPaginateAll-only field with no place in aws_paginate's
    // schema; zod strips it, which is exactly why the loop can consume it
    // without the tool ever seeing it. Capping at 1 must stop after page 1.
    const paginateAll = buildPaginateAll(realPaginate);
    const out = (await paginateAll({
      service: "s3api",
      operation: "list-buckets",
      profile: "default",
      region: "us-east-1",
      maxPages: 1,
    })) as { pages: number };
    assert.equal(out.pages, 1);
  });
});

describe("aws_script console capture and return-value edge cases", () => {
  it("renders undefined, a function and a symbol instead of an empty slot", async () => {
    // JSON.stringify RETURNS undefined for these (no throw), and join() then
    // renders the slot as "" -- `console.log("v:", undefined)` read "v: ".
    const { handlers } = makeMockHandlers();
    const r = await runScript(
      { code: `console.log("v:", undefined); console.log(function named() {}); console.log(Symbol("s")); return 1;` },
      handlers,
    );
    assert.equal(r.logs[0], "[log] v: undefined");
    assert.match(r.logs[1] ?? "", /^\[log\] function named\(\) \{\}$/);
    assert.equal(r.logs[2], "[log] Symbol(s)");
  });

  for (const [label, code, pattern] of [
    ["a BigInt", `console.log("step 1"); return 10n;`, /BigInt/],
    ["a circular object", `console.log("step 1"); const o = {}; o.self = o; return o;`, /circular/i],
  ] as const) {
    it(`fails cleanly, keeping the logs, when the script returns ${label}`, async () => {
      // index.ts stringifies the response; this used to throw there and reach
      // the model as a generic handler error with the logs lost.
      const r = await tool.handler({ code });
      assert.equal(r.ok, false);
      assert.match(r.error ?? "", /not JSON-serializable/);
      assert.match(r.error ?? "", pattern);
      assert.match(r.rawBody ?? "", /step 1/);
      assert.ok((r.data as { logs?: string[] })?.logs?.some((l) => l.includes("step 1")));
    });
  }

  it("still returns a JSON-serializable result (undefined included) as ok:true", async () => {
    const r = await tool.handler({ code: `return undefined;` });
    assert.equal(r.ok, true);
  });
});

describe("aws_script description names what is NOT bound", () => {
  const codeDescription =
    (tool.inputSchema.shape as unknown as { code: { description?: string } }).code.description ?? "";

  it("lists every unbound data-plane tool, so aws.lambdaInvoke's 'is not a function' has a pointer", () => {
    for (const name of ["aws_lambda_invoke", "aws_logs_query", "aws_multi_account", "aws_list_profiles"]) {
      assert.ok(codeDescription.includes(name), `code description must name ${name} as not bound`);
    }
  });

  it("documents paginateAll's maxPages default and its hasMore signal", () => {
    assert.match(codeDescription, /maxPages \(default 50, max 1000\)/);
    assert.match(codeDescription, /hasMore/);
    assert.match(tool.description, /default 50/);
  });
});

describe("aws_script full-pass fixes", () => {
  it("issues no aws.* call after the wall-clock timeout, even when the script swallows the rejection", async () => {
    // A timed-out script is abandoned, not killed. Before the gate its loop
    // kept going -- measured 8 more deletes after a 250ms timeout.
    const { handlers, calls } = makeMockHandlers({
      resource: {
        delete: () => new Promise<unknown>((resolve) => setTimeout(() => resolve({ deleted: true }), 30)),
      },
    });
    let caught: (Error & { logs?: string[] }) | undefined;
    try {
      await runScript(
        {
          code: `
            for (let i = 0; i < 20; i++) {
              try {
                await aws.resource.delete({ typeName: "AWS::S3::Bucket", identifier: "b" + i });
              } catch (e) {
                console.log("rejected:", e instanceof Error, e.message);
              }
            }
            return "done";
          `,
          timeoutMs: 100,
        },
        handlers,
      );
    } catch (e) {
      caught = e as Error & { logs?: string[] };
    }
    assert.ok(caught, "expected runScript to throw on timeout");
    assert.match(caught.message, /timed out after 100ms/);
    const atTimeout = calls.length;
    assert.ok(atTimeout < 20, `expected the loop to be cut short, saw ${atTimeout} calls`);
    // Give the abandoned loop ample time to run on; it must not start another call.
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(calls.length, atTimeout, "a bridge call started after the timeout");
    // The script saw a realm-local Error naming the timeout for every later call.
    const rejected = (caught.logs ?? []).filter((l) => l.startsWith("[log] rejected:"));
    assert.ok(rejected.length > 0, "expected the post-timeout calls to reject inside the script");
    for (const line of rejected) {
      assert.match(line, /rejected: true aws_script .*this aws\.\* call was not started/);
    }
  });

  it("paginateAll starts page 1 at the caller's startingToken", async () => {
    const seen: unknown[] = [];
    const fakePaginateTool: Tool = {
      name: "aws_paginate",
      description: "",
      annotations: {},
      inputSchema: z.object({}).passthrough() as unknown as Tool["inputSchema"],
      handler: async (input) => {
        seen.push((input as { startingToken?: unknown }).startingToken);
        return seen.length === 1
          ? { ok: true, data: { result: ["x"], nextToken: "t2", hasMore: true } }
          : { ok: true, data: { result: ["y"], nextToken: null, hasMore: false } };
      },
    };
    const paginateAll = buildPaginateAll(fakePaginateTool);
    const out = (await paginateAll({ service: "s3api", operation: "list-objects-v2", startingToken: "resume-1" })) as {
      items: unknown[];
    };
    assert.deepEqual(seen, ["resume-1", "t2"]);
    assert.deepEqual(out.items, ["x", "y"]);

    // An empty token is "no token", not a token to send.
    seen.length = 0;
    await paginateAll({ service: "s3api", operation: "list-objects-v2", startingToken: "" });
    assert.equal(seen[0], undefined);
  });

  it("serializes the return value exactly once and returns detached host-realm data", async () => {
    const r = await tool.handler({
      code: `let n = 0; return { get v() { n++; return n; }, list: [1, 2] };`,
    });
    assert.equal(r.ok, true);
    const result = (r.data as { result: { v: unknown; list: unknown } }).result;
    // A plain data property holding the FIRST read -- not a live getter that a
    // second stringify (index.ts) would advance to 2.
    const desc = Object.getOwnPropertyDescriptor(result, "v");
    assert.equal(desc?.value, 1);
    assert.equal(desc?.get, undefined);
    assert.equal(JSON.stringify(result), '{"v":1,"list":[1,2]}');
    // Host realm: the sandbox's Object/Array would fail these.
    assert.equal(Object.getPrototypeOf(result), Object.prototype);
    // biome-ignore lint/suspicious/useIsArray: the realm of the Array constructor is what this asserts.
    assert.ok(result.list instanceof Array);
  });

  it("hands bridge results to the script as sandbox-realm values (instanceof Array holds)", async () => {
    const { handlers } = makeMockHandlers({
      call: async () => ({ command: "aws s3api list-buckets", result: [{ Name: "a" }, { Name: "b" }] }),
    });
    const r = await runScript(
      {
        code: `
          const r = await aws.call({ service: "s3api", operation: "list-buckets" });
          return [r instanceof Object, r.result instanceof Array, r.result[0] instanceof Object, r.result.map((b) => b.Name).join(",")];
        `,
      },
      handlers,
    );
    assert.deepEqual(plain(r.data), [true, true, true, "a,b"]);
  });

  it("bounds console capture work to the line cap without changing the visible line", async () => {
    const { handlers } = makeMockHandlers();
    const r = await runScript(
      {
        code: `
          let reads = 0;
          const big = [];
          for (let i = 0; i < 20000; i++) big.push({ get x() { reads++; return 1; } });
          console.log("big:", big);
          let skippedToJSON = 0;
          console.log("y".repeat(5000), { toJSON() { skippedToJSON++; return 1; } });
          console.log("small", { a: 1 }, [2]);
          return { reads, skippedToJSON };
        `,
      },
      handlers,
    );
    const stats = plain(r.data) as { reads: number; skippedToJSON: number };
    // Only the elements that fit under the 4KB cap are descended into.
    assert.ok(stats.reads < 2000, `expected bounded getter reads, saw ${stats.reads}`);
    assert.equal(stats.skippedToJSON, 0, "an argument entirely past the cap should not be rendered");
    const full = `big: ${JSON.stringify(Array.from({ length: 20000 }, () => ({ x: 1 })))}`;
    assert.equal(r.logs[0], `[log] ${full.slice(0, 4096)}... [line truncated]`);
    assert.equal(r.logs[1], `[log] ${"y".repeat(4096)}... [line truncated]`);
    assert.equal(r.logs[2], `[log] small {"a":1} [2]`);
  });
});
