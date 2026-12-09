import { readFileSync } from "node:fs";
import { z } from "zod";
import { EMPTY_CONFIG_FILE_ERROR, resolveAwsConfigPath } from "../aws-paths.js";
import { readSections } from "../ini-file.js";
import type { Tool, ToolResult } from "./tool.js";

export interface AwsProfile {
  name: string;
  ssoStartUrl?: string;
  ssoRegion?: string;
  ssoSession?: string;
  region?: string;
  /** `sso_account_id` / `sso_role_name`, when set. Additive: they let
   *  aws_sso_list_assignments say which assignment a profile already points at. */
  ssoAccountId?: string;
  ssoRoleName?: string;
  /** Present (true) only on a section carrying the aws-mcp ownership marker.
   *  Absent rather than false, so the output for a hand-written config is
   *  byte-identical to what it was before generated profiles existed. */
  managed?: true;
  isSso: boolean;
}

interface SsoSession {
  ssoStartUrl?: string;
  ssoRegion?: string;
}

export interface SsoSessionBlock {
  name: string;
  ssoStartUrl?: string;
  ssoRegion?: string;
  managed: boolean;
}

/**
 * Every `[sso-session <name>]` block in a config file, with whether aws-mcp
 * owns it. Uses the managed-section reader in ini-file.ts, so "which block is
 * this" is decided by the same header normalization the writer uses -- a
 * reader and a writer that disagreed about `[sso-session  acme]` would let
 * aws_login_start append a duplicate block.
 */
export function parseSsoSessions(text: string): SsoSessionBlock[] {
  return readSections(text)
    .filter((s) => s.name.startsWith("sso-session "))
    .map((s) => ({
      name: s.name.slice("sso-session ".length),
      ssoStartUrl: s.values.get("sso_start_url"),
      ssoRegion: s.values.get("sso_region"),
      managed: s.managed,
    }));
}

/**
 * Parse an `~/.aws/config`-style INI file into a list of profiles.
 *
 * AWS's config format has two section shapes:
 *   [default]            -- the unnamed default profile
 *   [profile foo]        -- all other profiles are prefixed with "profile "
 *   [sso-session bar]    -- named sso-session blocks (newer format). A profile
 *                           with `sso_session = bar` inherits the start URL +
 *                           region from the matching block; we resolve that
 *                           indirection here so callers never have to.
 *
 * Keys and values are separated by '=', with leading/trailing whitespace
 * trimmed. Lines starting with '#' or ';' are comments.
 *
 * Built on readSections (ini-file.ts), the same reader the config WRITERS use,
 * so this and parseSsoSessions can never disagree about the same text: a
 * header is only a header at the start of a line (an indented `[x]` is not
 * one, as in botocore), header names are normalized the way the writer
 * matches them, and keys are compared case-insensitively (botocore lowercases
 * option names, so `SSO_START_URL = ...` is the start URL).
 */
export function parseAwsConfig(text: string): AwsProfile[] {
  const profiles: AwsProfile[] = [];
  const ssoSessions = new Map<string, SsoSession>();

  for (const section of readSections(text)) {
    const sectionName = section.name;
    if (sectionName.startsWith("sso-session ")) {
      const data: SsoSession = {};
      const startUrl = section.values.get("sso_start_url");
      const region = section.values.get("sso_region");
      if (startUrl !== undefined) data.ssoStartUrl = startUrl;
      if (region !== undefined) data.ssoRegion = region;
      ssoSessions.set(sectionName.slice("sso-session ".length), data);
      continue;
    }
    // Allowlist, not denylist: ONLY [default] and [profile X] are profiles.
    // Every other bracketed section -- [services <name>] endpoint blocks,
    // [plugins], [preview], a typo'd or unknown keyword, any casing variant --
    // is NOT a profile and must be ignored so it can't surface in
    // aws_list_profiles as a bogus entry. (`aws configure list-profiles` skips
    // those sections too, but it ALSO lists profiles found only in the shared
    // credentials file; this reads the config file alone -- see the tool
    // description.) A real profile literally named "services"/"plugins" is
    // still written `[profile services]`, so it carries the `profile ` prefix
    // and matches here.
    if (sectionName !== "default" && !/^profile\s+/.test(sectionName)) continue;
    const current: AwsProfile = {
      name: sectionName === "default" ? "default" : sectionName.replace(/^profile\s+/, ""),
      isSso: false,
    };
    if (section.managed) current.managed = true;
    profiles.push(current);

    for (const [key, value] of section.values) {
      switch (key) {
        case "sso_start_url":
          current.ssoStartUrl = value;
          current.isSso = true;
          break;
        case "sso_region":
          current.ssoRegion = value;
          current.isSso = true;
          break;
        case "sso_session":
          current.ssoSession = value;
          current.isSso = true;
          break;
        case "region":
          current.region = value;
          break;
        case "sso_account_id":
          current.ssoAccountId = value;
          break;
        case "sso_role_name":
          current.ssoRoleName = value;
          break;
      }
    }
  }

  // Resolve sso_session references: a profile with `sso_session = my-org`
  // inherits ssoStartUrl + ssoRegion from `[sso-session my-org]`, unless the
  // profile already set them inline (explicit wins).
  for (const p of profiles) {
    if (!p.ssoSession) continue;
    const ref = ssoSessions.get(p.ssoSession);
    if (!ref) continue;
    if (!p.ssoStartUrl && ref.ssoStartUrl) p.ssoStartUrl = ref.ssoStartUrl;
    if (!p.ssoRegion && ref.ssoRegion) p.ssoRegion = ref.ssoRegion;
  }

  return profiles;
}

/**
 * Look up the SSO start URL a profile's credentials actually come from, from
 * `~/.aws/config` text. Used to filter the shared SSO token cache by the start
 * URL belonging to the profile the caller asked about.
 *
 * Follows `source_profile` the way botocore's AssumeRole provider does: a
 * profile with `role_arn` + `source_profile = sso-base` gets its credentials by
 * assuming the role with sso-base's credentials, so the SSO token that matters
 * is sso-base's. A profile's own start URL wins over its source_profile. The
 * walk stops (null) at a cycle, at a profile that is missing, and at the end of
 * a chain that never reaches an SSO profile.
 *
 * Returns null when the chain is not SSO-backed. Callers must treat null as
 * "no SSO token applies to this profile" -- NOT as "any cached token will do",
 * which on a machine logged in to two Identity Center instances would report
 * the other org's token.
 */
export function resolveProfileStartUrl(configText: string, profileName: string): string | null {
  // First section wins for a duplicated name, matching the lookup this
  // replaced (profiles.find).
  const byName = new Map<string, AwsProfile>();
  for (const p of parseAwsConfig(configText)) if (!byName.has(p.name)) byName.set(p.name, p);
  const sources = new Map<string, string>();
  for (const section of readSections(configText)) {
    const header = section.name;
    if (header !== "default" && !/^profile\s+/.test(header)) continue;
    const name = header === "default" ? "default" : header.replace(/^profile\s+/, "");
    const src = section.values.get("source_profile");
    if (src && !sources.has(name)) sources.set(name, src);
  }
  const seen = new Set<string>();
  let current: string | undefined = profileName;
  while (current !== undefined && !seen.has(current)) {
    seen.add(current);
    const p = byName.get(current);
    if (!p) return null;
    if (p.ssoStartUrl) return p.ssoStartUrl;
    current = sources.get(current);
  }
  return null;
}

export const profilesTools: readonly Tool[] = [
  {
    name: "aws_list_profiles",
    description:
      "List AWS profiles configured in the AWS config file (AWS_CONFIG_FILE, else ~/.aws/config). Returns profile name, region, and SSO metadata (start URL, region, session name) where set, plus an `isSso` flag. Use when the user hasn't named a profile, when they ask to switch profiles, or when an SSO-expired error mentions a profile you haven't seen.",
    annotations: {
      title: "List configured AWS profiles",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: z.object({}),
    handler: async (_input: unknown): Promise<ToolResult> => {
      const configPath = resolveAwsConfigPath();
      if (configPath === "") {
        // Set but empty: the aws CLI loads no config file at all, so there are
        // no profiles it can use. Say so instead of reading some other file.
        return { ok: false, error: EMPTY_CONFIG_FILE_ERROR };
      }
      try {
        const text = readFileSync(configPath, "utf-8");
        const profiles = parseAwsConfig(text);
        return { ok: true, data: { configPath, profiles } };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("ENOENT")) {
          return {
            ok: false,
            error: `${configPath} not found. Run 'aws configure sso' to set up a profile, or create the file manually.`,
          };
        }
        return { ok: false, error: `Failed to read ${configPath}: ${msg}` };
      }
    },
  },
];
