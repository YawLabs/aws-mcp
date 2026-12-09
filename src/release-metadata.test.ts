import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// Resolve via import.meta.url so this works regardless of process.cwd(). The
// file is authored in src/ and run from dist/ by node:test; both sit one level
// below the repo root, so the same hop reaches it.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function readJson(rel: string): Record<string, unknown> {
  return JSON.parse(readFileSync(resolve(repoRoot, rel), "utf-8")) as Record<string, unknown>;
}

describe("release metadata", () => {
  // server.json is what the Official MCP Registry reads at publish time. It
  // carries the version twice (top-level + packages[].version) and release.sh
  // bumps it separately from package.json. Without this, an edit that updates
  // one but not the other ships a desynced registry entry -- and the failure
  // only surfaces to users, never to the release.
  //
  // Ported from tailscale-mcp, which was the only server that had it. It earned
  // its keep immediately: it caught a version skew during the 0.15.0 release
  // that every other repo would have published silently.
  it("server.json top-level version matches package.json", () => {
    const pkg = readJson("package.json");
    const server = readJson("server.json");
    assert.equal(
      server.version,
      pkg.version,
      `server.json version (${String(server.version)}) must match package.json version (${String(pkg.version)})`,
    );
  });

  it("server.json packages[].version all match package.json", () => {
    const pkg = readJson("package.json");
    const server = readJson("server.json");
    const packages = server.packages as Array<{ version: string; identifier?: string }> | undefined;
    assert.ok(Array.isArray(packages) && packages.length > 0, "server.json must declare at least one package");
    for (const entry of packages ?? []) {
      assert.equal(
        entry.version,
        pkg.version,
        `server.json packages entry (${entry.identifier ?? "<unnamed>"}) version (${entry.version}) must match package.json version (${String(pkg.version)})`,
      );
    }
  });

  it("mcpName in package.json matches server.json name", () => {
    // A different drift mode: the registry keys the package by `name`, the npm
    // consumer reads `mcpName`. Disagreement puts discovery and install on
    // different identifiers.
    const pkg = readJson("package.json");
    const server = readJson("server.json");
    // Both must be present, or the equality below passes vacuously when a
    // refactor drops both fields.
    assert.ok(
      typeof pkg.mcpName === "string" && (pkg.mcpName as string).length > 0,
      "package.json must declare a non-empty `mcpName`",
    );
    assert.ok(
      typeof server.name === "string" && (server.name as string).length > 0,
      "server.json must declare a non-empty `name`",
    );
    assert.equal(pkg.mcpName, server.name, "package.json mcpName must equal server.json name");
  });

  it("server.json declares AWS_PROFILE and AWS_REGION as optional, undefaulted inputs, each documented in the README", () => {
    // Why they are declared at all: without them a Registry-driven install writes
    // a config with no env block, so the first tool call runs `--profile default`
    // and fails `no_creds`. An installer that reads this array can offer them.
    //
    // Why NEITHER carries a `default`: a pre-filled `default` profile recreates
    // exactly that failure on a machine where no `[default]` exists, and a
    // pre-filled region would outrank the user's own AWS_DEFAULT_REGION
    // (session.ts's getRegion prefers AWS_REGION). An installer that writes an
    // EMPTY string for a skipped optional variable is safe either way: getProfile
    // and getRegion use `||`, so "" is treated as unset.
    const server = readJson("server.json");
    const packages = server.packages as Array<{ environmentVariables?: Array<Record<string, unknown>> }> | undefined;
    const vars = packages?.[0]?.environmentVariables;
    assert.ok(Array.isArray(vars), "server.json packages[0] must declare environmentVariables");
    const names = (vars ?? []).map((v) => String(v.name));
    for (const required of ["AWS_PROFILE", "AWS_REGION"]) {
      assert.ok(names.includes(required), `server.json must declare ${required}; declares ${names.join(", ")}`);
    }
    // `includes`, not an exact set: a later deliberate addition should not have to
    // edit this test. What every entry must NOT do is carry a default or demand a
    // value.
    for (const v of vars ?? []) {
      assert.ok(
        !Object.hasOwn(v, "default"),
        `${String(v.name)} must not carry a default: a pre-filled profile recreates the no_creds failure and a pre-filled region outranks AWS_DEFAULT_REGION`,
      );
      assert.notEqual(v.isRequired, true, `${String(v.name)} must stay optional -- the server runs with neither set`);
    }
    // Anything the registry offers has to be explained where users read: the
    // Environment table. The `m` flag is required -- without it `^` anchors to the
    // whole file and this can never pass. README.md is LF (.gitattributes).
    const readme = readFileSync(resolve(repoRoot, "README.md"), "utf-8");
    for (const name of names) {
      assert.match(
        readme,
        new RegExp(`^\\| \`${name}\``, "m"),
        `README.md needs an Environment-table row for ${name}, which server.json tells installers to prompt for`,
      );
    }
  });
});

describe("release.sh MCP Registry calls", () => {
  const releaseSh = readFileSync(resolve(repoRoot, "release.sh"), "utf-8");

  // mcp-publisher waits for the registry's answer with no limit of its own, so
  // release.sh runs each call to it -- every login and every publish attempt --
  // through mcp_bounded, its time limit. A call added or edited without it
  // would hang the release on a registry that never answers.
  it("runs every mcp-publisher login and publish through mcp_bounded", () => {
    const calls = releaseSh
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#") && /"\$MP" (login|publish)\b/.test(line));
    assert.ok(
      calls.filter((line) => line.includes('"$MP" login')).length >= 2,
      "release.sh: fewer than two mcp-publisher logins found -- has the call shape changed?",
    );
    assert.ok(
      calls.some((line) => line.includes('"$MP" publish')),
      "release.sh: no mcp-publisher publish found -- has the call shape changed?",
    );
    for (const line of calls) {
      assert.match(
        line,
        /mcp_bounded "\$MP" (login|publish)\b/,
        `release.sh runs mcp-publisher without its time limit: ${line.trim()}`,
      );
    }
  });

  // A first login the limit stopped is the registry not answering, not a bad
  // token: mcp_login_fail says so, where a bare fail would blame the token.
  it("fails a first login through mcp_login_fail", () => {
    assert.match(releaseSh, /^mcp_login_fail\(\) \{$/m);
    assert.match(releaseSh, /mcp_login_fail "mcp-publisher (OIDC )?login failed/);
    assert.doesNotMatch(releaseSh, /\bfail "mcp-publisher (OIDC )?login failed/);
    // The registry decides the namespace grant at login but refuses only at
    // publish, so a login failure that names a token scope blames something
    // that cannot cause it.
    assert.doesNotMatch(releaseSh, /mcp_login_fail "[^"]*read:org/);
  });

  // A proxy's refusal is matched right after the quoted URL, so a reason
  // phrase with a colon counts and a server's bytes echoed inside Go's quotes
  // do not; and a publish refused with a 403 gets its note, from a flag taken
  // before the publish log is removed.
  it("matches a proxy's refusal after the URL, and notes a 403 on publish", () => {
    assert.ok(releaseSh.includes('error sending request: [A-Z][a-z]+ "[^"]*": ('), "anchored proxy pattern");
    assert.match(releaseSh, /MCP_REFUSED_NAMESPACE=true; fi\n\s*rm -f "\$MCP_PUBLISH_LOG"/);
    assert.ok(releaseSh.includes("A 403 on publish is the registry refusing the io.github.YawLabs namespace"));
  });

  // The first mcp_bounded call sets the limit up; a flag inherited from the
  // environment must not stand in for that.
  it("sets the time limit up itself, whatever the environment carries", () => {
    assert.match(releaseSh, /^MCP_TIMEOUT_READY=""$/m);
  });
});

describe("release.sh pre-flight and supply chain", () => {
  const releaseSh = readFileSync(resolve(repoRoot, "release.sh"), "utf-8");
  // Code lines only: a comment that names a removed variable is history, not a path.
  const code = releaseSh
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  const before = (needle: string, marker: string) => {
    const at = releaseSh.indexOf(needle);
    const end = releaseSh.indexOf(marker);
    assert.ok(at >= 0, `release.sh: ${needle} not found`);
    assert.ok(end >= 0, `release.sh: ${marker} not found`);
    return at < end;
  };

  // Step 4 pushes `main` by name; from another branch the tag lands on a commit
  // that is never pushed and the GitHub release points elsewhere than npm.
  it("refuses to release from any branch but main, before anything changes", () => {
    assert.match(code, /git symbolic-ref --quiet --short HEAD/);
    assert.match(code, /if \[ "\$RELEASE_BRANCH" != "main" \]; then\n\s*fail /);
    assert.ok(before('RELEASE_BRANCH" != "main"', 'step 1 "Lint"'), "the branch check must run in the pre-flight");
  });

  // jq is step 3 and gh is step 6, after the npm publish; both are checked up front.
  it("pre-flights jq, gh and a gh login beside node and npm", () => {
    for (const needle of ["command -v jq", "command -v gh", "gh auth status"]) {
      assert.ok(code.includes(needle), `release.sh pre-flight lacks ${needle}`);
      assert.ok(before(needle, 'step 1 "Lint"'), `${needle} must run before step 1`);
    }
  });

  // There is no CI; an ambient CI=true used to skip the clean-tree check and the
  // commit/tag/push, then publish with --provenance.
  it("has no CI mode an ambient CI=true could switch on", () => {
    assert.doesNotMatch(code, /\$\{?CI\b|IS_CI|GITHUB_REF_NAME|--provenance/);
  });

  // mcp-publisher gets an org-scoped token, so it is pinned and its tarball is
  // checked against the release's checksums file, and the token never rides argv.
  it("pins mcp-publisher, verifies its sha256, and passes the token by environment", () => {
    assert.match(code, /^\s*MCP_PUBLISHER_VERSION="\d+\.\d+\.\d+"$/m);
    assert.doesNotMatch(code, /releases\/latest/);
    assert.match(code, /releases\/download\/v\$\{MCP_PUBLISHER_VERSION\}/);
    assert.match(code, /registry_\$\{MCP_PUBLISHER_VERSION\}_checksums\.txt/);
    assert.match(code, /if \[ "\$MP_GOT" != "\$MP_WANT" \]; then/);
    assert.ok(
      before('"$MP_GOT" != "$MP_WANT"', 'tar xzf "$TMP/mp.tar.gz"'),
      "the checksum must be verified before the tarball is extracted",
    );
    for (const line of code.split("\n").filter((l) => /curl .*mp\.tar\.gz|curl .*sums\.txt/.test(l))) {
      assert.match(line, /curl -f/, `download must fail on HTTP errors: ${line.trim()}`);
    }
    assert.doesNotMatch(code, /-token\b/, "a token on the mcp-publisher command line is visible to every process");
    assert.match(code, /export MCP_GITHUB_TOKEN="\$MCP_REGISTRY_LOGIN_TOKEN"/);
  });

  // 1.8.23 is the version the sibling @yawlabs servers release with; a bump is
  // deliberate, so it edits this line too.
  it("pins mcp-publisher 1.8.23 and fails closed on a platform with no release asset", () => {
    assert.match(code, /^ {2}MCP_PUBLISHER_VERSION="1\.8\.23"$/m);
    assert.doesNotMatch(releaseSh, /1\.8\.8\b/, "a stale 1.8.8 reference survived the bump");
    // The six platforms v1.8.23 ships a tarball for, and nothing else.
    const allowed = /case "\$\{OS\}_\$\{ARCH\}" in\n\s*([^)]+)\) ;;\n\s*\*\) fail "[^"]*set MCP_PUBLISHER/.exec(code);
    assert.ok(allowed, "no fail-closed platform check before the download");
    assert.deepEqual(
      allowed[1].split("|").map((p) => p.trim()),
      ["darwin_amd64", "darwin_arm64", "linux_amd64", "linux_arm64", "windows_amd64", "windows_arm64"],
    );
    // MCP_PUBLISHER is the only way past it, and is checked before it.
    const platformCheck = "      darwin_amd64 | darwin_arm64 |";
    assert.ok(before('fail "MCP_PUBLISHER=$MP is not an executable file"', platformCheck));
    assert.ok(before(platformCheck, 'curl -fsSL -o "$TMP/mp.tar.gz"'));
  });

  it("a cached mcp-publisher is reused only with a sidecar matching its hash, at an os/arch path", () => {
    // The cache used to be trusted on its path alone, and the path named no
    // arch, so an amd64 build cached on an ARM64 host stayed in use.
    assert.match(code, /MP="\$HOME\/\.local\/bin\/mcp-publisher-v\$\{MCP_PUBLISHER_VERSION\}-\$\{OS\}_\$\{ARCH\}"/);
    assert.match(code, /MP_SIDECAR="\$\{MP\}\.sha256"/);
    assert.match(code, /\[ -n "\$\(sed -n 's\/\^tarball=\/\/p' "\$MP_SIDECAR"\)" \]/);
    assert.match(code, /\[ "\$\(sed -n 's\/\^binary=\/\/p' "\$MP_SIDECAR"\)" = "\$\(mp_sha256 "\$MP"\)" \]/);
    assert.match(code, /printf 'tarball=%s\\nbinary=%s\\n' "\$MP_WANT" "\$\(mp_sha256 "\$MP"\)" > "\$MP_SIDECAR"/);
    // Written only after the tarball hash check passed.
    assert.ok(before('if [ "$MP_GOT" != "$MP_WANT" ]; then', '> "$MP_SIDECAR"'), "sidecar written before the check");
    // Windows arch comes from the environment: x64 Git Bash on ARM64 says x86_64.
    assert.doesNotMatch(code, /ARCH=\$\(uname -m/);
    assert.match(code, /ARCH=\$\(mcp_publisher_arch "\$OS" "\$\(uname -m\)" "\$\{PROCESSOR_ARCHITEW6432:-\}"/);
  });

  it("mcp_publisher_arch finds ARM64 Windows even under x64 emulation", (t) => {
    const fn = /^mcp_publisher_arch\(\) \{\n[\s\S]*?\n\}$/m.exec(releaseSh)?.[0];
    assert.ok(fn, "mcp_publisher_arch() not found in release.sh");
    const arch = (...args: string[]) =>
      spawnSync("bash", ["-c", `${fn}\nmcp_publisher_arch "$@"`, "probe", ...args], { encoding: "utf-8" });
    const probe = arch("linux", "x86_64", "", "", "");
    if (probe.error) {
      t.skip("bash is not available");
      return;
    }
    const cases: Array<[string, string[]]> = [
      // x64 Git Bash on an ARM64 machine: only PROCESSOR_IDENTIFIER tells.
      ["arm64", ["windows", "x86_64", "", "AMD64", "ARMv8 (64-bit) Family 8 Model 1, Qualcomm Technologies Inc"]],
      ["arm64", ["windows", "x86_64", "", "ARM64", "ARMv8 (64-bit)"]],
      ["arm64", ["windows", "i686", "ARM64", "x86", "ARMv8 (64-bit)"]],
      ["amd64", ["windows", "x86_64", "", "AMD64", "Intel64 Family 6 Model 154 Stepping 3, GenuineIntel"]],
      ["arm64", ["linux", "aarch64", "", "", ""]],
      ["amd64", ["linux", "x86_64", "", "", ""]],
      ["arm64", ["darwin", "arm64", "", "", ""]],
      ["amd64", ["darwin", "x86_64", "", "", ""]],
      // An ARM PROCESSOR_IDENTIFIER leaking into a non-Windows env changes nothing.
      ["amd64", ["linux", "x86_64", "", "", "ARMv8 (64-bit)"]],
    ];
    for (const [want, args] of cases) {
      assert.equal(arch(...args).stdout.trim(), want, JSON.stringify(args));
    }
  });

  it("the MCP Registry token must be a classic PAT, checked in pre-flight and again at step 7", () => {
    // v2.7.6: `gh auth token` gave a gho_ token, the registry answered 401
    // "This type of token is not accepted" -- after npm and the GitHub release.
    // The interactive device-flow login cannot publish an org namespace (403),
    // so a classic PAT in MCP_REGISTRY_TOKEN is the one supported route.
    const preflight = releaseSh.indexOf("if [ -f server.json ]; then\n  resolve_registry_auth\n");
    assert.ok(preflight >= 0, "pre-flight no longer resolves the registry credential");
    assert.ok(releaseSh.indexOf("resolve_registry_auth() {") < preflight, "called before it is defined");
    assert.ok(preflight < releaseSh.indexOf('step 1 "Lint"'), "resolved after step 1");
    assert.match(code, /if ! registry_token_accepted "\$MCP_REGISTRY_LOGIN_TOKEN"; then/);
    assert.match(code, /^ {2}\[\[ "\$1" =~ \^ghp_\[A-Za-z0-9\]\+\$ \]\]$/m);
    // Re-resolved at step 7 (house rule: re-read at each step boundary).
    const step7 = releaseSh.indexOf('step 7 "Publish to MCP Registry"');
    assert.ok(releaseSh.indexOf("\n  resolve_registry_auth\n", step7) > step7, "step 7 does not re-resolve");
    // No gh-token fallback for the registry: it yields a refused credential.
    assert.doesNotMatch(code, /MCP_REGISTRY_TOKEN:=/);
    assert.doesNotMatch(code, /^\s*(export\s+)?MCP_REGISTRY_TOKEN=/m);
    assert.doesNotMatch(code, /MCP_GITHUB_TOKEN="\$MCP_REGISTRY_TOKEN"/);
    // Every login, first and on retry, runs right after exporting the checked token.
    const lines = code.split("\n");
    const logins = lines.flatMap((l, i) => (/"\$MP" login github/.test(l) ? [i] : []));
    assert.equal(logins.length, 2);
    for (const i of logins) {
      assert.match(lines[i - 1] ?? "", /^\s*export MCP_GITHUB_TOKEN="\$MCP_REGISTRY_LOGIN_TOKEN"$/);
    }
  });

  it("registry_token_accepted takes only a whole ghp_ token, not a bare prefix or a CR-suffixed one", (t) => {
    // A `ghp_*` glob passed "ghp_" alone and "ghp_...\r" (a CRLF line in
    // ~/.bash_profile); both then failed at step 7's login, after npm and the
    // GitHub release had shipped. Run the real function, extracted from release.sh.
    const fn = /^registry_token_accepted\(\) \{\n[\s\S]*?\n\}$/m.exec(releaseSh)?.[0];
    assert.ok(fn, "registry_token_accepted() not found in release.sh");
    // The token travels in the environment, not argv: Git Bash drops a trailing
    // CR from a command-line argument, which would hide the very case under test.
    const run = (token: string) =>
      spawnSync("bash", ["-c", `${fn}\nregistry_token_accepted "$PROBE_TOKEN"`], {
        env: { ...process.env, PROBE_TOKEN: token },
      });
    const probe = run("ghp_x");
    if (probe.error) {
      t.skip("bash is not available");
      return;
    }
    const accepted = (token: string) => run(token).status === 0;
    assert.equal(accepted("ghp_AbC123xyz"), true);
    for (const bad of ["", "ghp_", "ghp_AbC123\r", "ghp_AbC 123", "gho_AbC123", "github_pat_AbC123", "xghp_AbC123"]) {
      assert.equal(accepted(bad), false, JSON.stringify(bad));
    }
  });
});

describe("release.sh resume after the push", () => {
  const releaseSh = readFileSync(resolve(repoRoot, "release.sh"), "utf-8");
  const fnSource = (name: string) => {
    const fn = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, "m").exec(releaseSh)?.[0];
    assert.ok(fn, `${name}() not found in release.sh`);
    return fn;
  };

  it("needs only origin/main to contain HEAD once v$VERSION is on origin at HEAD, and skips the push", () => {
    // A resume after the push, with origin/main moved on past the release
    // commit, used to fail "HEAD does not contain origin/main" -- and pulling
    // moved HEAD off the tag, so step 4's tag-at-HEAD check refused instead.
    assert.match(
      releaseSh,
      /if release_tag_pushed_at_head; then\n {4}if ! git merge-base --is-ancestor HEAD origin\/main; then/,
    );
    const fn = fnSource("assert_up_to_date_with_origin");
    assert.ok(fn.indexOf("release_tag_pushed_at_head") < fn.indexOf("git merge-base --is-ancestor origin/main HEAD"));
    // Called in the pre-flight, before anything changes.
    const call = releaseSh.indexOf("\nassert_up_to_date_with_origin\n");
    assert.ok(call >= 0 && call < releaseSh.indexOf('step 1 "Lint"'), "not called in the pre-flight");
    // Step 4 re-reads the state and skips the push; every push is in the else branch.
    assert.match(
      releaseSh,
      /^if release_tag_pushed_at_head && git merge-base --is-ancestor HEAD origin\/main; then\n {2}info "[^"]*nothing to push"\nelse\n {2}git push origin main --follow-tags\n/m,
    );
    const code = releaseSh
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    assert.equal([...code.matchAll(/^\s*git push /gm)].length, 1, "a push outside the resume guard");
  });

  it("release_tag_pushed_at_head and assert_up_to_date_with_origin behave against a real origin", (t) => {
    const script = [
      "set -e",
      'fail() { echo "FAIL: $1"; exit 1; }',
      fnSource("release_tag_pushed_at_head"),
      fnSource("assert_up_to_date_with_origin"),
      "VERSION=1.0.0",
      'g() { git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false -c tag.gpgsign=false "$@"; }',
      'cd "$PROBE_ROOT"',
      "git init -q --bare -b main origin.git",
      "git init -q -b main work",
      "cd work",
      "git remote add origin ../origin.git",
      "g commit -q --allow-empty -m one",
      "git push -q origin main",
      '(assert_up_to_date_with_origin) && echo "untagged-current:ok" || echo "untagged-current:refused"',
      'release_tag_pushed_at_head && echo "untagged:pushed" || echo "untagged:no"',
      "g tag -a v1.0.0 -m v1.0.0",
      'release_tag_pushed_at_head && echo "local-tag:pushed" || echo "local-tag:no"',
      "git push -q origin main --follow-tags",
      'release_tag_pushed_at_head && echo "tagged:pushed" || echo "tagged:no"',
      // origin/main moves on past the release commit.
      "git clone -q -b main ../origin.git ../other",
      "(cd ../other && g commit -q --allow-empty -m two && git push -q origin main)",
      '(assert_up_to_date_with_origin) && echo "resume-behind:ok" || echo "resume-behind:refused"',
      // Without the tag on origin, the same lag is refused.
      "g tag -d v1.0.0 >/dev/null",
      "git push -q origin :refs/tags/v1.0.0",
      '(assert_up_to_date_with_origin) && echo "untagged-behind:ok" || echo "untagged-behind:refused"',
      // A tag on origin whose commit never reached main.
      "g commit -q --allow-empty -m stray",
      "g tag -a v1.0.0 -m v1.0.0",
      "git push -q origin refs/tags/v1.0.0",
      '(assert_up_to_date_with_origin) && echo "stray:ok" || echo "stray:refused"',
    ].join("\n");
    const root = mkdtempSync(join(tmpdir(), "aws-mcp-resume-"));
    try {
      const run = spawnSync("bash", ["-c", script], {
        encoding: "utf-8",
        env: { ...process.env, PROBE_ROOT: root.replaceAll("\\", "/"), GIT_TERMINAL_PROMPT: "0" },
      });
      if (run.error) {
        t.skip("bash is not available");
        return;
      }
      assert.equal(run.status, 0, run.stderr);
      const results = run.stdout.split("\n").filter((l) => /^[a-z-]+:[a-z]+$/.test(l));
      assert.deepEqual(results, [
        "untagged-current:ok",
        "untagged:no",
        "local-tag:no",
        "tagged:pushed",
        "resume-behind:ok",
        "untagged-behind:refused",
        "stray:refused",
      ]);
      assert.match(run.stdout, /FAIL: HEAD does not contain origin\/main/);
      assert.match(run.stdout, /FAIL: v1\.0\.0 is on origin at HEAD .*never landed on main/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
