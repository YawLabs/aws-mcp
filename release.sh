#!/bin/bash
# =============================================================================
# Release Script — Build, tag, publish to npm, create GitHub release
# =============================================================================
# Usage:
#   ./release.sh <new-version>    — full release from local machine, on main
#
# There is no CI mode: this repo has no CI by design, so the workstation is
# always the publisher. An ambient CI=true is ignored.
#
# If interrupted, re-run with the same version: every step checks the state an
# earlier run left (package.json version, the tag on HEAD and on origin, the
# version on npm, the GitHub release, the registry entry) and skips what is
# already done. A re-run requires a tree that is clean apart from the bump files
# (package.json, package-lock.json, CHANGELOG.md, server.json) and a local tag,
# if any, that points at HEAD -- otherwise it stops rather than guess.
# A re-run whose tag already reached origin at HEAD pushes nothing, so it only
# needs origin/main to contain HEAD, not the reverse.
# =============================================================================

set -euo pipefail
trap 'echo -e "\n\033[0;31m  ✗ Release failed at line $LINENO (exit code $?)\033[0m"' ERR

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m'

step() { echo -e "\n${CYAN}=== [$1/$TOTAL_STEPS] $2 ===${NC}"; }
info() { echo -e "${GREEN}  ✓ $1${NC}"; }
# RELEASE_WARNINGS counts warnings so the final line cannot say "successfully"
# over one. Only calls in this shell count -- not ones inside a ( ) subshell.
RELEASE_WARNINGS=0
warn() { RELEASE_WARNINGS=$((RELEASE_WARNINGS + 1)); echo -e "${YELLOW}  ! $1${NC}"; }
fail() { echo -e "${RED}  ✗ $1${NC}"; exit 1; }

# Temp files and dirs to remove on exit, however the script ends. One EXIT trap
# for all of them: a second `trap ... EXIT` would replace the first.
CLEANUP_PATHS=()
cleanup_paths() { [ "${#CLEANUP_PATHS[@]}" -eq 0 ] || rm -rf "${CLEANUP_PATHS[@]}"; }
trap cleanup_paths EXIT

# --- CHANGELOG promotion (ported from ctxlint) ---------------------------
# These scripts never promoted the [Unreleased] heading, so documented work
# accumulated there and shipped versions went out undocumented -- the cause of
# seven backfilled entries across this fleet on 2026-08-23. The promotion then
# skipped any release with nothing under [Unreleased], and step 6 took the
# GitHub release notes from commit subjects regardless, so ten versions shipped
# on 2026-09-13 with no changelog entry and subject-list release notes.
#
# Every release now gets a `## [<version>]` entry, and step 6 sources the
# release notes from it:
#   * [Unreleased] has content -> it becomes the version section, and a fresh,
#     empty [Unreleased] heading is left above it for the next change.
#   * [Unreleased] is empty or absent -> a version section is generated from
#     the commit subjects since the previous tag. Raw subjects are less than a
#     hand-written entry, but a version with no entry at all reads as a mistake.
#   * The Keep-a-Changelog link references at the bottom, when the file has
#     them, are moved along: [Unreleased] compares from the new tag, and the
#     version gets its own compare link.

changelog_section() {
  [ -f CHANGELOG.md ] || return 0
  awk -v heading="$1" '
    index($0, "## [" heading "]") == 1 { capture=1; next }
    capture && /^## \[/ { exit }
    capture { print }
  ' CHANGELOG.md
}

# True when a section body carries any non-whitespace content.
changelog_nonempty() { [ -n "$(echo "$1" | tr -d '[:space:]')" ]; }

# Reuse whatever separator this file already puts between version and date.
# The fleet mixes an em-dash and "--"; promoting with a hardcoded one would
# introduce a third style into whichever repos do not use it.
changelog_dash() {
  local d
  d=$(sed -nE 's/^## \[[0-9][^]]*\][[:space:]]+([^[:space:]]+)[[:space:]]+[0-9]{4}-[0-9]{2}-[0-9]{2}.*/\1/p' CHANGELOG.md 2>/dev/null | head -1)
  if [ -n "$d" ]; then printf '%s' "$d"; else printf '%s' '--'; fi
}

# The tag this release is compared against: the newest v* tag reachable from
# HEAD other than this release's own (a re-run after tagging must not compare
# the version with itself). Empty on a first release.
changelog_prev_tag() {
  git describe --tags --abbrev=0 --match 'v*' --exclude "v${VERSION}" 2>/dev/null || true
}

# The body of a generated entry: one bullet per commit subject since the
# previous tag, newest first, with version-bump commits dropped.
changelog_generated_body() {
  local prev=$1 range subjects
  if [ -n "$prev" ]; then range="${prev}..HEAD"; else range="HEAD"; fi
  subjects=$(git log --no-merges --format='%s' "$range" 2>/dev/null \
    | grep -vE '^v[0-9]+\.[0-9]+\.[0-9]+$' | sed 's/^/- /' || true)
  [ -n "$subjects" ] || subjects="- Maintenance release; no changes since ${prev:-the previous release}."
  printf '### Changed\n%s\n' "$subjects"
}

# Keep-a-Changelog link references, when the file uses them: [Unreleased]
# compares from the new tag, and the version gets its own compare link (or a
# tag link on a first release). A version link that already exists is kept.
changelog_update_links() {
  local prev=$1 tmp
  grep -qE '^\[Unreleased\]: .*/compare/.*\.\.\.HEAD' CHANGELOG.md || return 0
  tmp=$(mktemp)
  awk -v ver="$VERSION" -v prev="$prev" -v have_link="$(grep -c "^\[${VERSION}\]: " CHANGELOG.md || true)" '
    !done && /^\[Unreleased\]: .*\/compare\/.*\.\.\.HEAD/ {
      url=$0; sub(/^\[Unreleased\]: /, "", url); sub(/\/compare\/.*$/, "", url)
      print "[Unreleased]: " url "/compare/v" ver "...HEAD"
      if (have_link == 0) {
        if (prev != "") print "[" ver "]: " url "/compare/" prev "...v" ver
        else print "[" ver "]: " url "/releases/tag/v" ver
      }
      done=1; next
    }
    { print }
  ' CHANGELOG.md > "$tmp" || { rm -f "$tmp"; fail "CHANGELOG.md link update failed"; }
  mv "$tmp" CHANGELOG.md
}

# Make sure `## [<version>] <dash> <today>` exists: promote [Unreleased] when it
# has content, otherwise generate the section from the commit subjects.
promote_changelog() {
  [ -f CHANGELOG.md ] || return 0
  local prev
  prev=$(changelog_prev_tag)
  if changelog_nonempty "$(changelog_section "$VERSION")"; then
    info "CHANGELOG.md already has an entry for v${VERSION}"
    changelog_update_links "$prev"
    return 0
  fi
  local today tmp dash heading body
  today=$(date +%F)
  dash=$(changelog_dash)
  heading="## [${VERSION}] ${dash} ${today}"
  tmp=$(mktemp)
  if changelog_nonempty "$(changelog_section "Unreleased")"; then
    # Rewrite only the FIRST [Unreleased] heading: a stray later mention (a link
    # reference, a quoted example) must not become a second, bogus heading.
    awk -v repl="$heading" '
      !promoted && index($0, "## [Unreleased]") == 1 { print "## [Unreleased]"; print ""; print repl; promoted=1; next }
      { print }
    ' CHANGELOG.md > "$tmp" || { rm -f "$tmp"; fail "CHANGELOG.md promotion failed"; }
    info "CHANGELOG.md: promoted [Unreleased] -> [${VERSION}] ${dash} ${today}"
  else
    body=$(changelog_generated_body "$prev")
    warn "CHANGELOG.md has no [Unreleased] content -- writing [${VERSION}] from the commit subjects since ${prev:-the first commit}; edit it if they undersell the release"
    # Insert below an empty [Unreleased] heading, else above the first version
    # heading, else at the end of the file.
    # The body goes through the environment, not -v: awk -v processes escape
    # sequences, so a subject naming C:\Users or carrying \t came out mangled.
    CHANGELOG_BODY="$body" awk -v heading="$heading" '
      BEGIN { body = ENVIRON["CHANGELOG_BODY"] }
      !done && index($0, "## [Unreleased]") == 1 { print; print ""; print heading; print ""; print body; done=1; next }
      !done && /^## \[/ { print heading; print ""; print body; print ""; done=1 }
      { print }
      END { if (!done) { print ""; print heading; print ""; print body } }
    ' CHANGELOG.md > "$tmp" || { rm -f "$tmp"; fail "CHANGELOG.md entry generation failed"; }
    info "CHANGELOG.md: added [${VERSION}] ${dash} ${today} from commit subjects"
  fi
  mv "$tmp" CHANGELOG.md
  changelog_update_links "$prev"
}

# Backstop for the promotion above: every release has an entry now, so a
# missing one means promote_changelog did not run or did not land, and the
# release notes in step 6 would silently fall back to commit subjects.
assert_changelog_promoted() {
  [ -f CHANGELOG.md ] || return 0
  changelog_nonempty "$(changelog_section "$VERSION")" && return 0
  fail "CHANGELOG.md has no '## [${VERSION}]' entry -- promote_changelog did not run or did not land."
}

# Release notes for step 6: the version's changelog section, trimmed of the
# blank lines around it. assert_changelog_promoted guarantees that section
# whenever CHANGELOG.md exists; without one, the notes are the same generated
# body promote_changelog would write, against the same previous tag
# (changelog_prev_tag) -- one notion of "previous release", not two. Step 4
# has verified that v${VERSION} is HEAD, so ..HEAD is ..v${VERSION}.
release_notes() {
  local notes
  notes=$(changelog_section "$VERSION" | sed -e '/./,$!d' | sed -e :a -e '/^\n*$/{$d;N;ba' -e '}')
  if changelog_nonempty "$notes"; then
    printf '%s\n' "$notes"
  else
    changelog_generated_body "$(changelog_prev_tag)"
  fi
}

# version_order A B: prints -1, 0 or 1 as A is below, equal to or above B,
# comparing X.Y.Z numerically per field (so 2.10.0 > 2.9.0). node, not sort -V:
# BSD sort on older macOS has no -V.
version_order() {
  node -e '
    const p = (s) => s.split(".").map((n) => parseInt(n, 10) || 0);
    const [a, b] = [p(process.argv[1]), p(process.argv[2])];
    let r = 0;
    for (let i = 0; i < 3 && r === 0; i++) r = a[i] < b[i] ? -1 : a[i] > b[i] ? 1 : 0;
    process.stdout.write(String(r));
  ' "$1" "$2"
}

# True when npm itself serves @yawlabs/aws-mcp@${VERSION}: a 200 from the
# per-version document, the exact URL the MCP Registry's validator fetches. NOT
# `npm view`: that reads the whole packument, which registry.npmjs.org serves
# from Cloudflare's edge for up to 300 s (Cache-Control: public, max-age=300;
# measured 2026-09-28 still HIT with no-cache request headers), so right after a
# publish it can keep saying the version is absent. The per-version document is
# served uncached (CF-Cache-Status DYNAMIC). The `_` query is belt-and-braces
# against that changing; npm ignores it. Probe-only: any failure reads as "not
# served".
npm_version_live() {
  local code
  if command -v curl >/dev/null 2>&1; then
    code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 \
      -H 'Cache-Control: no-cache' -H 'Pragma: no-cache' \
      "https://registry.npmjs.org/@yawlabs%2Faws-mcp/${VERSION}?_=$(date +%s)${RANDOM}" 2>/dev/null || true)
    [ "$code" = "200" ]
  else
    [ "$(npm view "@yawlabs/aws-mcp@${VERSION}" version --prefer-online 2>/dev/null || echo "")" = "$VERSION" ]
  fi
}

# True for the only GitHub token kind that can publish io.github.YawLabs/*:
# a classic personal access token (ghp_). The registry refuses other kinds at
# login with a 401 -- "This type of token is not accepted" -- including the
# gho_ OAuth token `gh auth token` returns after a browser `gh auth login`
# (v2.7.6's step 7 died on exactly that, after npm and the GitHub release had
# shipped). A fine-grained github_pat_ token logs in, but cannot be relied on
# to read org roles, and the interactive `mcp-publisher login github` device
# flow cannot read them at all: its session publishes only io.github.<user>/*,
# and an org namespace gets a 403. So the classic PAT with read:org it is. The
# registry started refusing gho_ on 2026-12-06 (GHSA-gffq-g4jm-4rph, upstream
# 37538c7 "Tighten GitHub token validation").
# The whole value must be ghp_ plus alphanumerics. A bare `ghp_*` glob also
# passed "ghp_" alone and a token with a trailing CR (a CRLF line in
# ~/.bash_profile), which then failed at step 7's login, after npm and the
# GitHub release had shipped.
registry_token_accepted() {
  [[ "$1" =~ ^ghp_[A-Za-z0-9]+$ ]]
}

# The mcp-publisher release asset arch: amd64 or arm64. On Windows it comes
# from the environment, not `uname -m`: Git Bash is an x64 build, and under
# x64 emulation on an ARM64 machine it reports x86_64 -- and so do
# PROCESSOR_ARCHITECTURE (AMD64) and PROCESSOR_ARCHITEW6432 (unset), so
# PROCESSOR_IDENTIFIER ("ARMv8 (64-bit) ...") is read too. Args: os uname-m
# PROCESSOR_ARCHITEW6432 PROCESSOR_ARCHITECTURE PROCESSOR_IDENTIFIER.
mcp_publisher_arch() {
  if [ "$1" = "windows" ]; then
    case "${3:-}|${4:-}|${5:-}" in
      ARM64\|* | *\|ARM64\|* | *\|ARMv8* | *\|ARM64*) echo arm64; return ;;
    esac
  fi
  echo "$2" | sed 's/x86_64/amd64/;s/aarch64/arm64/'
}

# SKIP_LINT=1 escape hatch -- wraps `npm`/`pnpm` so lint-related runs are
# no-ops.
#
# THIS SHOULD NOW BE UNNECESSARY, and reaching for it is a signal something
# regressed. `npm run lint` routes through scripts/lint.mjs, whose job is
# narrow: when the native biome binary for THIS host is unusable, provision and
# run the x64 build OF THE SAME VERSION under emulation. Verified: `npm run
# lint` exits 0 on Windows ARM64.
#
# The earlier text here blamed "the MINGW64-ARM64 npm-run-script wrapper" and
# justified skipping with "CI catches lint regressions anyway". Both were wrong.
# `npm run` is fine on that host (a plain node script through the same wrapper
# exits 0); the crash comes from `@biomejs/cli-win32-arm64/biome.exe` itself,
# reproducible by invoking that binary directly with no npm in the picture.
#
# But it is PER-VERSION and CHECK-shaped, not a standing arm64 defect: 2.5.4 --
# the version this repo installed then -- exits 139 / 0xC0000005 on a check run while
# answering `--version` with exit 0, whereas 2.4.16 and 2.5.13 run correctly on
# the same host (measured 2026-09-11). So "the binary starts" is never evidence
# the gate works, and a future bump may need no emulation at all.
#
# And this repo ships NO CI by design -- there is no .github/workflows, and
# `gh api repos/YawLabs/aws-mcp/actions/permissions --jq .enabled` returns false
# (checked 2026-09-11) -- so nothing downstream re-checks formatting. Skipping
# the lint step means the release is published unlinted, full stop.
#
# So: only set SKIP_LINT=1 if scripts/lint.mjs cannot produce a result at all,
# and treat that as a bug to fix rather than a step to routinely skip.
#
# SKIP_TEST=1 is the parallel escape hatch for `npm test` / `npm run test*`.
# Apply only when local tests are unreliable due to PLATFORM issues -- not
# code issues. The known case: Windows ARM64 subprocess-timing flakes in
# aws-cli.integration / sso.integration / auth.test that race on event-loop
# scheduling under sustained laptop load.
#
# Same correction as above applies: this text used to say "CI on standard
# runners is the authoritative test check", and there is no CI. Skipping the
# tests means publishing untested, with nothing downstream to catch it.
#
# A timing flake is also worth diagnosing rather than skipping past, because
# green-when-serialized is a specific and cheap signal:
#   node --test --test-concurrency=1 "dist/**/*.test.js"
# Green serialized + red parallel means a fixed-duration assumption is racing
# `node --test`'s parallel file execution -- find that assertion and widen or
# re-anchor it. Judge by failure RATE over several runs; one red run proves as
# little as one green one.
if [ "${SKIP_LINT:-}" = "1" ] || [ "${SKIP_TEST:-}" = "1" ]; then
  npm() {
    if [ "${SKIP_LINT:-}" = "1" ] && [ "$1" = "run" ] && [[ "$2" == lint* ]]; then
      warn "SKIP_LINT=1 -- noop 'npm run $2'"
      return 0
    fi
    if [ "${SKIP_TEST:-}" = "1" ] && { [ "$1" = "test" ] || { [ "$1" = "run" ] && [[ "$2" == test* ]]; }; }; then
      warn "SKIP_TEST=1 -- noop 'npm $*'"
      return 0
    fi
    command npm "$@"
  }
  pnpm() {
    if [ "${SKIP_LINT:-}" = "1" ] && [ "$1" = "run" ] && [[ "$2" == lint* ]]; then
      warn "SKIP_LINT=1 -- noop 'pnpm run $2'"
      return 0
    fi
    if [ "${SKIP_TEST:-}" = "1" ] && { [ "$1" = "test" ] || { [ "$1" = "run" ] && [[ "$2" == test* ]]; }; }; then
      warn "SKIP_TEST=1 -- noop 'pnpm $*'"
      return 0
    fi
    command pnpm "$@"
  }
fi

TOTAL_STEPS=9

VERSION="${1:-}"

# The version is always an argument. There used to be a CI mode that derived it
# from GITHUB_REF_NAME and was switched on by CI=true -- unreachable on purpose
# (no CI), but an ambient CI=true from a shell or harness skipped the dirty-tree
# check, the confirmation and the commit/tag/push, then ran an npm publish
# --provenance that cannot work off a CI provider. Removed, not gated.
if [ -z "$VERSION" ]; then
  echo "Usage: ./release.sh <version>"
  echo "  e.g. ./release.sh 0.2.0"
  exit 1
fi

if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  fail "Invalid version format: $VERSION (expected X.Y.Z)"
fi

echo -e "${CYAN}Pre-flight checks...${NC}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

command -v node >/dev/null || fail "node not installed"
command -v npm >/dev/null  || fail "npm not installed"
# jq rewrites server.json in step 3, and gh creates the GitHub release in step 6
# -- AFTER the irreversible npm publish. Both are checked here so a missing or
# logged-out tool fails before anything is changed, not halfway through.
command -v jq >/dev/null   || fail "jq not installed (step 3 uses it to sync server.json)"
command -v gh >/dev/null   || fail "gh not installed (step 6 creates the GitHub release with it)"
gh auth status --hostname github.com >/dev/null 2>&1 \
  || fail "gh is not logged in to github.com -- run 'gh auth login' first (step 6 needs it, after the npm publish)"

# Step 4 commits and tags HEAD, then pushes `main`. From any other branch the
# tag lands on a commit that push never sends, npm publishes that branch's
# tree, and step 6 creates the missing tag on origin's main -- a GitHub release
# pointing at a commit npm does not carry. No override: off main the push is
# wrong by construction, so there is nothing to opt into.
RELEASE_BRANCH=$(git symbolic-ref --quiet --short HEAD 2>/dev/null || echo "")
if [ "$RELEASE_BRANCH" != "main" ]; then
  fail "Releases are cut from main; HEAD is on ${RELEASE_BRANCH:-a detached HEAD}. Check out main and re-run."
fi

# HEAD must contain origin/main: a stale or diverged local main would be
# rejected by step 4's push only AFTER the bump commit and tag exist locally,
# leaving them to unwind before the re-run. Fetched fresh, never cached.
#
# The exception is a resume whose push already happened: v$VERSION exists
# locally and on origin, as the same tag object, naming HEAD. Nothing will be
# pushed then (step 4 skips the push), so origin/main moving on past the
# release commit is harmless -- and requiring HEAD to contain it would make the
# resume impossible, since pulling moves HEAD off the tag and step 4's
# tag-at-HEAD check then refuses. That case only requires origin/main to
# contain HEAD, i.e. the release commit really landed on main.
# release_tag_pushed_at_head: the tag test above; reads git and origin on
# every call. Called only in conditions (set -e does not apply there).
release_tag_pushed_at_head() {
  git rev-parse -q --verify "refs/tags/v${VERSION}" >/dev/null || return 1
  [ "$(git rev-parse "v${VERSION}^{commit}")" = "$(git rev-parse HEAD)" ] || return 1
  local origin_tag_sha
  origin_tag_sha=$(git ls-remote --tags origin "refs/tags/v${VERSION}" 2>/dev/null | awk '{print $1}' || true)
  [ -n "$origin_tag_sha" ] && [ "$origin_tag_sha" = "$(git rev-parse "refs/tags/v${VERSION}")" ]
}
assert_up_to_date_with_origin() {
  git fetch --quiet origin main \
    || fail "git fetch origin main failed -- cannot confirm HEAD contains origin/main. Fix remote access and re-run."
  if release_tag_pushed_at_head; then
    if ! git merge-base --is-ancestor HEAD origin/main; then
      fail "v${VERSION} is on origin at HEAD ($(git rev-parse --short HEAD)), but origin/main ($(git rev-parse --short origin/main)) does not contain that commit -- the release commit never landed on main. Resolve that before re-running."
    fi
    return 0
  fi
  if ! git merge-base --is-ancestor origin/main HEAD; then
    fail "HEAD does not contain origin/main ($(git rev-parse --short origin/main)) -- local main is behind or diverged. Pull/rebase first, then re-run."
  fi
}
assert_up_to_date_with_origin

CURRENT_VERSION=$(node -p "require('./package.json').version")
# The version must move forward: equal is a resume of an interrupted run, lower
# would publish a version below what package.json (and likely npm) already
# carries.
case "$(version_order "$VERSION" "$CURRENT_VERSION")" in
  1 | 0) ;;
  -1) fail "v${VERSION} is below the current v${CURRENT_VERSION} -- a release must be greater (or equal, to resume)." ;;
  *) fail "Could not compare v${VERSION} with v${CURRENT_VERSION}" ;;
esac
# --- oam floor preflight -------------------------------------------------
# The policy is that the launcher's floor is the latest oam release and the server
# is verified on that one release. oam ships often enough that this goes stale
# between releases on its own: 0.16.3 was published two hours before the 2.5.0
# release that pinned it. So ask before publishing rather than discovering it in a
# bug report.
#
# The DRIFT half of this check (does the whole repo agree on the floor?) needs no
# network and runs in the test suite instead, so step 2 already covers it.
#
# Exits non-zero when the floor is behind; AWS_MCP_ALLOW_STALE_OAM=1 is the
# deliberate way past it. A machine with no network is not a failure -- the check
# says so and continues. Unconditional, like the Yaw MCP check below: a missing
# checker is a broken tree, not a reason to skip the gate.
#
# The GitHub API read is authenticated with gh's token when GH_TOKEN is unset:
# unauthenticated reads are rate-limited per IP (a 403). An error ANSWER prints
# a WARNING that is counted here, unlike a plain offline machine.
echo ""
OAM_FLOOR_OUT=$(GH_TOKEN="${GH_TOKEN:-$(gh auth token 2>/dev/null || true)}" node scripts/check-oam-floor.mjs 2>&1) \
  || { echo "$OAM_FLOOR_OUT"; fail "oam floor check failed -- see above. Set AWS_MCP_ALLOW_STALE_OAM=1 to release on the old floor deliberately."; }
echo "$OAM_FLOOR_OUT"
if echo "$OAM_FLOOR_OUT" | grep -q "WARNING"; then
  warn "oam floor staleness was NOT checked -- see the WARNING above"
elif echo "$OAM_FLOOR_OUT" | grep -q "STALE:"; then
  warn "Releasing on a stale oam floor (AWS_MCP_ALLOW_STALE_OAM=1)"
fi

# The Yaw MCP floor: drift (YAW_MCP_MIN vs the README claim and the
# @yawlabs/mcp-compliance devDependency) fails the release, and `npm test`
# already runs that half (src/yaw-mcp-floor.test.ts). A newer @yawlabs/mcp on
# npm is only a WARNING -- nothing at runtime reads this floor -- so it prints
# and the release continues. Offline it says so and passes.
YAW_FLOOR_OUT=$(node scripts/check-yaw-mcp-floor.mjs 2>&1) || { echo "$YAW_FLOOR_OUT"; fail "Yaw MCP floor drift -- see above."; }
echo "$YAW_FLOOR_OUT"
if echo "$YAW_FLOOR_OUT" | grep -q "WARNING"; then
  warn "Yaw MCP floor is behind the latest @yawlabs/mcp -- continuing"
else
  info "Yaw MCP floor has no drift"
fi

# ---- MCP Registry credential (step 7) ----
# Checked HERE, in pre-flight, so a credential the registry will refuse stops
# the run before anything ships -- v2.7.6 found out at step 7, after npm and
# the GitHub release were already out. Checked again at step 7, which re-reads
# MCP_REGISTRY_TOKEN rather than carrying this call's result over.
#
# The only route this script supports is MCP_REGISTRY_TOKEN set to a classic
# PAT (ghp_) with read:org, owned by a YawLabs org Owner (see
# registry_token_accepted for why nothing else works). There is deliberately
# no `gh auth token` fallback any more: gh's token is a gho_ OAuth token after
# a browser login, which the registry refuses.
# Sets MCP_REGISTRY_LOGIN_TOKEN; MCP_REGISTRY_TOKEN itself is never rewritten.
resolve_registry_auth() {
  MCP_REGISTRY_LOGIN_TOKEN="${MCP_REGISTRY_TOKEN:-}"
  local routes="Publishing io.github.YawLabs/* needs a non-interactive 'mcp-publisher login github' with a classic PAT: set MCP_REGISTRY_TOKEN to a classic personal access token (ghp_) with read:org, owned by a YawLabs org Owner. The interactive 'mcp-publisher login github' device flow cannot read org roles, and a gho_ token from 'gh auth token' is refused."
  if [ -z "$MCP_REGISTRY_LOGIN_TOKEN" ]; then
    fail "MCP_REGISTRY_TOKEN is unset. ${routes}"
  fi
  if ! registry_token_accepted "$MCP_REGISTRY_LOGIN_TOKEN"; then
    local kind="an unrecognized"
    # Only a short lowercase prefix is ever printed -- never the token itself.
    [[ "$MCP_REGISTRY_LOGIN_TOKEN" =~ ^([a-z]{2,4}|github_pat)_ ]] && kind="a ${BASH_REMATCH[1]}_"
    fail "MCP_REGISTRY_TOKEN is ${kind} token, not a classic PAT (ghp_). ${routes}"
  fi
}
if [ -f server.json ]; then
  resolve_registry_auth
  info "MCP Registry: MCP_REGISTRY_TOKEN is a classic PAT"
fi

RESUMING=false

if [ "$CURRENT_VERSION" = "$VERSION" ]; then
  RESUMING=true
  # A resume may find the bump files modified (an earlier run stopped between
  # step 3 and the commit), but nothing else: any other change would be swept
  # into npm's tarball or left out of the tagged commit.
  RESUME_DIRT=$(git status --porcelain -- . ':(exclude)package.json' ':(exclude)package-lock.json' \
    ':(exclude)CHANGELOG.md' ':(exclude)server.json')
  if [ -n "$RESUME_DIRT" ]; then
    echo "$RESUME_DIRT"
    fail "Resuming v${VERSION}, but the working tree has changes beyond the bump files (above). Commit or stash them first."
  fi
  info "Already at v${VERSION} — resuming"
else
  if [ -n "$(git status --porcelain)" ]; then
    fail "Working directory not clean. Commit or stash changes first."
  fi
  info "Current: v${CURRENT_VERSION} → v${VERSION}"
fi

if [ "$RESUMING" != "true" ]; then
  echo ""
  echo -e "${YELLOW}About to release v${VERSION}. This will:${NC}"
  echo "  1. Run lint + tests + MCP compliance"
  echo "  2. Build"
  echo "  3. Bump version in package.json"
  echo "  4. Commit, tag, and push"
  echo "  5. Publish to npm"
  echo "  6. Create GitHub release"
  echo "  7. Publish to MCP Registry"
  echo "  8. Smoke test published package"
  echo "  9. Verify"
  echo ""
  if [ -t 0 ]; then
    read -p "Continue? (y/N) " -n 1 -r
    echo
    if [[ ! $REPLY =~ ^[Yy]$ ]]; then
      echo "Aborted."
      exit 0
    fi
  else
    info "Non-interactive shell -- proceeding without confirmation"
  fi
fi

# A version npm already serves was linted, tested and graded by the run that
# published it, and nothing below can change what npm holds -- so a resume past
# the publish skips steps 1-2 instead of spending minutes re-running them. Read
# once here for both: a published version cannot become unpublished in between.
if npm_version_live; then ALREADY_ON_NPM=true; else ALREADY_ON_NPM=false; fi

step 1 "Lint"
if [ "$ALREADY_ON_NPM" = "true" ]; then
  info "v${VERSION} is already live on npm -- skipping lint (it gated that publish)"
else
  npm run lint || fail "Lint failed"
  info "Lint passed"
fi

step 2 "Test"
if [ "$ALREADY_ON_NPM" = "true" ]; then
  info "v${VERSION} is already live on npm -- skipping build, tests and MCP compliance (they gated that publish)"
else
  npm run build || fail "Build failed"
  # There is no CI, so this is the only run of the whole suite that is guaranteed
  # to happen before a publish -- and the opt-in real-CLI suites
  # (*.realcli.test.ts, the ones that wait out real timeouts and retries) are the
  # only tests that check the fake CLI's claims against the AWS CLI actually
  # installed here. They add a minute or two and need nothing but loopback; the
  # fast real-CLI suites already run on every `npm test`. Respects an explicit
  # AWS_MCP_REAL_CLI_TESTS=0 for a box with no AWS CLI v2, where every such suite
  # skips itself anyway.
  export AWS_MCP_REAL_CLI_TESTS="${AWS_MCP_REAL_CLI_TESTS:-1}"
  npm test || fail "Tests failed"
  info "All tests passed"

  # MCP compliance, graded with @yawlabs/mcp-compliance (pinned in
  # devDependencies; see scripts/check-compliance.mjs), against the launcher under
  # AWS_MCP_RUNTIME=node and again under oam. A required-test failure stops the
  # release. A leg that could not run (package not installed, no oam on PATH)
  # exits 2 and is reported as a WARNING here -- never as a green step -- and
  # AWS_MCP_SKIP_COMPLIANCE=1 is the deliberate, loudly-reported way past it.
  if [ "${AWS_MCP_SKIP_COMPLIANCE:-}" = "1" ]; then
    warn "AWS_MCP_SKIP_COMPLIANCE=1 -- MCP compliance NOT checked for this release"
  else
    # `|| status=$?`, not set +e: a bare failing command would still fire the ERR trap.
    COMPLIANCE_STATUS=0
    node scripts/check-compliance.mjs || COMPLIANCE_STATUS=$?
    case "$COMPLIANCE_STATUS" in
      0) info "MCP compliance passed (node and oam)" ;;
      2) warn "MCP compliance only partly checked -- see the WARNING above" ;;
      *) fail "MCP compliance failed -- see above. Set AWS_MCP_SKIP_COMPLIANCE=1 to release without it deliberately." ;;
    esac
  fi
fi # ALREADY_ON_NPM

step 3 "Bump version to $VERSION"
# Re-read from disk -- the version in $CURRENT_VERSION was captured at script
# start; if a prior interrupted run already bumped package.json, this ensures
# the skip-or-bump decision below uses the actual current value.
CURRENT_VERSION=$(node -p "require('./package.json').version")
if [ "$CURRENT_VERSION" = "$VERSION" ]; then
  info "Already at v${VERSION} — skipping"
else
  npm version "$VERSION" --no-git-tag-version
  info "package.json bumped"
fi

# server.json is published to the MCP Registry in step 7 and must match the
# tag's version. This runs UNCONDITIONALLY (not inside the bump else above)
# so a resume run where package.json was bumped in a prior invocation still
# syncs server.json -- otherwise mcp-publisher tries to re-publish the
# previous version and gets 400 "cannot publish duplicate version".
# Idempotent: the inner if skips the write when server.json is already in
# sync, so a clean re-run produces no working-tree dirt.
if [ -f server.json ]; then
  CURRENT_SERVER_VERSION=$(jq -r '.version' server.json 2>/dev/null || echo "")
  if [ "$CURRENT_SERVER_VERSION" != "$VERSION" ]; then
    # tr -d: the Windows jq writes CRLF, which would rewrite every line of an
    # LF file.
    jq --arg v "$VERSION" '.version = $v | .packages[0].version = $v' server.json | tr -d '\r' > server.tmp
    mv server.tmp server.json
    info "server.json synced to $VERSION"
  fi
fi

# Promote the heading BEFORE the bump commit, so the rewrite is committed
# with the version bump rather than left dirty in the working tree.
promote_changelog
assert_changelog_promoted

step 4 "Commit, tag, and push"
BUMP_FILES="package.json package-lock.json"
[ -f CHANGELOG.md ] && BUMP_FILES="$BUMP_FILES CHANGELOG.md"
[ -f server.json ] && BUMP_FILES="$BUMP_FILES server.json"
if [ -n "$(git status --porcelain $BUMP_FILES 2>/dev/null)" ]; then
  git add $BUMP_FILES
  git commit -m "v${VERSION}"
  info "Committed version bump"
else
  info "Nothing to commit"
fi

if git tag -l "v${VERSION}" | grep -q "v${VERSION}"; then
  info "Tag v${VERSION} already exists"
else
  # Annotated (-a) so `git push --follow-tags` below picks it up;
  # lightweight tags are ignored by --follow-tags and would silently
  # fail to publish (release commit lands but tag-push is a no-op).
  git tag -a "v${VERSION}" -m "v${VERSION}"
  info "Tag v${VERSION} created"
fi
# A tag left by an earlier run (or made by hand) must tag THIS commit: pushed
# and published as-is, it would give the GitHub release a commit npm does not
# carry. Both re-read now; nothing is cached from earlier.
TAG_COMMIT=$(git rev-parse "v${VERSION}^{commit}")
HEAD_COMMIT=$(git rev-parse HEAD)
if [ "$TAG_COMMIT" != "$HEAD_COMMIT" ]; then
  fail "Tag v${VERSION} points at ${TAG_COMMIT}, but HEAD is ${HEAD_COMMIT} -- delete or move the tag deliberately, then re-run."
fi

# --follow-tags pushes only annotated tags reachable from the pushed
# commits, not every local tag. Avoids accidentally publishing dangling
# experimental tags that happen to be lying around.
# Tag-drift safety: refuse to push if origin already has a tag at this name
# pointing to a different commit (rewound tag elsewhere, parallel release race).
# Without this check, `git push --follow-tags` SILENTLY skips updating the
# tag on origin (the tag exists, no fast-forward happens). The main push
# reports success, but origin's tag stays at the old SHA -- and the later
# `gh release create` step then creates a GitHub release linked to that
# stale commit while npm carries the new one.
ORIGIN_TAG_SHA=$(git ls-remote --tags origin "refs/tags/v${VERSION}" 2>/dev/null | awk '{print $1}')
if [ -n "$ORIGIN_TAG_SHA" ]; then
  LOCAL_TAG_SHA=$(git rev-parse "v${VERSION}")
  if [ "$ORIGIN_TAG_SHA" != "$LOCAL_TAG_SHA" ]; then
    fail "Tag v${VERSION} exists on origin at $ORIGIN_TAG_SHA but local tag points to $LOCAL_TAG_SHA -- resolve the drift before re-running"
  fi
fi

# Re-read here, not carried over from assert_up_to_date_with_origin: a resume
# whose tag and commit are already on origin pushes nothing -- with origin/main
# moved on past the release commit, `git push origin main` would be refused as
# a non-fast-forward.
if release_tag_pushed_at_head && git merge-base --is-ancestor HEAD origin/main; then
  info "v${VERSION} and its commit are already on origin -- nothing to push"
else
  git push origin main --follow-tags
  info "Pushed to origin"
fi
# --follow-tags skips a lightweight tag without a word, so confirm origin now
# carries the tag -- the same object as the local one -- before npm publishes.
ORIGIN_TAG_SHA=$(git ls-remote --tags origin "refs/tags/v${VERSION}" | awk '{print $1}')
if [ -z "$ORIGIN_TAG_SHA" ]; then
  fail "Pushed main, but origin has no tag v${VERSION} (--follow-tags does not send a lightweight tag). Push it: git push origin v${VERSION}"
elif [ "$ORIGIN_TAG_SHA" != "$(git rev-parse "v${VERSION}")" ]; then
  fail "origin's tag v${VERSION} is ${ORIGIN_TAG_SHA}, not the local $(git rev-parse "v${VERSION}") -- resolve the drift before re-running"
fi
info "Tag v${VERSION} confirmed on origin"

step 5 "Publish to npm"
# The workstation is the publisher (release.yml was removed at v1.3.2; there
# is no CI publish path), with an EOTP retry for fresh WebAuthn sessions.
if npm_version_live; then PUBLISHED_VERSION="$VERSION"; else PUBLISHED_VERSION=""; fi
if [ "$PUBLISHED_VERSION" = "$VERSION" ]; then
  info "v${VERSION} already published on npm — skipping"
else
  # No CI publish path -- workstation is the publisher. Retry up to 3 times
  # on EOTP/EAUTH/OTP only (WebAuthn-fresh sessions sometimes need ~30s for
  # the auth backend to propagate); an E403 over an existing version is the
  # already-published case (below); fail fast on everything else so a
  # packaging error doesn't waste 60s spinning.
  ATTEMPT=1
  MAX_ATTEMPTS=3
  NPM_ALREADY_THERE=false
  while true; do
    PUBLISH_LOG=$(mktemp)
    if npm publish --access public 2>&1 | tee "$PUBLISH_LOG"; then
      rm -f "$PUBLISH_LOG"
      break
    fi
    # npm's own word that the version is already there: the E403 "You
    # cannot publish over the previously published versions". Reachable
    # when the skip check above missed a version npm holds -- its read
    # path lagging the write, or this host unable to read it -- which is
    # the state an immediate re-run after a failed later step starts from.
    # Treated as the skip it should have been, not as a token problem.
    if grep -q 'cannot publish over the previously published versions' "$PUBLISH_LOG"; then
      rm -f "$PUBLISH_LOG"
      NPM_ALREADY_THERE=true
      break
    fi
    if ! grep -qE 'EOTP|EAUTH|one-time password|OTP' "$PUBLISH_LOG"; then
      rm -f "$PUBLISH_LOG"
      fail "npm publish failed (non-OTP error -- see output above).

  If the error was E401 or E404, the automation token in ~/.npmrc is dead.
  npm answers an UNAUTHORIZED PUT with 404, not 401, so 'could not be found
  or you do not have permission' here almost always means 'not authorized'
  -- the package is fine. Confirm which it is:

      npm whoami          # E401 => the token is dead

  Fix: mint a NEW automation token (npmjs.com -> Access Tokens -> Generate
  -> Automation), then write these two lines to ~/.npmrc:

      @yawlabs:registry=https://registry.npmjs.org/
      //registry.npmjs.org/:_authToken=npm_YOURTOKEN

  Do NOT run 'npm login --auth-type=web'. It OVERWRITES the automation token
  with a 2FA-bound web session; the next publish then EOTPs on a WebAuthn
  challenge, and any CI sharing that token starts failing too."
    fi
    rm -f "$PUBLISH_LOG"
    if [ $ATTEMPT -ge $MAX_ATTEMPTS ]; then
      fail "npm publish failed after $MAX_ATTEMPTS OTP-class attempts. WebAuthn session may not be propagating."
    fi
    warn "npm publish attempt $ATTEMPT EOTPed -- waiting 30s for WebAuthn session to propagate"
    ATTEMPT=$((ATTEMPT + 1))
    sleep 30
  done
  if [ "$NPM_ALREADY_THERE" = "true" ]; then
    warn "npm already holds @yawlabs/aws-mcp@${VERSION} (its E403 said so) though the pre-publish read did not show it -- treating the publish as done"
  else
    info "Published @yawlabs/aws-mcp@${VERSION} to npm (workstation)"
  fi
fi

step 6 "Create GitHub release"
if gh release view "v${VERSION}" >/dev/null 2>&1; then
  info "GitHub release v${VERSION} already exists — skipping"
else
  # --notes-file, never --notes: the notes come from a CHANGELOG entry, and this
  # release's was long enough that passing it through argv died with "Argument
  # list too long" (exit 126) AFTER npm had published -- so the release had to be
  # finished by hand. A file has no such limit on any platform. (Windows caps a
  # command line at 32,767 characters, which one thorough entry can reach.)
  NOTES_FILE=$(mktemp)
  CLEANUP_PATHS+=("$NOTES_FILE")
  release_notes > "$NOTES_FILE"

  gh release create "v${VERSION}" \
    --title "v${VERSION}" \
    --notes-file "$NOTES_FILE"
  info "GitHub release created (notes from CHANGELOG.md [${VERSION}])"
fi

# --- npm propagation gate (part of step 7, deliberately not a step of its own) ---
#
# `npm publish` returns as soon as the registry ACCEPTS the tarball, but the
# version is not immediately readable from the CDN-backed read path. The MCP
# Registry validates by READING the package, so step 7 has failed with
# "version 'X' was not found (status: 404)" on three consecutive releases
# (2.2.0, 2.2.1, 2.2.2). Each recovered by waiting and re-running the whole
# script -- i.e. every release cost two invocations and a human in the loop.
#
# Polling here makes one invocation enough. Two deliberate choices:
#
#   * npm_version_live (curl), not `npm view`. `npm view` reads the whole
#     packument, which Cloudflare's edge caches for up to 5 min, so a poll
#     through it can keep reporting the pre-publish answer well after the
#     version is live -- the loop would then outlast the condition it is waiting
#     on. The helper reads the same URL the MCP Registry itself validates
#     against, so a success here is evidence about the exact path that was
#     failing.
#   * WARN, never fail, on timeout. If propagation is genuinely stuck, letting
#     mcp-publisher run produces its own precise error naming the version and
#     status; a timeout message from this loop would replace that with something
#     strictly less informative. This gate can only make the release faster,
#     never worse than it was before it existed.
#   * The scope slash is percent-encoded (`@yawlabs%2Faws-mcp`, the `@` left
#     bare): that is the exact URL the MCP Registry's npm validator builds
#     (url.PathEscape in internal/validators/registries/npm.go), so this poll
#     reads the same document it does, as the sibling release scripts do.
#     The literal-slash spelling also resolves, but can be a different entry.
if [ "${SKIP_NPM_WAIT:-}" = "1" ]; then
  warn "SKIP_NPM_WAIT=1 -- not waiting for npm to serve v${VERSION}"
elif ! command -v curl >/dev/null 2>&1; then
  warn "curl not found -- skipping the npm propagation wait; step 7 may 404 on a fresh publish"
else
  PKG_NAME=$(node -p "require('./package.json').name")
  # 600 s: the @yawlabs/fetch-mcp 0.8.2 release (2026-09-29) spent 295 s of
  # the 300 s this used to be waiting for npm to serve its new version.
  NPM_WAIT_TIMEOUT_S=${NPM_WAIT_TIMEOUT_S:-600}
  NPM_WAITED_S=0
  # 5s: this is a remote read on a minutes-scale wait, so a tighter spin buys
  # nothing. (Under MSYS every `sleep` forks a process -- ~0.1s each -- which is
  # noise at this interval but the reason not to poll sub-second.)
  while [ "$NPM_WAITED_S" -lt "$NPM_WAIT_TIMEOUT_S" ]; do
    if npm_version_live; then
      break
    fi
    sleep 5
    NPM_WAITED_S=$((NPM_WAITED_S + 5))
  done
  if [ "$NPM_WAITED_S" -ge "$NPM_WAIT_TIMEOUT_S" ]; then
    warn "npm still does not serve ${PKG_NAME}@${VERSION} after ${NPM_WAIT_TIMEOUT_S}s -- continuing anyway so the registry step can report the precise error"
  elif [ "$NPM_WAITED_S" -gt 0 ]; then
    info "npm is serving v${VERSION} (waited ${NPM_WAITED_S}s for propagation)"
  else
    info "npm is already serving v${VERSION}"
  fi
fi

# mcp_bounded <command...>: run one mcp-publisher call -- a login or a publish
# -- with a time limit, so a registry that never answers cannot hang the
# release. mcp-publisher sends with a bare Go http.Client: Go's default
# transport gives up on a dial after 30 s and on a TLS handshake after 10 s,
# but waits for the answer with no limit at all. The limit here is
# MCP_PUBLISH_TIMEOUT_S seconds (default 90; 0 turns it off), then TERM, then
# KILL MCP_PUBLISH_KILL_AFTER_S seconds later (default 10; at least 1, since
# timeout(1) reads 0 as never), through coreutils timeout(1). --foreground
# keeps mcp-publisher in the terminal's process group, so Ctrl-C still reaches
# it. Git Bash and most glibc distributions ship GNU timeout, Ubuntu 26.04 LTS
# ships uutils' compatible one (its banner also says coreutils), and macOS
# gets it as gtimeout from Homebrew coreutils. BusyBox (Alpine) and Windows'
# own timeout.exe are different programs, which is why the version banner is
# checked. Without a coreutils timeout the call runs unbounded, and a warning
# says so. A call the limit stopped exits 124 -- or 137 when the KILL was
# needed, on newer coreutils such as GNU 9.4 (Git Bash's 8.32 exits 124 even
# then) -- prints a line on stderr saying so, and sets MCP_BOUNDED_STOPPED.
mcp_timeout_setup() {
  MCP_TIMEOUT_READY=1
  MCP_PUBLISH_TIMEOUT_S="${MCP_PUBLISH_TIMEOUT_S:-90}"
  case "$MCP_PUBLISH_TIMEOUT_S" in
    '' | *[!0-9]*)
      warn "MCP_PUBLISH_TIMEOUT_S='${MCP_PUBLISH_TIMEOUT_S}' is not whole seconds -- using 90" >&2
      MCP_PUBLISH_TIMEOUT_S=90
      ;;
  esac
  local kill_after="${MCP_PUBLISH_KILL_AFTER_S:-10}"
  case "$kill_after" in
    '' | *[!0-9]*) kill_after=0 ;;
  esac
  if [ "$kill_after" -eq 0 ]; then
    warn "MCP_PUBLISH_KILL_AFTER_S='${MCP_PUBLISH_KILL_AFTER_S}' is not whole seconds above 0 -- using 10" >&2
    kill_after=10
  fi
  MCP_PUBLISH_KILL_AFTER_S="$kill_after"
  MCP_TIMEOUT_BIN=""
  local t
  for t in timeout gtimeout; do
    command -v "$t" >/dev/null 2>&1 || continue
    case "$("$t" --version 2>/dev/null || true)" in
      *coreutils*)
        MCP_TIMEOUT_BIN="$t"
        break
        ;;
    esac
  done
  if [ -z "$MCP_TIMEOUT_BIN" ]; then
    warn "Neither timeout nor gtimeout on PATH is the coreutils one -- a registry that never answers would hang the MCP Registry step" >&2
  fi
}
mcp_bounded() {
  [ -n "${MCP_TIMEOUT_READY:-}" ] || mcp_timeout_setup
  MCP_BOUNDED_STOPPED=""
  if [ -z "$MCP_TIMEOUT_BIN" ]; then
    "$@"
    return
  fi
  local rc=0
  "$MCP_TIMEOUT_BIN" --foreground -k "$MCP_PUBLISH_KILL_AFTER_S" "$MCP_PUBLISH_TIMEOUT_S" "$@" || rc=$?
  if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then
    MCP_BOUNDED_STOPPED=1
    echo "mcp-publisher did not answer within ${MCP_PUBLISH_TIMEOUT_S}s -- stopped it" >&2
  fi
  return "$rc"
}
# mcp_login_fail <message>: fail on a login that did not go through, with
# <message> -- unless the time limit stopped it. That is the registry not
# answering, not a bad credential, and the failure says so instead.
mcp_login_fail() {
  if [ -n "${MCP_BOUNDED_STOPPED:-}" ]; then
    fail "The MCP Registry did not answer the mcp-publisher login within ${MCP_PUBLISH_TIMEOUT_S}s -- npm + GitHub release succeeded, but the MCP Registry step did not. Retry the step (re-run the script) once the registry answers."
  fi
  fail "$1"
}
# The first mcp_bounded call sets the limit up; a value inherited from the
# environment must not stand in for that.
MCP_TIMEOUT_READY=""

step 7 "Publish to MCP Registry"
# Publishing here updates the Official MCP Registry, which is the canonical
# source MCP clients query directly. Some downstream catalogs CAN auto-source
# from the registry, but it is NOT guaranteed or universal: as of 2026-06-07,
# @yawlabs/aws-mcp had been in the registry since 2026-05-15 yet still did not
# appear on PulseMCP, and mcpservers.org/Glama presence was unconfirmed. Treat
# registry publish as necessary-but-not-sufficient for third-party catalog
# visibility -- those typically require a one-time manual submission per catalog
# and/or sync on their own (sometimes slow) schedule. server.json was already
# bumped in step 3 so the version matches the tag.
if [ ! -f server.json ]; then
  info "No server.json -- not an MCP server, skipping registry publish"
else
  # mcp-publisher is PINNED, and the tarball is checked against the sha256 the
  # same release publishes in registry_<ver>_checksums.txt before it is
  # extracted. It used to come from releases/latest with no check at all, and
  # it is handed an org-scoped GitHub token below. Pinned at 1.8.23 on
  # 2026-12-09, the version the sibling @yawlabs servers release with (1.8.9's
  # interactive device-flow login hung during a tailscale-mcp release; 1.8.23's
  # completed). MCP_PUBLISHER points at a binary of your own and skips the
  # download (and the check). The OS detection handles Linux, macOS, and Git
  # Bash on Windows (MINGW/MSYS uname -s starts with "mingw" / "msys"); the
  # arch comes from mcp_publisher_arch, since x64 Git Bash on ARM64 Windows
  # says x86_64. Any other platform has no release asset: it stops here unless
  # MCP_PUBLISHER is set.
  #
  # The binary is cached at a path naming the version AND the os/arch, so
  # bumping the pin, or a fixed arch detection, downloads the right build
  # instead of silently reusing whatever an older run cached. Beside it,
  # <binary>.sha256 records the tarball hash it was verified against and the
  # binary's own hash; a cached binary is reused only when that sidecar exists
  # and the binary still hashes the same. A binary without one (hand-copied,
  # or cached by an older script) is replaced by a fresh, verified download.
  MCP_PUBLISHER_VERSION="1.8.23"
  OS_RAW=$(uname -s | tr '[:upper:]' '[:lower:]')
  case "$OS_RAW" in mingw*|msys*|cygwin*) OS=windows ;; *) OS="$OS_RAW" ;; esac
  ARCH=$(mcp_publisher_arch "$OS" "$(uname -m)" "${PROCESSOR_ARCHITEW6432:-}" "${PROCESSOR_ARCHITECTURE:-}" "${PROCESSOR_IDENTIFIER:-}")
  # node does the hashing: it is already required, where sha256sum (GNU) and
  # shasum (macOS) are each missing somewhere.
  mp_sha256() {
    node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$1"
  }
  if [ -n "${MCP_PUBLISHER:-}" ]; then
    MP="$MCP_PUBLISHER"
    [ -x "$MP" ] || fail "MCP_PUBLISHER=$MP is not an executable file"
  else
    case "${OS}_${ARCH}" in
      darwin_amd64 | darwin_arm64 | linux_amd64 | linux_arm64 | windows_amd64 | windows_arm64) ;;
      *) fail "mcp-publisher v${MCP_PUBLISHER_VERSION} has no release asset for ${OS}/${ARCH} -- set MCP_PUBLISHER to a binary you trust" ;;
    esac
    MP="$HOME/.local/bin/mcp-publisher-v${MCP_PUBLISHER_VERSION}-${OS}_${ARCH}"
    MP_SIDECAR="${MP}.sha256"
    if [ -x "$MP" ]; then
      if [ -f "$MP_SIDECAR" ] \
        && [ -n "$(sed -n 's/^tarball=//p' "$MP_SIDECAR")" ] \
        && [ "$(sed -n 's/^binary=//p' "$MP_SIDECAR")" = "$(mp_sha256 "$MP")" ]; then
        info "mcp-publisher v${MCP_PUBLISHER_VERSION} (${OS}/${ARCH}) cached at $MP, hash-verified"
      else
        warn "cached $MP has no matching ${MP_SIDECAR##*/} -- replacing it with a fresh, verified download"
        rm -f "$MP" "$MP_SIDECAR"
      fi
    fi
  fi
  if ! [ -x "$MP" ]; then
    info "mcp-publisher v${MCP_PUBLISHER_VERSION} (${OS}/${ARCH}) not cached at $MP -- downloading"
    mkdir -p "$(dirname "$MP")"
    MP_ASSET="mcp-publisher_${OS}_${ARCH}.tar.gz"
    MP_BASE="https://github.com/modelcontextprotocol/registry/releases/download/v${MCP_PUBLISHER_VERSION}"
    TMP=$(mktemp -d)
    CLEANUP_PATHS+=("$TMP")
    # -f so a 404 fails here, not later as a confusing tar error.
    curl -fsSL -o "$TMP/mp.tar.gz" "${MP_BASE}/${MP_ASSET}" \
      || fail "Failed to download mcp-publisher v${MCP_PUBLISHER_VERSION} (${OS}/${ARCH})"
    curl -fsSL -o "$TMP/sums.txt" "${MP_BASE}/registry_${MCP_PUBLISHER_VERSION}_checksums.txt" \
      || fail "Failed to download the mcp-publisher v${MCP_PUBLISHER_VERSION} checksums file"
    # Exact name match on the second column, so ${MP_ASSET}.sbom.json never
    # stands in for the tarball.
    MP_WANT=$(awk -v f="$MP_ASSET" '$2 == f || $2 == "*" f { print $1; exit }' "$TMP/sums.txt")
    [ -n "$MP_WANT" ] || fail "mcp-publisher v${MCP_PUBLISHER_VERSION} checksums file has no entry for ${MP_ASSET}"
    MP_GOT=$(mp_sha256 "$TMP/mp.tar.gz")
    if [ "$MP_GOT" != "$MP_WANT" ]; then
      rm -rf "$TMP"
      fail "mcp-publisher ${MP_ASSET} sha256 is ${MP_GOT}, but the v${MCP_PUBLISHER_VERSION} checksums file says ${MP_WANT} -- refusing to run it"
    fi
    info "mcp-publisher ${MP_ASSET} sha256 verified"
    tar xzf "$TMP/mp.tar.gz" -C "$TMP" || fail "Failed to extract mcp-publisher tarball"
    if [ -f "$TMP/mcp-publisher.exe" ]; then
      mv "$TMP/mcp-publisher.exe" "$MP"
    else
      mv "$TMP/mcp-publisher" "$MP"
    fi
    rm -rf "$TMP"
    chmod +x "$MP" 2>/dev/null || true
    # Written only after the tarball hash matched, and last, so a run that
    # dies mid-install leaves no sidecar and the next run re-downloads.
    printf 'tarball=%s\nbinary=%s\n' "$MP_WANT" "$(mp_sha256 "$MP")" > "$MP_SIDECAR"
  fi

  # OIDC auth (used by the old release.yml) only works inside Actions; locally
  # we use a GitHub PAT via `login github`, which reads it from MCP_GITHUB_TOKEN
  # (cmd/publisher/auth/github-at.go; present from v1.3.6 through the pinned v1.8.23) -- NOT `-token <PAT>`,
  # which put the token on the command line where any process listing sees it. At login the registry
  # reads the org roles this token can see, and grants io.github.YawLabs/* only
  # to a YawLabs org Owner (read:org lets it read them; so do repo, user,
  # write:org and admin:org). It enforces the grant only at publish: a token
  # that cannot read the roles still logs in, and the publish gets a 403.
  #
  # MCP_REGISTRY_TOKEN is checked again here, at the step boundary, by the
  # same resolve_registry_auth pre-flight ran: a classic PAT (ghp_) or a stop.
  # There is no `gh auth token` fallback: its gho_ token is refused (401).
  resolve_registry_auth
  export MCP_GITHUB_TOKEN="$MCP_REGISTRY_LOGIN_TOKEN"
  mcp_bounded "$MP" login github >/dev/null \
    || mcp_login_fail "mcp-publisher login failed -- its output is above. A 401 there is the registry refusing the token exchange: MCP_REGISTRY_TOKEN is invalid, expired or revoked, though the registry answers 401 when GitHub's own API fails too. A 429, a 5xx or a connection error is the registry or the network. npm + GitHub release succeeded: retry the step (re-run the script) once the cause is fixed."
  # Up to four attempts, 30 s, 60 s, then 90 s apart, and ONLY for the
  # shape waiting cures. The npm gate above reads npm from THIS machine's
  # CDN edge, so it can go green while the MCP Registry's own read still
  # lags (ctxlint v0.27.0 needed the 3rd of 3 retries, ~150 s after the
  # publish). The live registry (v1.8.1; wording from registry PR #1411)
  # answers that lag with "exists, but version '<v>' was not found
  # (status: 404)", and a bad moment on npm's side with "... Likely
  # transient, retry later" (429, 5xx, an inconclusive 404) or "failed to
  # fetch package metadata from NPM" (no status at all). Every other
  # failure -- bad server.json, namespace not owned, auth -- fails the same
  # after any wait, so it stops on the first attempt,
  # the retried cases here and below aside. A duplicate version means an
  # earlier run, or an earlier attempt of this run, already registered it:
  # the state this step wants.
  # The registry's OWN transient answers are retried on the same clock too:
  # HTTP 429, 502, 503 or 504 on the publish call. Cutting @yawlabs/mcp 1.0.17
  # (2026-09-29) met a 504 from the registry's nginx gateway while its search
  # requests were timing out -- the registry was slow, not saying no. A retry
  # is safe even when the timed-out attempt landed: it then meets the
  # duplicate-version branch below.
  # An attempt that gets no answer at all is retried on the same clock:
  # mcp_bounded (above) stops one the registry never answers, and the client
  # reports a connection that drops before or while answering as "error
  # sending request" or "error reading response". The request may have landed
  # then, so a duplicate on the retry means it did. A connection the client
  # reports as never opened -- a dial, DNS, proxy or certificate error, a TLS
  # handshake that timed out, a proxy that refused the tunnel -- is retried as
  # well, but cannot have landed, and neither can an attempt the registry
  # refused with a 429. A handshake the far end cut off reads like any other
  # drop (EOF, a reset), and is treated as one.
  MCP_PUBLISH_LOG=$(mktemp)
  MCP_DONE=false
  MCP_ATTEMPT=1
  MCP_MAX_ATTEMPTS=4
  MCP_GATEWAY_RETRIED=false
  # Already set up by the first login above; repeated here as a no-op so the
  # checks after the pipeline never depend on that login having run: the
  # attempt below runs in a pipeline's subshell, which cannot set it for them.
  [ -n "${MCP_TIMEOUT_READY:-}" ] || mcp_timeout_setup
  while true; do
    # `|| MCP_PUBLISH_RC=$?` rather than `if`: the exit code is what tells an
    # attempt the limit stopped (124, or 137 where the KILL was needed) from
    # the rest, and under pipefail it is the publisher's, not tee's.
    MCP_PUBLISH_RC=0
    mcp_bounded "$MP" publish 2>&1 | tee "$MCP_PUBLISH_LOG" || MCP_PUBLISH_RC=$?
    if [ "$MCP_PUBLISH_RC" -eq 0 ]; then
      MCP_DONE=true
      break
    fi
    if grep -qiE 'duplicate version|already exists' "$MCP_PUBLISH_LOG"; then
      if [ "$MCP_GATEWAY_RETRIED" = "true" ]; then
        info "MCP Registry refused the retry of ${VERSION} as a duplicate: an attempt of this run that got no clear answer landed"
      else
        info "MCP Registry already has ${VERSION} -- nothing to publish"
      fi
      MCP_DONE=true
      break
    fi
    # The registry's own 429/502/503/504 on the publish call, if that is what
    # this attempt got: empty otherwise. `|| true` because no match is the
    # normal case, and the failing grep would then make the assignment fail,
    # which `set -e` turns into the end of the script.
    MCP_GATEWAY_STATUS=$(grep -oE 'server returned status (429|502|503|504)([^0-9]|$)' "$MCP_PUBLISH_LOG" | head -n 1 | grep -oE '[0-9]{3}' || true)
    # No answer at all, if that is what this attempt got: empty otherwise. A
    # proxy that refuses the tunnel leaves only the rest of its status line
    # right after the quoted URL: a reason phrase that starts with a capital
    # (Go's own errors there start lower case, or are EOF), nothing at all, or
    # "unknown status code" when the line stops at the code. Matching it right
    # after the URL keeps bytes a server echoes back inside Go's own quoted
    # error text from passing for one. A refusal of any other shape reads as a
    # drop, which changes only how a later duplicate is reported.
    MCP_NO_ANSWER=""
    MCP_MAY_HAVE_LANDED=false
    if [ -n "${MCP_TIMEOUT_BIN:-}" ] && { [ "$MCP_PUBLISH_RC" -eq 124 ] || [ "$MCP_PUBLISH_RC" -eq 137 ]; }; then
      MCP_NO_ANSWER="did not answer within ${MCP_PUBLISH_TIMEOUT_S}s"
      MCP_MAY_HAVE_LANDED=true
    elif grep -q 'error sending request' "$MCP_PUBLISH_LOG" \
      && grep -qE 'dial tcp|proxyconnect|tls:|x509:|TLS handshake timeout|error sending request: [A-Z][a-z]+ "[^"]*": ( *|unknown status code|[A-Z]([a-z]|[A-Z]+[ a-z(-]).*)$' "$MCP_PUBLISH_LOG"; then
      MCP_NO_ANSWER="could not be reached"
    elif grep -qE 'error sending request|error reading response' "$MCP_PUBLISH_LOG"; then
      MCP_NO_ANSWER="dropped the connection without an answer"
      MCP_MAY_HAVE_LANDED=true
    fi
    # The not-found shape counts only when the validator's own "version '<v>'"
    # names this version. A bare version match is not enough: the registry's
    # publisher after v1.8.1 prints "Publishing <name>@<v> to" before any
    # error, and the pinned v1.8.23 is such a release, so a missing-package 404
    # would then buy all the waits.
    if ! { { grep -qE 'not found \(status: *[0-9]+\)' "$MCP_PUBLISH_LOG" && grep -qF "version '${VERSION}'" "$MCP_PUBLISH_LOG"; } \
        || grep -qE 'Likely transient, retry later|failed to fetch package metadata from NPM' "$MCP_PUBLISH_LOG" \
        || [ -n "$MCP_GATEWAY_STATUS" ] \
        || [ -n "$MCP_NO_ANSWER" ]; }; then
      break
    fi
    if [ "$MCP_ATTEMPT" -ge "$MCP_MAX_ATTEMPTS" ]; then break; fi
    MCP_WAIT=$((MCP_ATTEMPT * 30))
    if [ -n "$MCP_GATEWAY_STATUS" ]; then
      # A 502-504 can come after the attempt landed; a 429 refused it.
      if [ "$MCP_GATEWAY_STATUS" != 429 ]; then MCP_GATEWAY_RETRIED=true; fi
      warn "MCP Registry answered HTTP ${MCP_GATEWAY_STATUS} itself -- busy or timing out, not a verdict -- waiting ${MCP_WAIT}s, then attempt $((MCP_ATTEMPT + 1)) of ${MCP_MAX_ATTEMPTS}"
    elif [ -n "$MCP_NO_ANSWER" ]; then
      if [ "$MCP_MAY_HAVE_LANDED" = true ]; then MCP_GATEWAY_RETRIED=true; fi
      warn "MCP Registry ${MCP_NO_ANSWER} -- waiting ${MCP_WAIT}s, then attempt $((MCP_ATTEMPT + 1)) of ${MCP_MAX_ATTEMPTS}"
    else
      warn "MCP Registry cannot see @yawlabs/aws-mcp@${VERSION} on npm yet -- waiting ${MCP_WAIT}s, then attempt $((MCP_ATTEMPT + 1)) of ${MCP_MAX_ATTEMPTS}"
    fi
    sleep "$MCP_WAIT"
    # A fresh registry token before every retry: tokens last 5 minutes, and an
    # attempt that meets a timing-out gateway spends the gateway's own timeout
    # before its 504 arrives, so the waits plus four slow attempts can outlast
    # the token the login above issued -- and an expired token is a 401 that
    # fails the step. Same checked token as the first login.
    export MCP_GITHUB_TOKEN="$MCP_REGISTRY_LOGIN_TOKEN"
    mcp_bounded "$MP" login github >/dev/null \
      || warn "mcp-publisher login refresh failed -- the next attempt may be refused as unauthorized"
    MCP_ATTEMPT=$((MCP_ATTEMPT + 1))
  done
  # The registry decides the namespace grant at login, from the org roles the
  # token can read, but enforces it only at publish: a token that cannot read
  # YawLabs org roles, or whose owner is not a YawLabs org Owner, logs in fine
  # and is refused here with a 403.
  MCP_REFUSED_NAMESPACE=false
  if grep -q 'server returned status 403' "$MCP_PUBLISH_LOG"; then MCP_REFUSED_NAMESPACE=true; fi
  rm -f "$MCP_PUBLISH_LOG"
  if [ "$MCP_DONE" = "true" ]; then
    info "Published to MCP Registry"
  else
    if [ "$MCP_REFUSED_NAMESPACE" = true ]; then
      warn "A 403 on publish is the registry refusing the io.github.YawLabs namespace. It grants that namespace only to a YawLabs org Owner whose token can read org roles: a classic PAT with the repo, user, read:org, write:org or admin:org scope, or a fine-grained PAT with read access to the organization's Members. The membership does not have to be public, whatever the registry's own message says."
    fi
    fail "mcp-publisher publish failed -- npm + GitHub release succeeded, but the MCP Registry did not. Retry the step (re-run the script) once the cause is identified."
  fi
fi

step 8 "Smoke test published package"
# Confirm a fresh install via npx can execute the binary and respond to
# --version. Catches packaging regressions (missing bin shebang, bad "files"
# entry, broken esbuild output) before they hit real users. Run from a temp
# dir -- if run from the checkout root, npx sees our own package.json `bin`
# entry and tries to resolve the local (unbuilt) path instead of installing
# the published tarball.
SMOKE_DIR=$(mktemp -d)
CLEANUP_PATHS+=("$SMOKE_DIR")
(
  cd "$SMOKE_DIR"
  # Registry propagation can lag well past a minute after publish succeeds,
  # and `npm view` and `npx` may hit different CDN paths -- v0.8.0
  # false-failed because we gated on `npm view` (which cleared) but `npx -y`
  # was still ETARGET'ing on a stale mirror. Retry the actual smoke (the npx
  # invocation itself) with a budget generous enough to outlast realistic
  # propagation: 60 attempts 10s apart, so 10min of sleeps plus each npx run.
  # Typical case completes in <30s. ONLY the not-there-yet shape is retried
  # (ETARGET / E404 / "No matching version"): a crash of the binary itself or
  # any other npm error fails on the first attempt, with npx's stderr shown.
  ATTEMPTS=60
  SLEEP_SECONDS=10
  OUTPUT=""
  SMOKE_ERR="$SMOKE_DIR/npx-stderr.log"
  STARTED_AT=$(date +%s)
  for i in $(seq 1 $ATTEMPTS); do
    if OUTPUT=$(npx -y "@yawlabs/aws-mcp@${VERSION}" --version 2>"$SMOKE_ERR"); then
      echo "  npx output: $OUTPUT (after $(( $(date +%s) - STARTED_AT ))s)"
      break
    fi
    OUTPUT=""
    if ! grep -qiE 'ETARGET|E404|notarget|No matching version|404 Not Found' "$SMOKE_ERR"; then
      echo "  npx failed with an error waiting will not cure. Its stderr:" >&2
      sed 's/^/    /' "$SMOKE_ERR" >&2
      exit 1
    fi
    if [ "$i" -lt "$ATTEMPTS" ]; then
      echo "  Waiting for @yawlabs/aws-mcp@${VERSION} to be installable via npx (attempt $i/$ATTEMPTS, ${SLEEP_SECONDS}s)..."
      sleep $SLEEP_SECONDS
    fi
  done
  if [ "$OUTPUT" != "$VERSION" ]; then
    echo "  Expected $VERSION, got '$OUTPUT' after $i attempt(s) ($(( $(date +%s) - STARTED_AT ))s). Last npx stderr:" >&2
    sed 's/^/    /' "$SMOKE_ERR" >&2
    exit 1
  fi
) || fail "Smoke test failed -- @yawlabs/aws-mcp@${VERSION} did not respond to --version with the expected value"
rm -rf "$SMOKE_DIR"
SMOKE_PASSED=true
info "Smoke test passed"

step 9 "Verify"
# Poll up to 120 times 5s apart (about 600s of sleeps, plus each read) rather
# than read once after 3s: the @yawlabs/fetch-mcp 0.8.2 release (2026-09-29)
# spent 295 s of its 300 s gate waiting for npm to serve its new version, and
# the npm gate before the MCP Registry step only warns when it runs out.
#
# Step 8 just installed this exact version from npm, so after a passing smoke
# test one read is enough: polling for something already proven only spends
# up to ten minutes.
NPM_VERSION=""
if [ "${SMOKE_PASSED:-}" = "true" ]; then NPM_POLLS=1; else NPM_POLLS=120; fi
for i in $(seq 1 "$NPM_POLLS"); do
  if npm_version_live; then NPM_VERSION="$VERSION"; break; fi
  if [ "$i" -lt "$NPM_POLLS" ]; then sleep 5; fi
done
if [ "$NPM_VERSION" = "$VERSION" ]; then
  info "npm: @yawlabs/aws-mcp@${NPM_VERSION}"
elif [ "${SMOKE_PASSED:-}" = "true" ]; then
  info "npm: @yawlabs/aws-mcp@${VERSION} (installed by the step 8 smoke test; the per-version read lags)"
else
  warn "npm shows ${NPM_VERSION:-nothing} (expected $VERSION — may still be propagating)"
fi

PKG_VERSION=$(node -p "require('./package.json').version")
if [ "$PKG_VERSION" = "$VERSION" ]; then
  info "package.json: ${PKG_VERSION}"
else
  warn "package.json shows ${PKG_VERSION} (expected $VERSION)"
fi

if git tag -l "v${VERSION}" | grep -q "v${VERSION}"; then
  info "git tag: v${VERSION}"
else
  warn "git tag v${VERSION} not found"
fi

echo ""
if [ "$RELEASE_WARNINGS" -gt 0 ]; then
  echo -e "${YELLOW}  v${VERSION} released with ${RELEASE_WARNINGS} warning(s) -- review the ! lines above${NC}"
else
  echo -e "${GREEN}  v${VERSION} released successfully!${NC}"
fi
echo ""
echo -e "  npm: https://www.npmjs.com/package/@yawlabs/aws-mcp"
echo -e "  git: https://github.com/YawLabs/aws-mcp/releases/tag/v${VERSION}"
echo ""
