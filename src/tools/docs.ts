import { randomUUID } from "node:crypto";
import { parse as parseHtml } from "node-html-parser";
import TurndownService from "turndown";
import { z } from "zod";
import type { Tool, ToolResult } from "./tool.js";

/**
 * Live AWS documentation: search + read. Unlike every other tool in this
 * server, these do raw HTTP instead of shelling to the aws CLI -- AWS docs
 * aren't an API the CLI covers. The point is to make this server
 * self-sufficient for the docs use case so a user doesn't have to install a
 * second MCP server just to look things up.
 *
 * search hits the same backend that powers the docs.aws.amazon.com search box
 * (`proxy.search.docs.aws.com/search`). That endpoint is undocumented and
 * could change without notice -- if search starts returning empty, check
 * whether the request/response shape moved. read fetches a docs page, pulls
 * the main content region out of the surrounding chrome, and converts it to
 * markdown.
 */

// Powers the docs.aws.amazon.com search box. Undocumented/internal -- treat
// as a moving target. A session id is generated per `buildDocsTools` call
// (one per process in production, distinct per test instance) rather than
// at module load, so tests get isolation without paying the cost of a
// shared module-global handle.
const SEARCH_API_URL = "https://proxy.search.docs.aws.com/search";
const USER_AGENT = "@yawlabs/aws-mcp (https://github.com/YawLabs/aws-mcp)";

// read_documentation only accepts AWS doc pages, and only .html ones --
// AWS docs are served as .html; anything else is an asset or an off-site
// link we shouldn't be fetching. The `.html` has to end the PATH: the path class
// excludes `?` and `#`, so a query or fragment that merely ends in `.html`
// (`asset.pdf?x=.html`, `guide/#a.html`) cannot carry a non-page past it.
const DOCS_URL_RE = /^https:\/\/docs\.aws\.amazon\.com\/[^\s?#]*\.html(?:[?#][^\s]*)?$/i;

// The same host and origin DOCS_URL_RE spells, for the checks that parse a URL
// instead of matching it (classifyFinalDocsUrl, resolveDocsLink).
const DOCS_HOSTNAME = "docs.aws.amazon.com";
const DOCS_ORIGIN = `https://${DOCS_HOSTNAME}`;

const DEFAULT_MAX_LENGTH = 5_000;
const MAX_MAX_LENGTH = 1_000_000;
const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;
// One budget for the WHOLE exchange: connect, response headers, and the body
// read after them (readBodyWithCap, for page HTML and search JSON alike). Exported
// so the timeout tests tick the real value instead of mirroring it.
export const FETCH_TIMEOUT_MS = 30_000;

const SEARCH_HOSTNAME = new URL(SEARCH_API_URL).hostname;

// Hard ceiling on the HTML we will pull down for one page. FETCH_TIMEOUT_MS
// bounds LATENCY, not SIZE -- a steady multi-hundred-MB body streams in well
// under 30s, buffers entirely in memory, and then blocks the event loop of
// this single-threaded stdio server inside turndown's synchronous conversion.
// 5 MB mirrors aws-cli.ts's per-stream stdout cap so both ingress paths into
// this process carry the same ceiling; real AWS doc pages are 10-800 KB.
const MAX_DOC_HTML_BYTES = 5 * 1024 * 1024;
// The same ceiling for aws_docs_search's JSON body. A full MAX_SEARCH_LIMIT
// page of results is tens of KB, so this only ever stops a misbehaving backend.
const MAX_SEARCH_BODY_BYTES = MAX_DOC_HTML_BYTES;

// Gates the unrenderable-page check in detectUnrenderablePage and nothing else.
// It is not a floor on what a read may return: a genuinely short page is served
// as-is. Only a conversion this thin makes it worth looking at the raw HTML for
// the markers of a page that has no server-rendered content at all. The two
// real shapes measured on 2026-09-19 are far under it -- a guide landing stub
// converts to 0 characters, the JS SDK v3 shell to `[Skip to main content]`
// (20 characters of text) -- while the pages the redirect fix unblocks are far
// over: 5,310 for the CLI's s3api command index, 2,848 for the Powertools page.
const THIN_PAGE_CHARS = 200;

// aws_docs_read is paginated: an agent reading a long page calls it N times
// with different startIndex windows. Without a cache that's N full fetches +
// N full HTML->markdown conversions of the same document. Cache the
// *converted markdown* (conversion is the expensive half) keyed by URL with
// its fragment stripped (fetch never sends the fragment, so `x.html#a` and
// `x.html#b` are one document), bounded by size + TTL. TTL is short because
// docs do change -- but not within the seconds-to-minutes window a single
// paginated read spans.
//
// Cap sized for typical multi-doc agent workflows (read N service overviews
// in one session) without unbounded memory growth. Each entry is bounded
// by MAX_MAX_LENGTH (1M) UTF-16 code units of converted markdown. V8 stores
// an all-Latin-1 string at one byte per unit and anything else at two, so an
// entry is 1-2 MB and the worst-case footprint ~64-128 MB; typical doc pages
// are 10-100 KB after chrome stripping.
//
// Two things make that bound real rather than aspirational: the body read is
// capped at MAX_DOC_HTML_BYTES, and the handler only caches a conversion whose
// markdown fits MAX_MAX_LENGTH (an over-size page is still served in full via
// pagination -- it just re-fetches per window instead of blowing the bound).
export const DOC_CACHE_MAX_ENTRIES = 64;
export const DOC_CACHE_TTL_MS = 5 * 60_000;

interface DocsSearchResult {
  title: string;
  url: string;
  summary?: string;
  excerpt?: string;
}

/**
 * Once-per-process flag so the schema-drift warn doesn't spam stderr on
 * every search after the first hit. Exported reset for tests.
 *
 * Intentionally MODULE-LEVEL, not per-`buildDocsTools` instance like the
 * sibling session UUID at lines below. The session UUID is per-instance
 * because it identifies a logical client to the upstream backend; the warn
 * flag tracks something different -- the upstream proxy.search.docs.aws.com
 * response SHAPE -- which is a process-wide singleton (one upstream, one
 * schema). Per-instance would warn N times per process when the same break
 * surfaces in N instances, defeating the once-per-process intent.
 */
let schemaWarned = false;
/** Test-only: reset the once-per-process schema-drift warn flag. */
export function _resetParseSearchSchemaWarn(): void {
  schemaWarned = false;
}

/**
 * Pull the fields callers want off the search backend's `suggestions[]`.
 * Each suggestion nests the useful bits under `textExcerptSuggestion`;
 * entries without a `link` are dropped (can't act on a result with no URL).
 *
 * If the response is a non-empty object that lacks a `suggestions` array,
 * warn once -- the undocumented backend at proxy.search.docs.aws.com may
 * have changed its shape, and the silent-empty-results that would otherwise
 * result is the kind of thing operators only notice after debugging an
 * agent's "I couldn't find any docs" complaint. A legitimately empty
 * `suggestions: []` is not warned (real no-match case).
 */
export function parseSearchResults(json: unknown, limit: number): DocsSearchResult[] {
  if (!json || typeof json !== "object") return [];
  const suggestions = (json as { suggestions?: unknown }).suggestions;
  if (!Array.isArray(suggestions)) {
    if (!schemaWarned && Object.keys(json as object).length > 0) {
      schemaWarned = true;
      console.warn(
        "[aws-mcp] aws_docs_search: response from proxy.search.docs.aws.com is missing the expected 'suggestions' array. The undocumented backend shape may have changed; aws_docs_search will return empty results until parseSearchResults is updated.",
      );
    }
    return [];
  }
  const out: DocsSearchResult[] = [];
  // Whether ANY entry carried the `textExcerptSuggestion.link` this parser
  // keys on. A non-empty `suggestions` where none does is the same drift as a
  // missing array -- a renamed inner field -- and would otherwise come back as
  // an empty result with nothing on stderr. Entries that carry a link the
  // allowlist then drops are not drift: that is the backend's content, not its
  // shape.
  let sawLink = false;
  for (const s of suggestions) {
    if (out.length >= limit) break;
    if (!s || typeof s !== "object") continue;
    const tes = (s as { textExcerptSuggestion?: unknown }).textExcerptSuggestion;
    if (!tes || typeof tes !== "object") continue;
    const t = tes as Record<string, unknown>;
    const url = typeof t.link === "string" ? t.link : undefined;
    if (!url) continue;
    sawLink = true;
    // Apply the read-side allowlist here too so search and read agree on
    // what counts as a valid AWS docs URL. The undocumented backend at
    // proxy.search.docs.aws.com is a moving target, and an off-domain or
    // non-https link surfaced to the agent would only be blocked when the
    // agent tried to read it -- cheaper to drop the result up front.
    if (!isValidDocsUrl(url)) continue;
    const title = typeof t.title === "string" ? t.title : url;
    const result: DocsSearchResult = { title, url };
    if (typeof t.summary === "string" && t.summary.length > 0) result.summary = t.summary;
    if (typeof t.suggestionBody === "string" && t.suggestionBody.length > 0) result.excerpt = t.suggestionBody;
    out.push(result);
  }
  if (!sawLink && suggestions.length > 0 && !schemaWarned) {
    schemaWarned = true;
    console.warn(
      `[aws-mcp] aws_docs_search: response from ${SEARCH_HOSTNAME} carried ${suggestions.length} suggestions but none had the expected 'textExcerptSuggestion.link'. The undocumented backend shape may have changed; aws_docs_search will return empty results until parseSearchResults is updated.`,
    );
  }
  return out;
}

/** Match the read-side URL allowlist. Exposed for tests. */
export function isValidDocsUrl(url: string): boolean {
  return DOCS_URL_RE.test(url);
}

/**
 * Judge where a docs fetch actually LANDED. Three outcomes, because a docs-host
 * redirect can mean two very different things.
 *
 * fetch follows redirects, so the check on the requested URL only vouches for
 * the first hop and the landing URL has to be judged too. 2.0.0 judged it with
 * DOCS_URL_RE, which demands a `.html` suffix -- and docs.aws.amazon.com answers
 * every `<path>/index.html` with a 301 to `<path>/`. So the canonical form of a
 * URL the site itself hands out came back "not an 'https://docs.aws.amazon.com/
 * ...html' page", worded like a blocked off-site redirect. Re-verified live on
 * 2026-09-19: the Powertools pages, the AWS CLI's own per-service command
 * indexes (`cli/latest/reference/s3api/index.html`) and every guide landing
 * page do exactly this, and one in six search results is such a URL.
 *
 * The 2.0.0 hardening is kept whole: the landing URL must still be https, on
 * docs.aws.amazon.com, on the default port, with no credentials in it. Every
 * final URL that check accepted is still accepted.
 *
 *   - `off_allowlist` -- anywhere outside that host, or a same-host landing that
 *     is neither a page nor a directory (an asset, say).
 *   - `page` -- a `.html` / `.md` landing; the directory form of the page that
 *     was requested (`x/index.html` -> `x/`, compared case-insensitively); or
 *     any docs directory when a directory is what was requested.
 *   - `soft_404` -- a PAGE request that landed on some OTHER directory. The site
 *     does not 404 a missing page inside a guide that exists: it 302s to the
 *     guide's landing page, and a missing CLI command to that service's command
 *     index. Accepting every same-host redirect, which is what an origin-only
 *     check does, would answer a guessed page name with another page's content
 *     echoed under the requested URL.
 *
 * Two arms are forward-looking rather than reachable today: aws_docs_read only
 * accepts a `.html` request (isValidDocsUrl), so the "a directory was requested"
 * arm never fires through the handler, and a `.md` landing that the site serves
 * as markdown is refused later by the text/html gate. They are kept so the
 * classifier stays correct for directory or `.md` input, which no shipped
 * version accepts.
 */
export function classifyFinalDocsUrl(
  requestedFetchUrl: string,
  finalUrl: string,
): "page" | "soft_404" | "off_allowlist" {
  let final: URL;
  try {
    final = new URL(finalUrl);
  } catch {
    return "off_allowlist";
  }
  // `hostname` is already lowercased by the URL parser; `port` is "" when the
  // URL carries the scheme's default, so an explicit :443 is a page and :8443
  // is not.
  if (
    final.protocol !== "https:" ||
    final.hostname !== DOCS_HOSTNAME ||
    final.port !== "" ||
    final.username !== "" ||
    final.password !== ""
  ) {
    return "off_allowlist";
  }
  if (/\.(?:html|md)$/i.test(final.pathname)) return "page";
  if (!final.pathname.endsWith("/")) return "off_allowlist";
  // A directory landing: canonicalization or soft-404, decided by what was
  // asked for. An unparseable request URL cannot be compared, so it fails
  // closed rather than silently accepting the landing.
  let requested: URL;
  try {
    requested = new URL(requestedFetchUrl);
  } catch {
    return "off_allowlist";
  }
  if (requested.pathname.endsWith("/")) return "page";
  if (requested.pathname.toLowerCase() === `${final.pathname.toLowerCase()}index.html`) return "page";
  return "soft_404";
}

/**
 * Absolutize a link target found inside a docs page against the URL it came
 * from, and point a docs-host `.md` target at its `.html` twin -- that twin is
 * the form aws_docs_read accepts, so the URL this returns is one a caller can
 * actually pass back in. Applied to every `<a href>` in the content that
 * htmlToMarkdown converts (given the page's final URL) and to a meta-refresh
 * target in detectUnrenderablePage.
 *
 * Left alone: an empty target, a fragment-only link, and any non-http(s) scheme
 * (`mailto:`, `javascript:`). A target that will not parse is returned unchanged
 * rather than guessed at.
 */
export function resolveDocsLink(target: string, baseUrl: string): string {
  if (target === "" || target.startsWith("#")) return target;
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) && !/^https?:/i.test(target)) return target;
  try {
    const url = new URL(target, baseUrl);
    if (url.origin === DOCS_ORIGIN && /\.md$/i.test(url.pathname)) {
      url.pathname = `${url.pathname.slice(0, -".md".length)}.html`;
    }
    return url.href;
  } catch {
    return target;
  }
}

/* ---------------------------------------------------------------------------
 * Lexical relevance signal for aws_docs_search.
 *
 * The backend at proxy.search.docs.aws.com ALWAYS returns a full page of fuzzy
 * matches and has no way to answer "nothing here matches". Searching the
 * nonsense string "zzzzqqq-nonexistent-service-xyzzy" against the published
 * server returned ten confidently ranked hits topped by a Ruby SDK
 * `Route53::Errors::NoSuchHealthCheck` reference page. The response carries no
 * score, no confidence, and no relevance field of any kind, so there is nothing
 * in it a caller could threshold on -- a model sees `count: 10` and cannot tell
 * ten good hits from ten irrelevant ones, which is how an unrelated page ends
 * up cited as authoritative. An empty result set would have been more useful.
 *
 * So the signal is computed LOCALLY and named for exactly what it is: lexical
 * term overlap. How many of the query's own words literally appear in a
 * result's title/summary/excerpt. It is NOT a backend score (there is none),
 * NOT semantic ranking, and NOT a claim about which result is best. It answers
 * one narrow question honestly: did the words you searched for show up at all?
 *
 * Results stay in the backend's own order -- this annotates the ranking, it
 * does not replace it.
 * ------------------------------------------------------------------------- */

/**
 * Below this fraction of query terms found in the best result, the whole
 * response is flagged `lowRelevance`. Deliberately conservative: half the
 * terms is an easy bar for a genuinely on-topic page to clear, so tripping it
 * is evidence the backend had nothing rather than evidence of a strict
 * threshold.
 */
export const LOW_RELEVANCE_OVERLAP = 0.5;

/**
 * Terms too common to carry signal, dropped from the QUERY only.
 *
 * The direction of the error is what matters: these words are near-certain to
 * appear somewhere in any AWS doc excerpt, so leaving them in inflates overlap
 * on every result -- it makes bad matches look good, which is the exact
 * failure this signal exists to prevent. The list is deliberately tiny and
 * holds English function words only, no AWS vocabulary: "service", "api" and
 * "aws" are precisely the terms a caller may mean literally.
 */
const RELEVANCE_STOPWORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "can",
  "do",
  "does",
  "for",
  "from",
  "how",
  "i",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "to",
  "use",
  "using",
  "what",
  "when",
  "where",
  "which",
  "with",
  "you",
  "your",
]);

/**
 * Split text into runs of alphanumerics, preserving case for the CamelCase
 * pass below.
 *
 * A naive whitespace split is wrong for this domain: `Route53::Errors::
 * NoSuchHealthCheck`, `s3:GetObject`, `aws-sdk-js` and `dynamodb.describe_table`
 * are each ONE whitespace token, so real matches would be scored as misses.
 * Splitting on every non-alphanumeric run covers hyphens, colons, `::`, dots,
 * slashes and underscores in a single rule.
 */
function alnumRuns(text: string): string[] {
  return text.split(/[^A-Za-z0-9]+/).filter((r) => r.length > 0);
}

/**
 * Split one run on CamelCase / PascalCase boundaries and lowercase the pieces.
 * Two rules, because AWS identifiers use both forms:
 *   `NoSuchHealthCheck` -> no such health check   (lower|digit then upper)
 *   `HTTPSListener`     -> https listener         (acronym then word)
 */
function camelPieces(run: string): string[] {
  return run
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(" ")
    .filter((p) => p.length > 0);
}

/**
 * Every term a reader could reasonably consider "present" in a piece of doc
 * text, in each spelling AWS uses.
 *
 * Four expansions, each killing a false NEGATIVE that would otherwise make a
 * real match look irrelevant:
 *   1. the run as printed     -- a typed `getobject` matches `GetObject`
 *   2. its CamelCase pieces   -- typed `get object` matches `GetObject`
 *   3. glue [letters][digits] -- docs print "Route 53", users type "route53"
 *   4. split `letters+digits` -- docs print "Route53", users type "route 53"
 *
 * The expansion lives on the HAYSTACK side only, never on the query's.
 * Expanding the query would grow the denominator with words the user never
 * typed, which silently changes what the published fraction means.
 */
export function docTerms(text: string): Set<string> {
  const runs = alnumRuns(text);
  const terms = new Set<string>();
  for (let i = 0; i < runs.length; i++) {
    const lower = runs[i].toLowerCase();
    terms.add(lower);
    for (const piece of camelPieces(runs[i])) terms.add(piece);
    const split = /^([a-z]+)(\d+)$/.exec(lower);
    if (split) {
      terms.add(split[1]);
      terms.add(split[2]);
    }
    const next = runs[i + 1]?.toLowerCase();
    if (next && /^[a-z]+$/.test(lower) && /^\d+$/.test(next)) terms.add(lower + next);
  }
  return terms;
}

/**
 * The query's terms -- the denominator of the published fraction, and so
 * deliberately the words the USER typed rather than an expanded set.
 *
 * Runs, not CamelCase pieces: `NoSuchHealthCheck` is one word from the
 * caller's point of view, and counting it as four would quietly reweight a
 * query toward whichever term happened to be written as an identifier.
 * Matching still understands the pieces -- see `queryTermMatches`.
 */
interface QueryTerm {
  /** Lowercased run, as published in `queryTerms`. */
  term: string;
  /**
   * The run's CamelCase pieces, derived from the ORIGINAL casing. Carried
   * alongside because `term` is already lowercased and a typed `GetObject`
   * would be unsplittable by then.
   */
  pieces: string[];
}

function queryTermList(query: string): QueryTerm[] {
  const runs = alnumRuns(query);
  const kept = runs.filter((r) => !RELEVANCE_STOPWORDS.has(r.toLowerCase()));
  // A query that is nothing but stopwords ("how do i") still needs a
  // denominator; fall back to every run rather than dividing by zero.
  const chosen = kept.length > 0 ? kept : runs;
  const seen = new Set<string>();
  const out: QueryTerm[] = [];
  for (const run of chosen) {
    const term = run.toLowerCase();
    if (seen.has(term)) continue;
    seen.add(term);
    out.push({ term, pieces: camelPieces(run) });
  }
  return out;
}

export function queryTerms(query: string): string[] {
  return queryTermList(query).map((t) => t.term);
}

/**
 * Is `term` present in a result's expanded term set?
 *
 * Beyond a literal hit, two allowances -- both for false negatives common
 * enough to distort the number:
 *   - English plural: "url" vs "URLs", "bucket" vs "buckets". Only a trailing
 *     -s, and only on terms long enough that stripping it is not destructive
 *     (so "aws" keeps its s). This is the ONLY normalization applied; no
 *     stemming, because stemming makes the number look better without making
 *     it truer, and a conservative under-count reads as "verify this yourself"
 *     where an over-count reads as "cite this".
 *   - A typed identifier counts as present when ALL of its CamelCase pieces
 *     are: a query for `NoSuchHealthCheck` matches a page spelling it "no such
 *     health check". All, not any -- matching on "check" alone would hand
 *     almost any AWS page a free point.
 */
function queryTermMatches(qt: QueryTerm, terms: ReadonlySet<string>): boolean {
  const has = (t: string): boolean =>
    terms.has(t) || terms.has(`${t}s`) || (t.length > 3 && t.endsWith("s") && terms.has(t.slice(0, -1)));
  if (has(qt.term)) return true;
  return qt.pieces.length > 1 && qt.pieces.every(has);
}

/** Per-result lexical overlap. `null` when the query had no scorable terms. */
export interface LexicalMatch {
  /** Fraction (0-1) of `queryTerms` found in this result's title/summary/excerpt. */
  overlap: number;
  matchedTerms: string[];
  unmatchedTerms: string[];
}

/** A search result plus its locally computed lexical signal. */
export interface ScoredSearchResult extends DocsSearchResult {
  lexicalMatch: LexicalMatch | null;
}

export interface SearchRelevance {
  /** The terms the fraction is computed against -- published so the number is auditable. */
  queryTerms: string[];
  /**
   * Query terms absent from EVERY result -- the backend having nothing. Always
   * present, so the response shape does not change with the query: empty when
   * every term matched somewhere, and when the query had no scorable terms.
   */
  termsMatchedNowhere: string[];
  /** Highest per-result overlap; null when the query had no scorable terms. */
  bestLexicalOverlap: number | null;
  lowRelevance: boolean;
  relevanceNote?: string;
  results: ScoredSearchResult[];
}

/**
 * Annotate a page of results with lexical overlap and decide whether the page
 * as a whole should be flagged as a non-answer.
 *
 * Only title, summary and excerpt are scored. The URL is deliberately left
 * out: every AWS docs URL contains docs/aws/amazon/com/latest, which would
 * hand a free match to any query mentioning those, and the slug itself
 * ("bucketnamingrules") is an unsegmentable run that scores nothing useful.
 */
export function scoreSearchResults(query: string, results: readonly DocsSearchResult[]): SearchRelevance {
  const queryTermObjs = queryTermList(query);
  const terms = queryTermObjs.map((t) => t.term);

  if (terms.length === 0) {
    // A query of pure punctuation. Reporting 0% here would assert "the backend
    // had nothing" when the truth is "this heuristic has no opinion" -- so it
    // asserts nothing instead.
    return {
      queryTerms: [],
      termsMatchedNowhere: [],
      bestLexicalOverlap: null,
      lowRelevance: false,
      relevanceNote:
        "The query contained no comparable terms, so no lexical relevance signal was computed for these results.",
      results: results.map((r) => ({ ...r, lexicalMatch: null })),
    };
  }

  const scored: ScoredSearchResult[] = results.map((r) => {
    const found = docTerms([r.title, r.summary ?? "", r.excerpt ?? ""].join(" "));
    const matchedTerms = queryTermObjs.filter((t) => queryTermMatches(t, found)).map((t) => t.term);
    const unmatchedTerms = queryTermObjs.filter((t) => !queryTermMatches(t, found)).map((t) => t.term);
    return {
      // Spread first so every existing field is passed through untouched --
      // this signal is strictly additive to the result shape callers already
      // parse.
      ...r,
      lexicalMatch: {
        // 2dp: a coarse heuristic, and printing 0.3333333333333333 would imply
        // a precision it does not have.
        overlap: Math.round((matchedTerms.length / terms.length) * 100) / 100,
        matchedTerms,
        unmatchedTerms,
      },
    };
  });

  const best = scored.reduce((max, r) => Math.max(max, r.lexicalMatch?.overlap ?? 0), 0);

  // Terms no result matched ANYWHERE in the page. This is the strongest signal
  // available, and it is why `best` alone is not enough: best takes the MAX
  // across results, so one incidental hit speaks for the whole set. Measured
  // against the live backend, "zzzzqqq-nonexistent-service-xyzzy" scored
  // best = 0.5 because a single unrelated page happened to contain the ordinary
  // English words "nonexistent" and "service" -- while "zzzzqqq" and "xyzzy",
  // the terms that actually identify the query, matched nothing at all. A term
  // absent from every result is the backend saying it had nothing, in the one
  // form it can.
  const termsMatchedNowhere = terms.filter((t) => !scored.some((r) => r.lexicalMatch?.matchedTerms.includes(t)));

  // <= not <: the threshold is the boundary of "weak", so landing exactly on it
  // is weak. The gibberish query above sat at exactly 0.5 and escaped a `<`
  // test, which is the case this signal exists to catch.
  const lowRelevance = scored.length === 0 || best <= LOW_RELEVANCE_OVERLAP || termsMatchedNowhere.length > 0;

  let relevanceNote: string | undefined;
  if (scored.length === 0) {
    relevanceNote = "The search backend returned no results for this query.";
  } else if (lowRelevance) {
    relevanceNote =
      `No result matched more than ${Math.round(best * 100)}% of the query terms (${terms.join(", ")}). ` +
      (termsMatchedNowhere.length > 0
        ? `These terms appear in NO result at all: ${termsMatchedNowhere.join(", ")}. `
        : "") +
      "The AWS docs search backend always returns a full page of fuzzy matches and never reports 'no good match', " +
      "so a low overlap means the backend had nothing close for these terms -- not that this tool failed. Treat " +
      "these results as weak leads: re-query with different wording, or confirm with aws_docs_read before citing " +
      "any of them. This is literal word overlap, not semantic relevance, so a correct page that shares no " +
      "vocabulary with the query scores low too.";
  }

  return {
    queryTerms: terms,
    termsMatchedNowhere,
    bestLexicalOverlap: best,
    lowRelevance,
    ...(relevanceNote !== undefined ? { relevanceNote } : {}),
    results: scored,
  };
}

// AWS doc pages wrap the real content in a lot of nav/chrome. Try these
// selectors in order; the first that matches is the content root. Mirrors
// the containers the AWS Labs documentation server looks for.
const CONTENT_SELECTORS = ["#awsdocs-content", "main", "article", "[role=main]"];

// Chrome to strip before conversion -- scripts/styles are noise, and AWS
// doc pages carry cookie banners, feedback widgets, breadcrumb nav, a
// toolbar with a PDF-download link, and page-header cruft that all turn
// into markdown garbage. Selectors that don't match are harmless no-ops,
// so the list errs toward covering known AWS-doc chrome patterns.
const STRIP_SELECTORS = [
  "script",
  "style",
  "noscript",
  "nav",
  "header",
  "footer",
  "#awsdocs-cookie-banner",
  ".awsdocs-cookie-banner",
  "#awsdocs-page-header",
  "awsdocs-page-header",
  "#awsdocs-toolbar",
  ".awsdocs-toolbar",
  "awsdocs-toolbar",
  "#breadcrumbs",
  ".breadcrumb",
  ".breadcrumbs",
  "awsdocs-breadcrumbs",
  "#awsdocs-language-banner",
  ".feedback",
  "#feedback",
  "awsdocs-feedback-modal",
  "awsdocs-page-utilities",
];

/**
 * Extract the main content region of an AWS doc page as an HTML string,
 * stripped of nav/script/style chrome. Falls back to the whole body when no
 * known content container matches (better some markdown than none).
 *
 * With `baseUrl` (the URL the page was served from), every `<a href>` is
 * rewritten through resolveDocsLink. The site writes its links relative
 * (`href="create-bucket.html"`, `../index.html#cli-aws`), and a relative target
 * in the markdown is one aws_docs_read refuses as an invalid url -- so without
 * this the agent could not follow a single link out of a page it just read.
 */
export function extractMainContent(html: string, baseUrl?: string): string {
  const root = parseHtml(html);
  for (const sel of STRIP_SELECTORS) {
    for (const el of root.querySelectorAll(sel)) {
      el.remove();
    }
  }
  if (baseUrl !== undefined) {
    for (const a of root.querySelectorAll("a[href]")) {
      const href = a.getAttribute("href");
      if (href === undefined) continue;
      const resolved = resolveDocsLink(href.trim(), baseUrl);
      if (resolved !== href) a.setAttribute("href", resolved);
    }
  }
  for (const sel of CONTENT_SELECTORS) {
    const found = root.querySelector(sel);
    if (found) return found.toString();
  }
  const body = root.querySelector("body");
  return body ? body.toString() : html;
}

let turndown: TurndownService | undefined;
function getTurndown(): TurndownService {
  if (!turndown) {
    turndown = new TurndownService({
      headingStyle: "atx",
      codeBlockStyle: "fenced",
    });
    // Drop anchors with no visible text -- AWS doc chrome (PDF-download
    // buttons, icon-only nav links) renders as `<a href="...">` with empty
    // text and would otherwise convert to a useless `[](url)`. Doing this as
    // a turndown rule (DOM level) instead of a regex on the output is robust
    // to URLs that themselves contain `)`. An anchor wrapping an <img> is
    // kept -- it carries a real image, not chrome.
    turndown.addRule("dropEmptyAnchors", {
      filter: (node) => {
        if (node.nodeName !== "A") return false;
        if (node.textContent.trim() !== "") return false;
        const inner = (node as unknown as { innerHTML?: string }).innerHTML ?? "";
        return !/<img/i.test(inner);
      },
      replacement: () => "",
    });
  }
  return turndown;
}

/**
 * Convert an AWS doc page's HTML to markdown. Empty-text links are dropped at
 * the turndown rule level (see getTurndown). Here we just collapse 3+
 * consecutive blank lines that chrome removal can leave behind. `baseUrl`
 * absolutizes the page's links; see extractMainContent.
 */
export function htmlToMarkdown(html: string, baseUrl?: string): string {
  const main = extractMainContent(html, baseUrl);
  const md = getTurndown().turndown(main);
  return md.replace(/\n{3,}/g, "\n\n").trim();
}

// The three markers of a page whose content is assembled in the browser: a
// Next.js app (the JS SDK v3 reference, which ships both markers) and Swift
// DocC, whose <noscript> is the only prose in the response.
const CLIENT_RENDERED_RE = /\/_next\/static\/|<div id="__next"|requires JavaScript/i;

/**
 * The target of a `<meta http-equiv="refresh" content="0;URL=welcome.html">`,
 * which is the whole body of a guide landing page, or null when there is none.
 *
 * Read off the parsed tags rather than matched on the raw HTML. A single
 * `<meta[^>]+http-equiv=...[^>]*content=` scan re-walks the rest of the document
 * from every `<meta` once per following `http-equiv=` in any stretch carrying no
 * `>`, and MAX_DOC_HTML_BYTES lets 5 MB of such a stretch through: measured here
 * on 22.22.2, 5 KB of it took 186 ms, 16 KB 4.7 s and 26 KB 22 s. Nothing
 * interrupts that -- FETCH_TIMEOUT_MS bounds the fetch, and this is synchronous
 * CPU in a single-threaded stdio server after the body has arrived, so every
 * other tool call on the session queues behind it. The same 5 MB body walks the
 * tags in 62 ms. The parse is paid only on a page already measured as thin, so
 * the ordinary read still parses once.
 *
 * Case-insensitive on both, because the site writes the attribute lower-case and
 * the parameter `URL=`. Reversed attribute order (`content=` before
 * `http-equiv=`) now matches, which the tag scan silently missed.
 */
function findMetaRefreshTarget(html: string): string | null {
  for (const meta of parseHtml(html).querySelectorAll("meta")) {
    if (!/^refresh$/i.test((meta.getAttribute("http-equiv") ?? "").trim())) continue;
    const url = /url=([^"'>\s;]+)/i.exec(meta.getAttribute("content") ?? "");
    if (url) return url[1];
  }
  return null;
}

/**
 * Name the reason a page converted to (almost) nothing, or null when the
 * conversion is real content.
 *
 * Without this the redirect fix above would trade a loud, misleading failure for
 * a silent empty success: the landing pages and client-rendered references it
 * unblocks have no server-rendered content to extract. Measured live on
 * 2026-09-19 -- `lambda/latest/dg/` converts to 0 characters, the JS SDK v3
 * shell to `[Skip to main content](#main)`, a Swift DocC page to 0.
 *
 * Two gates, so a short real page is never touched: the conversion must be under
 * THIN_PAGE_CHARS of text AND the HTML must carry an explicit marker.
 */
export function detectUnrenderablePage(
  html: string,
  markdown: string,
  requestedUrl: string,
  finalUrl: string,
): string | null {
  // Link syntax stripped before measuring, so a nav-only shell counts as the
  // ~20 characters of text it really is rather than the 29 of its one link.
  if (markdown.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").trim().length >= THIN_PAGE_CHARS) return null;
  const refresh = findMetaRefreshTarget(html);
  if (refresh !== null) {
    // Resolved against the FINAL url, which is where a browser would be when it
    // reads the stub: a page that moved guides lands on the new directory, and
    // its stub's `URL=welcome.html` means that directory's welcome page.
    const target = resolveDocsLink(refresh, finalUrl);
    if (isValidDocsUrl(target)) {
      return `${requestedUrl} is a landing page with no content of its own -- it only forwards the browser to '${target}' (an HTML meta refresh). Call aws_docs_read on '${target}' instead.`;
    }
    return `${requestedUrl} is a landing page with no content of its own -- it only forwards the browser to another page (an HTML meta refresh) that is not a readable AWS documentation page. Use aws_docs_search to find the page you want.`;
  }
  if (CLIENT_RENDERED_RE.test(html)) {
    return `${requestedUrl} is rendered in the browser by JavaScript -- the HTML the server returns is an empty application shell -- so aws_docs_read cannot extract its content. The AWS SDK for JavaScript v3 and Swift API references are built this way; read the service's API Reference page for the same operation instead, or re-query aws_docs_search with different terms.`;
  }
  return null;
}

interface PaginatedContent {
  content: string;
  startIndex: number;
  endIndex: number;
  totalLength: number;
  hasMore: boolean;
  nextStartIndex: number | null;
}

/**
 * Slice a long markdown doc for paginated reads. The agent reads one window,
 * then calls again with `nextStartIndex` if `hasMore`. Out-of-range
 * startIndex clamps to the end and returns an empty window rather than
 * throwing -- the agent gets `hasMore: false` and stops.
 *
 * Indexes are UTF-16 code units (String#length), so a window end can fall
 * between the two halves of a surrogate pair (an emoji, a CJK extension
 * character). Cutting there would end one window and start the next with a
 * lone surrogate, which JSON serializes as an unpaired `\uD83D` escape. The end
 * moves back one unit to keep the pair whole -- or forward one when that would
 * leave the window empty (maxLength 1 starting on a pair), so a window always
 * advances.
 */
export function paginateContent(markdown: string, startIndex: number, maxLength: number): PaginatedContent {
  const total = markdown.length;
  const start = Math.max(0, Math.min(startIndex, total));
  let end = Math.min(start + maxLength, total);
  if (
    end > start &&
    end < total &&
    isHighSurrogate(markdown.charCodeAt(end - 1)) &&
    isLowSurrogate(markdown.charCodeAt(end))
  ) {
    end = end - 1 > start ? end - 1 : end + 1;
  }
  const hasMore = end < total;
  return {
    content: markdown.slice(start, end),
    startIndex: start,
    endIndex: end,
    totalLength: total,
    hasMore,
    nextStartIndex: hasMore ? end : null,
  };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Fetch with an AbortController-backed timeout. Injectable for tests. */
type FetchImpl = typeof fetch;

/**
 * A fetch whose timeout is still armed. `signal` aborts when the budget runs
 * out; `finish()` disarms it and must be called once the body has been read
 * (or abandoned).
 */
interface TimedResponse {
  response: Response;
  signal: AbortSignal;
  finish(): void;
}

/**
 * Start a fetch under one timeout that covers the body as well as the headers.
 *
 * fetch resolves as soon as response headers arrive, so clearing the timer
 * there -- what this did up to 2.7.3 -- left the body read unbounded: a server
 * that sent headers and one chunk and then stalled held the tool call until the
 * runtime's own body timeout (undici's is 300 s). The timer now stays armed
 * until the caller's `finish()`, and every body read races `signal` (see
 * raceAbort) rather than trusting each runtime to wire the signal into the body
 * stream.
 */
async function fetchWithTimeout(
  fetchImpl: FetchImpl,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<TimedResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    return { response, signal: controller.signal, finish: () => clearTimeout(timer) };
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

function abortError(): Error {
  return Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
}

/**
 * Settle with `promise`, or reject with an AbortError the moment `signal`
 * aborts, whichever comes first. The losing promise is left to settle on its
 * own; its outcome is observed, so it can never surface as an unhandled
 * rejection.
 */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(abortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Release a response body we are not going to read. Left alone, undici keeps
 * the socket pinned and goes on buffering the body until the Response is
 * garbage-collected -- and soft 404s and non-HTML landings are expected,
 * repeatable inputs in a long-lived stdio process. Fire-and-forget: a cancel
 * that rejects (an already-errored stream) is not the failure being reported,
 * and test doubles may have no stream at all.
 */
function discardBody(response: Response): void {
  const body = (response as { body?: ReadableStream<Uint8Array> | null }).body;
  if (!body || typeof body.cancel !== "function" || body.locked === true) return;
  try {
    body.cancel().catch(() => {});
  } catch {
    // A synchronous throw from an exotic body is no more interesting.
  }
}

/**
 * True when an error is the AbortController firing our timeout. Node's fetch
 * rejects with a DOMException (name "AbortError") which isn't always an
 * `instanceof Error`, so we read `.name` defensively rather than relying on
 * the prototype chain.
 */
function isAbortError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { name?: unknown }).name === "AbortError";
}

/**
 * OpenSSL verify verdicts for "I cannot trust this certificate chain". On a
 * corporate network that is a TLS-inspecting gateway or a private CA, not
 * anything wrong at AWS. DEPTH_ZERO_SELF_SIGNED_CERT was reproduced here against
 * a local self-signed server on Node 22.22.2; the rest are the sibling verdicts
 * for the same untrusted-chain condition and take the same remedy. An expired
 * certificate or a hostname mismatch is deliberately NOT here: adding a CA does
 * not fix either, and they fall through to the plain cause line.
 */
const TLS_TRUST_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_UNTRUSTED",
]);

/**
 * Nothing answered, or nothing resolved -- the shapes a blocked egress path
 * produces. ECONNREFUSED and ENOTFOUND were reproduced here (a dead local port
 * and an unresolvable host); UND_ERR_CONNECT_TIMEOUT is undici's own timeout for
 * a TCP connect that never completes, which is what a silently dropping firewall
 * looks like before our 30s abort fires.
 */
const CONNECT_FAILURE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/**
 * An oam transport failure that still carries no code. Since oam 0.16.3 a
 * refused certificate carries Node's code (DEPTH_ZERO_SELF_SIGNED_CERT,
 * CERT_HAS_EXPIRED, ...) and takes the TLS_TRUST_CODES branch like Node does;
 * up to 0.16.2 it came back as this bare message. On oam 0.18.0 the bare message
 * still appears for a non-certificate transport or protocol failure -- measured
 * against a local server that answers TLS with garbage, where Node gives
 * ERR_SSL_PACKET_LENGTH_TOO_LONG -- which in practice means a TLS-intercepting
 * proxy speaking something other than TLS, or an HTTPS_PROXY that cannot be
 * reached. A refused proxy connection DOES carry ECONNREFUSED.
 */
const UNCODED_TRANSPORT_RE = /error sending request for url/i;

/**
 * How to trust a private CA. Both variables are read at process start, and both
 * fixed the local self-signed case here -- NODE_EXTRA_CA_CERTS on Node 22.22.2
 * and on oam 0.16.2. Version floors are from Node's own cli.md: NODE_USE_SYSTEM_CA
 * landed in 22.19.0, and this package supports Node >= 22.
 */
const CA_TRUST_REMEDY =
  "Point NODE_EXTRA_CA_CERTS at the PEM file holding that CA's certificate (or set NODE_USE_SYSTEM_CA=1, Node 22.19+, to trust the operating system's store) in this server's MCP-config `env` block -- both are read when the process starts, so exporting them in your own shell does not reach a server your MCP client launched.";

/**
 * The environment facts the remedies below depend on. Passed in by tests so no
 * test has to mutate process.env: this is one long-lived stdio process, and a
 * leaked variable would change what a later test's handler reports.
 */
export interface FetchEnvFacts {
  /** HTTPS_PROXY / https_proxy, the first one set to a non-empty value. */
  proxyUrl: string | null;
  /** Whether this process actually uses proxyUrl (see readFetchEnvFacts). */
  envProxyEnabled: boolean;
  /** process.versions.oam, set only when the server runs under the oam runtime. */
  oamVersion: string | null;
  /**
   * NO_PROXY / no_proxy, the first one set to a non-empty value. Optional so a
   * test that does not care can leave it out; absent means none.
   */
  noProxy?: string | null;
}

/** The first of `values` that is a non-empty string after trimming, else null. */
function firstNonEmpty(...values: Array<string | undefined>): string | null {
  for (const v of values) {
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return null;
}

/**
 * Does a NO_PROXY list exempt `host`? The common semantics every major client
 * agrees on, undici's among them: entries split on commas or whitespace, `*`
 * exempts everything, a port is ignored, and an entry (with or without a
 * leading `.` or `*.`) covers that host and every subdomain of it.
 */
export function noProxyCovers(noProxy: string | null | undefined, host: string): boolean {
  if (!noProxy) return false;
  const target = host.toLowerCase();
  for (const raw of noProxy.split(/[\s,]+/)) {
    let entry = raw.trim().toLowerCase();
    if (entry === "") continue;
    if (entry === "*") return true;
    entry = entry.replace(/:\d+$/, "").replace(/^\*/, "").replace(/^\./, "");
    if (entry === "") continue;
    if (target === entry || target.endsWith(`.${entry}`)) return true;
  }
  return false;
}

/**
 * Read those facts off the environment.
 *
 * Both sources are parameters so a test can pin the variable NAMES and their
 * precedence without mutating process.env: this is one long-lived stdio process,
 * and a leaked variable would change what a later test's handler reports. Every
 * arm went untested while they were read inline, so renaming NODE_USE_ENV_PROXY
 * or swapping the `??` order kept the suite green and handed a proxied user the
 * wrong half of the remedy.
 */
export function readFetchEnvFacts(
  env: NodeJS.ProcessEnv = process.env,
  // Cast because oam adds the key at runtime and Node's own type does not know
  // it -- the same cast this read has always carried.
  versions: { oam?: string } = process.versions as { oam?: string },
  execArgv: readonly string[] = process.execArgv,
): FetchEnvFacts {
  // Node's fetch ignores HTTPS_PROXY unless it is opted into, by
  // NODE_USE_ENV_PROXY=1 or the equivalent --use-env-proxy flag (both Node
  // 22.21+, and NODE_OPTIONS accepts the flag -- all three verified on 22.22.2:
  // with the opt-in a dead proxy failed the request, with NODE_USE_ENV_PROXY=0
  // or unset the same request went direct and returned 200). The flag can also
  // be a plain node argument (`"args": ["--use-env-proxy", "dist/index.js"]` in
  // an MCP config), which lands in execArgv, not NODE_OPTIONS. oam honours the
  // variable with no opt-in at all (verified on 0.16.2, same dead proxy; again
  // on oam 0.22.0 beside node 26.13.1, which still went direct without the
  // opt-in and failed through the dead proxy with NODE_USE_ENV_PROXY=1).
  //
  // An EMPTY value is unset: `HTTPS_PROXY=` is the usual way to switch a proxy
  // off, and with `??` it both counted as a configured proxy and shadowed a real
  // lower-case https_proxy.
  const nodeOptions = env.NODE_OPTIONS ?? "";
  return {
    proxyUrl: firstNonEmpty(env.HTTPS_PROXY, env.https_proxy),
    envProxyEnabled:
      env.NODE_USE_ENV_PROXY === "1" ||
      /(?:^|\s)--use-env-proxy(?:\s|$)/.test(nodeOptions) ||
      execArgv.includes("--use-env-proxy") ||
      versions.oam !== undefined,
    oamVersion: versions.oam ?? null,
    noProxy: firstNonEmpty(env.NO_PROXY, env.no_proxy),
  };
}

/** Strip any `userinfo@` out of a URL in text we are about to report. */
function redactUrlUserinfo(text: string): string {
  // To the LAST `@` of the authority, with no `:` required. WHATWG userinfo runs
  // to the final `@` -- verified on 22.22.2, `new URL("http://svc:Pa@ss@h:3128")`
  // gives username "svc" and password "Pa%40ss" -- so an unencoded `@` in a
  // password is a legitimate value, and a class that forbade `@` inside userinfo
  // stopped at the first one and printed the tail into text the model reads. A
  // colonless `token@proxy` carries a secret too, and needing the `:` missed it
  // whole. `?` and `#` end the authority the way `/` does, so a docs URL whose
  // query or fragment holds an `@` is left alone.
  return text.replace(/\/\/[^/\s?#]*@/g, "//<redacted>@");
}

interface FetchFailureCause {
  code: string | null;
  message: string | null;
}

function readFetchFailureCause(err: unknown): FetchFailureCause {
  const cause = typeof err === "object" && err !== null ? (err as { cause?: unknown }).cause : undefined;
  if (typeof cause !== "object" || cause === null) return { code: null, message: null };
  const rawCode = (cause as { code?: unknown }).code;
  // A non-empty STRING only. undici and OpenSSL codes are strings; a numeric
  // errno would print as a bare "0" that tells a reader nothing.
  const code = typeof rawCode === "string" && rawCode.length > 0 ? rawCode : null;
  const rawMessage = (cause as { message?: unknown }).message;
  const trimmed = typeof rawMessage === "string" ? rawMessage.trim() : "";
  return { code, message: trimmed.length > 0 ? redactUrlUserinfo(trimmed) : null };
}

function fetchFailureRemedy(cause: FetchFailureCause, env: FetchEnvFacts, host: string): string | null {
  if (cause.code !== null && TLS_TRUST_CODES.has(cause.code)) {
    return `A certificate in the chain could not be verified, which on a corporate network means a TLS-inspecting gateway or a private CA rather than a problem at AWS. ${CA_TRUST_REMEDY}`;
  }
  if (
    env.oamVersion !== null &&
    cause.code === null &&
    cause.message !== null &&
    UNCODED_TRANSPORT_RE.test(cause.message)
  ) {
    return `This server is running under the oam runtime, which reported this transport failure with no failure code. A refused certificate would carry one, so this points at the connection itself: a TLS-intercepting proxy or gateway that is not speaking TLS, or a proxy in HTTPS_PROXY that cannot be reached. Check HTTPS_PROXY in this server's MCP-config \`env\` block, and whether a gateway on this network intercepts HTTPS.`;
  }
  // A missing code covers the timeout branches, where the abort is all there is
  // to read: a proxy-only network with the proxy ignored has nothing to connect
  // to, so the request hangs until our own 30s abort.
  const connectFailed = cause.code === null || CONNECT_FAILURE_CODES.has(cause.code);
  // A host NO_PROXY exempts goes direct whatever HTTPS_PROXY says, so neither
  // half of the proxy remedy describes what happened to it.
  if (env.proxyUrl !== null && connectFailed && !noProxyCovers(env.noProxy, host)) {
    const proxy = redactUrlUserinfo(env.proxyUrl);
    if (!env.envProxyEnabled) {
      return `HTTPS_PROXY is set to '${proxy}', but Node's fetch does not use it unless NODE_USE_ENV_PROXY=1 (or the --use-env-proxy flag) is set as well (Node 22.21+), so this request tried to reach ${host} directly. Add NODE_USE_ENV_PROXY=1 to this server's MCP-config \`env\` block -- it is read when the process starts. The aws CLI the other tools shell out to reads HTTPS_PROXY on its own, which is why they can work while these two do not.`;
    }
    if (cause.code === null) {
      // No code: our own timeout, or a rejection that says nothing. The proxy is
      // the likeliest culprit but not the only one -- a slow upstream behind a
      // healthy proxy times out the same way -- so this points, it does not
      // convict.
      return `This request went through the proxy in HTTPS_PROXY ('${proxy}') and got no usable answer, so check that proxy first: whether it is reachable, and whether it lets this machine through to ${host}.`;
    }
    return `This request went through the proxy in HTTPS_PROXY ('${proxy}'), so it is that proxy, not ${host}, that did not answer.`;
  }
  return null;
}

/**
 * Say what actually failed under a rejected fetch, and what to do about it.
 *
 * Node's fetch rejects with a bare `TypeError: fetch failed` and puts the real
 * verdict in `err.cause`, which nothing here read. So behind a TLS-inspecting
 * gateway every docs call reported "fetch failed" and aws_docs_search went on to
 * blame AWS's undocumented search backend for a request that never left the
 * machine. Reproduced here on 2026-09-19: Node 22.22.2 against a local
 * self-signed server gives cause code DEPTH_ZERO_SELF_SIGNED_CERT, and so does
 * oam since 0.16.3 (0.16.2 and older gave it no code at all; see
 * UNCODED_TRANSPORT_RE for what an uncoded oam failure means now).
 *
 * Returns "" when there is nothing to add, and otherwise a string that starts
 * with a space -- every caller appends it to a sentence that already ends in a
 * period. `host` is the host the request was for, named in the proxy remedy
 * and matched against NO_PROXY: aws_docs_search talks to
 * proxy.search.docs.aws.com, not docs.aws.amazon.com, and a firewall can allow
 * one and not the other.
 */
export function describeFetchFailure(
  err: unknown,
  env: FetchEnvFacts = readFetchEnvFacts(),
  host: string = DOCS_HOSTNAME,
): string {
  const cause = readFetchFailureCause(err);
  const parts: string[] = [];
  if (cause.message !== null) {
    parts.push(`Underlying failure: ${cause.message}${cause.code !== null ? ` (${cause.code})` : ""}.`);
  } else if (cause.code !== null) {
    parts.push(`Underlying failure: ${cause.code}.`);
  }
  const remedy = fetchFailureRemedy(cause, env, host);
  if (remedy !== null) parts.push(remedy);
  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

/**
 * Outcome of a capped body read. `too_large` carries the observed byte count
 * when we learned it from Content-Length (i.e. before downloading anything)
 * and null when we hit the cap mid-stream and stopped counting.
 */
type BodyReadOutcome =
  | { kind: "ok"; html: string }
  | { kind: "too_large"; bytes: number | null }
  | { kind: "timeout" }
  | { kind: "error"; message: string };

/**
 * Read a response body with a hard byte ceiling.
 *
 * Three layers, cheapest first:
 *   1. A Content-Length over the cap rejects before a single byte is pulled.
 *   2. A streaming body is read chunk-by-chunk and cancelled the moment the
 *      running total crosses the cap -- the bytes past it are never buffered.
 *   3. A Response-like object with no stream body (test doubles, a fetch impl
 *      that only implements text()) is buffered and then measured, which
 *      still enforces the same ceiling on what reaches turndown.
 *
 * Every read races `signal`, the fetch's still-armed timeout: a body that
 * stalls after its headers comes back as `timeout` (and its stream is
 * cancelled) instead of holding the call open.
 */
async function readBodyWithCap(response: Response, maxBytes: number, signal: AbortSignal): Promise<BodyReadOutcome> {
  const declaredHeader = response.headers.get("content-length");
  if (declaredHeader !== null) {
    const declared = Number(declaredHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      // Rejected before a byte is pulled -- and released, so the transfer the
      // server already started does not keep the socket busy behind us.
      discardBody(response);
      return { kind: "too_large", bytes: declared };
    }
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const body = (response as { body?: ReadableStream<Uint8Array> | null }).body;
    if (body && typeof body.getReader === "function") {
      reader = body.getReader();
      const decoder = new TextDecoder("utf-8");
      let bytes = 0;
      let html = "";
      while (true) {
        const { done, value } = await raceAbort(reader.read(), signal);
        if (done) break;
        if (!value) continue;
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          // Stop the transfer; we already have more than we are willing to
          // convert. cancel() can reject on an already-errored stream, and
          // that is not the failure we want to report.
          await reader.cancel().catch(() => {});
          return { kind: "too_large", bytes: null };
        }
        // stream: true so a multi-byte UTF-8 sequence split across chunks
        // doesn't decode to U+FFFD.
        html += decoder.decode(value, { stream: true });
      }
      html += decoder.decode();
      return { kind: "ok", html };
    }
    const html = await raceAbort(response.text(), signal);
    const bytes = Buffer.byteLength(html, "utf8");
    if (bytes > maxBytes) return { kind: "too_large", bytes };
    return { kind: "ok", html };
  } catch (err) {
    if (isAbortError(err)) {
      // Not awaited: a stream stalled badly enough to time out is not one to
      // wait on a second time.
      if (reader) reader.cancel().catch(() => {});
      else discardBody(response);
      return { kind: "timeout" };
    }
    return { kind: "error", message: err instanceof Error ? err.message : String(err) };
  }
}

interface DocCacheEntry {
  markdown: string;
  storedAt: number;
}

interface DocCache {
  get(url: string): string | undefined;
  set(url: string, markdown: string): void;
}

/**
 * The cache key for a requested docs URL: the URL with its fragment removed.
 * Only reached after isValidDocsUrl, so the parse cannot fail in practice; a
 * URL that will not parse is keyed as typed rather than guessed at.
 */
export function docCacheKey(url: string): string {
  try {
    const u = new URL(url);
    u.hash = "";
    return u.href;
  } catch {
    return url;
  }
}

/**
 * Bounded, TTL'd LRU cache of converted markdown keyed by doc URL (the handler
 * passes docCacheKey's form). Created per `buildDocsTools` call so each
 * instance (and each test) gets an isolated cache -- a module-level cache
 * would leak one test's fetch result into another test reading the same URL
 * with a different injected fetch.
 */
export function makeDocCache(): DocCache {
  const map = new Map<string, DocCacheEntry>();
  return {
    get(url) {
      const entry = map.get(url);
      if (!entry) return undefined;
      if (Date.now() - entry.storedAt > DOC_CACHE_TTL_MS) {
        map.delete(url);
        return undefined;
      }
      // Refresh recency: re-insert so this URL is now the newest entry.
      map.delete(url);
      map.set(url, entry);
      return entry.markdown;
    },
    set(url, markdown) {
      map.delete(url);
      map.set(url, { markdown, storedAt: Date.now() });
      while (map.size > DOC_CACHE_MAX_ENTRIES) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    },
  };
}

/**
 * `envFacts` is for tests only, and left undefined it changes nothing: each
 * fetch-failure site still reads the environment when it fails. Without it a
 * handler test that drives a failure branch passes or fails on whether the
 * DEVELOPER is behind a proxy, since HTTPS_PROXY plus a causeless rejection
 * earns the proxy remedy in place of the sentence the test is asserting.
 */
export function buildDocsTools(fetchImpl: FetchImpl = fetch, envFacts?: FetchEnvFacts): readonly Tool[] {
  const docCache = makeDocCache();
  // One session per buildDocsTools() instance. Production calls
  // buildDocsTools once at module load, so the prod-server lifetime UUID
  // is unchanged. Tests get isolated UUIDs without sharing module state.
  const sessionUuid = randomUUID();
  return [
    {
      name: "aws_docs_search",
      description:
        "Search the live AWS documentation (the same backend that powers the docs.aws.amazon.com search box). Use this to discover the right doc page for a service, API, or concept the model may not know about -- new services, recently changed APIs, exact parameter names. Returns ranked results as {title, url, summary, excerpt}. IMPORTANT: that backend always returns a full page of fuzzy matches and has no way to answer 'no good match' -- a nonsense query still comes back with ten confident-looking hits. So each result also carries `lexicalMatch` ({overlap 0-1, matchedTerms, unmatchedTerms}), computed locally by this server: literal word overlap between your query's terms and the result's title/summary/excerpt, NOT a backend score and NOT semantic ranking. The response adds `queryTerms`, `termsMatchedNowhere`, `bestLexicalOverlap`, and `lowRelevance: true` when the best result matched at or under half your terms OR any term appears in no result at all (a term matching nothing anywhere is the clearest sign the backend had nothing -- one incidental hit on a common word can otherwise carry the average) -- that means the backend had nothing close for those terms, NOT that the search failed, so re-query with different wording rather than citing a weak hit. Follow up with aws_docs_read on a result's url to get the full page as markdown.",
      annotations: {
        title: "Search live AWS documentation",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: z.object({
        query: z
          .string()
          .min(1)
          .max(500)
          .describe("Search phrase, e.g. 'S3 bucket naming rules', 'Lambda environment variables', 'DynamoDB GSI'."),
        limit: z
          .number()
          .int()
          .positive()
          .max(MAX_SEARCH_LIMIT)
          .optional()
          .describe(`Max results to return (1-${MAX_SEARCH_LIMIT}). Default ${DEFAULT_SEARCH_LIMIT}.`),
      }),
      handler: async (input: unknown): Promise<ToolResult> => {
        const i = input as { query: string; limit?: number };
        // Clamp limit into the valid range. No caller currently reaches this
        // handler unvalidated -- index.ts registers inputSchema at the MCP
        // boundary and the aws_script bridge runs inputSchema.parse first
        // (the `inputSchema.parse` in script.ts's tool bridge) -- so this is a
        // local invariant kept next to the code that depends on it, not a live
        // guard against a known caller.
        const limit = Math.min(Math.max(1, i.limit ?? DEFAULT_SEARCH_LIMIT), MAX_SEARCH_LIMIT);
        const timedOut = (err: unknown): ToolResult => ({
          ok: false,
          error: `AWS docs search timed out after ${FETCH_TIMEOUT_MS / 1000}s. The search backend (${SEARCH_HOSTNAME}) may be slow or unreachable.${describeFetchFailure(err, envFacts, SEARCH_HOSTNAME)}`,
        });
        let timed: TimedResponse;
        try {
          timed = await fetchWithTimeout(
            fetchImpl,
            `${SEARCH_API_URL}?session=${sessionUuid}`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "User-Agent": USER_AGENT,
                "X-MCP-Session-Id": sessionUuid,
              },
              body: JSON.stringify({
                textQuery: { input: i.query },
                contextAttributes: [{ key: "domain", value: "docs.aws.amazon.com" }],
                acceptSuggestionBody: "RawText",
                locales: ["en_us"],
              }),
            },
            FETCH_TIMEOUT_MS,
          );
        } catch (err) {
          // The cause (and any remedy it implies) comes first because it is what
          // the reader can act on: a TLS or proxy failure never reached the
          // backend, so blaming the backend's undocumented shape for it sends
          // whoever is debugging in the wrong direction. That sentence is kept
          // for the case where there is nothing else to say.
          if (isAbortError(err)) return timedOut(err);
          const why = describeFetchFailure(err, envFacts, SEARCH_HOSTNAME);
          const msg = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            error: why
              ? `AWS docs search request failed: ${msg}.${why}`
              : `AWS docs search request failed: ${msg}. The search backend (${SEARCH_HOSTNAME}) is undocumented and may have changed or be unreachable.`,
          };
        }
        const { response } = timed;
        let json: unknown;
        try {
          if (!response.ok) {
            discardBody(response);
            return {
              ok: false,
              error: `AWS docs search returned HTTP ${response.status} ${response.statusText}.`,
            };
          }
          // Read through the same byte cap and still-armed timeout as a page
          // read: headers arriving says nothing about whether the JSON body
          // ever will, or how big it is. response.json() would buffer a body
          // of any size before parsing it.
          const body = await readBodyWithCap(response, MAX_SEARCH_BODY_BYTES, timed.signal);
          if (body.kind === "timeout") return timedOut(abortError());
          if (body.kind === "error") {
            return { ok: false, error: `Failed to read the AWS docs search response body: ${body.message}.` };
          }
          if (body.kind === "too_large") {
            const observed = body.bytes !== null ? ` (content-length ${body.bytes} bytes)` : "";
            return {
              ok: false,
              error: `AWS docs search returned more than ${MAX_SEARCH_BODY_BYTES / 1024 / 1024} MB${observed}. A real result page is tens of KB at most, so the search backend (${SEARCH_HOSTNAME}) is answering with something other than search results.`,
            };
          }
          try {
            json = JSON.parse(body.html);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return { ok: false, error: `AWS docs search returned a non-JSON body: ${msg}.` };
          }
        } finally {
          timed.finish();
        }
        const results = parseSearchResults(json, limit);
        // Strictly additive: `count` and every pre-existing per-result field
        // are untouched, and result order is the backend's. See
        // scoreSearchResults for why the backend response on its own cannot
        // tell a caller whether any of this was actually a match.
        const relevance = scoreSearchResults(i.query, results);
        return {
          ok: true,
          data: {
            query: i.query,
            count: results.length,
            results: relevance.results,
            queryTerms: relevance.queryTerms,
            termsMatchedNowhere: relevance.termsMatchedNowhere,
            bestLexicalOverlap: relevance.bestLexicalOverlap,
            lowRelevance: relevance.lowRelevance,
            ...(relevance.relevanceNote !== undefined ? { relevanceNote: relevance.relevanceNote } : {}),
          },
        };
      },
    },

    {
      name: "aws_docs_read",
      description:
        "Fetch an AWS documentation page and return it as markdown. `url` must be an https://docs.aws.amazon.com/...html page (typically one returned by aws_docs_search). Long pages are paginated: pass `startIndex` (default 0) and `maxLength` (default 5000 chars); the response includes `hasMore` and `nextStartIndex` -- call again with nextStartIndex to continue. Strips nav/cookie-banner/feedback chrome before converting.",
      annotations: {
        title: "Read an AWS documentation page as markdown",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: z.object({
        url: z
          .string()
          .min(1)
          .max(2048)
          .describe(
            "AWS docs page URL: https://docs.aws.amazon.com/<...>.html. Usually from an aws_docs_search result.",
          ),
        startIndex: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Character offset to start from (for paginated reads). Default 0."),
        maxLength: z
          .number()
          .int()
          .positive()
          .max(MAX_MAX_LENGTH)
          .optional()
          .describe(`Max characters of markdown to return. Default ${DEFAULT_MAX_LENGTH}; max ${MAX_MAX_LENGTH}.`),
      }),
      handler: async (input: unknown): Promise<ToolResult> => {
        const i = input as { url: string; startIndex?: number; maxLength?: number };
        if (!isValidDocsUrl(i.url)) {
          return {
            ok: false,
            error: `Invalid url '${i.url}'. Must be an 'https://docs.aws.amazon.com/...html' page. Use aws_docs_search to find one.`,
          };
        }
        const startIndex = Math.max(0, i.startIndex ?? 0);
        // Clamp maxLength into the valid range. Same status as the limit clamp
        // in aws_docs_search above: every entry point parses the schema first
        // (MCP boundary in index.ts, the `inputSchema.parse` in script.ts's
        // tool bridge), so this keeps the invariant local rather than covering
        // a caller that actually bypasses validation.
        const maxLength = Math.min(Math.max(1, i.maxLength ?? DEFAULT_MAX_LENGTH), MAX_MAX_LENGTH);

        // Paginated reads of the same page hit the cache -- one fetch +
        // convert per URL, then every subsequent window is a slice. Keyed
        // without the fragment: fetch never sends it, so `x.html#a` and
        // `x.html#b` are the same document and must not cost two entries and
        // two fetches.
        const cacheKey = docCacheKey(i.url);
        let markdown = docCache.get(cacheKey);
        let cached = true;
        if (markdown === undefined) {
          cached = false;
          const timedOut = (err: unknown): ToolResult => ({
            ok: false,
            error: `Fetching ${i.url} timed out after ${FETCH_TIMEOUT_MS / 1000}s.${describeFetchFailure(err, envFacts)}`,
          });
          let timed: TimedResponse;
          try {
            timed = await fetchWithTimeout(
              fetchImpl,
              i.url,
              { method: "GET", headers: { "User-Agent": USER_AGENT, Accept: "text/html" } },
              FETCH_TIMEOUT_MS,
            );
          } catch (err) {
            if (isAbortError(err)) return timedOut(err);
            const msg = err instanceof Error ? err.message : String(err);
            return { ok: false, error: `Failed to fetch ${i.url}: ${msg}.${describeFetchFailure(err, envFacts)}` };
          }
          const { response } = timed;
          let html: string;
          let finalUrl: string;
          try {
            // Every early return below releases the body it will not read; see
            // discardBody.
            if (!response.ok) {
              discardBody(response);
              return { ok: false, error: `Fetching ${i.url} returned HTTP ${response.status} ${response.statusText}.` };
            }
            // fetch FOLLOWS redirects, so the isValidDocsUrl check on i.url above
            // only vouches for the first hop. Judge where we actually landed:
            // without this, an allowlisted docs URL that 302s off-domain gets
            // fetched and converted with nothing but the content-type gate
            // between us and arbitrary third-party HTML. A docs-host landing is
            // then two more things -- the site's `index.html` -> `/` canonical
            // form, which is fine, and its redirect-to-the-landing-page answer for
            // a page that does not exist, which is not. See classifyFinalDocsUrl.
            // `response.url` is absent/empty on a Response-like object that
            // doesn't set it (test doubles); that means "no redirect
            // information", so fall back to the URL we already validated.
            finalUrl = typeof response.url === "string" && response.url.length > 0 ? response.url : i.url;
            const landing = classifyFinalDocsUrl(i.url, finalUrl);
            if (landing === "off_allowlist") {
              discardBody(response);
              return {
                ok: false,
                error: `${i.url} redirected to '${finalUrl}', which is outside the AWS documentation allowlist (https://docs.aws.amazon.com pages). aws_docs_read only follows redirects that stay inside it.`,
              };
            }
            if (landing === "soft_404") {
              discardBody(response);
              return {
                ok: false,
                error: `${i.url} does not exist: docs.aws.amazon.com redirected it to '${finalUrl}', the landing page of that guide or command group, which is how the site answers a request for a page it does not have at that path. Use aws_docs_search to find the page you want.`,
              };
            }
            // A 200 doesn't guarantee HTML -- a docs URL can redirect to a
            // login wall, an error page, or an asset. Feeding non-HTML to the
            // parser produces junk markdown; reject it with a clear message
            // instead.
            const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
            if (!contentType.includes("text/html")) {
              discardBody(response);
              return {
                ok: false,
                error: `${i.url} returned content-type '${contentType || "unknown"}', not text/html -- the URL may have redirected to a non-documentation page (login wall, error page, or asset). aws_docs_read only handles AWS documentation HTML pages.`,
              };
            }
            const body = await readBodyWithCap(response, MAX_DOC_HTML_BYTES, timed.signal);
            if (body.kind === "timeout") return timedOut(abortError());
            if (body.kind === "error") {
              return { ok: false, error: `Failed to read the response body from ${i.url}: ${body.message}.` };
            }
            if (body.kind === "too_large") {
              const observed = body.bytes !== null ? ` (content-length ${body.bytes} bytes)` : "";
              return {
                ok: false,
                error: `${i.url} returned more than ${MAX_DOC_HTML_BYTES / 1024 / 1024} MB of HTML${observed} -- too large to convert. AWS documentation pages are far smaller than this, so the URL is likely a generated dump or a non-documentation asset.`,
              };
            }
            html = body.html;
          } finally {
            // Disarmed once the body is in (or abandoned): the conversion below
            // is synchronous CPU the timeout could not interrupt anyway.
            timed.finish();
          }
          // Links resolved against the FINAL url, which is the page they were
          // written relative to.
          markdown = htmlToMarkdown(html, finalUrl);
          // Before the cache write, so nothing thin is stored and a retry after
          // the page is fixed is not served the empty conversion for 5 minutes.
          const unrenderable = detectUnrenderablePage(html, markdown, i.url, finalUrl);
          if (unrenderable !== null) return { ok: false, error: unrenderable };
          // Only cache what the DOC_CACHE_MAX_ENTRIES footprint math assumes:
          // at most MAX_MAX_LENGTH of markdown per entry. An over-size page is
          // still served in full (paginateContent slices the whole string
          // below) -- it just costs a fetch + convert per window instead of
          // silently breaking the cache bound.
          if (markdown.length <= MAX_MAX_LENGTH) docCache.set(cacheKey, markdown);
        }

        const page = paginateContent(markdown, startIndex, maxLength);

        return {
          ok: true,
          data: {
            url: i.url,
            cached,
            ...page,
          },
        };
      },
    },
  ];
}

export const docsTools: readonly Tool[] = buildDocsTools();
