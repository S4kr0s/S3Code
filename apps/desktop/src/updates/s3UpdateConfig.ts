import type { DesktopUpdateChannel } from "@t3tools/contracts";
import { cliReleaseChannelOf } from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const S3_UPDATE_CONFIG_FILE = "s3-update.json";
export const S3_UPDATE_PREPARE_SCRIPT = "s3code/scripts/prepare-s3-update.ts";
const S3_UPDATE_PROGRESS_PREFIX = "S3_UPDATE_PROGRESS ";
const S3_UPDATE_STAGED_PREFIX = "S3_UPDATE_STAGED ";
const S3_UPDATE_ERROR_PREFIX = "S3_UPDATE_ERROR ";

const S3UpdateConfigSchema = Schema.Struct({
  checkoutDir: Schema.String,
  upstreamRepo: Schema.optionalKey(Schema.String),
  upstreamRemote: Schema.optionalKey(Schema.String),
  workBranch: Schema.optionalKey(Schema.String),
  releaseBranch: Schema.optionalKey(Schema.String),
  currentTag: Schema.optionalKey(Schema.String),
  currentCommit: Schema.optionalKey(Schema.String),
  publishRepo: Schema.optionalKey(Schema.String),
  notaryProfile: Schema.optionalKey(Schema.String),
});
export type S3UpdateConfigInput = typeof S3UpdateConfigSchema.Type;

export interface ResolvedS3UpdateConfig {
  readonly checkoutDir: string;
  readonly upstreamRepo: string;
  readonly upstreamRemote: string;
  readonly workBranch: string;
  readonly releaseBranch: string;
  readonly currentTag: string | undefined;
  readonly currentCommit: string | undefined;
  /** With notaryProfile, each update is also built signed and published to this GitHub repo. */
  readonly publishRepo: string | undefined;
  readonly notaryProfile: string | undefined;
}

export const decodeS3UpdateConfigJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(S3UpdateConfigSchema),
);

export function resolveS3UpdateConfig(input: S3UpdateConfigInput): ResolvedS3UpdateConfig {
  return {
    checkoutDir: input.checkoutDir.trim(),
    upstreamRepo: input.upstreamRepo?.trim() || "pingdotgg/t3code",
    upstreamRemote: input.upstreamRemote?.trim() || "upstream",
    workBranch: input.workBranch?.trim() || "voice-chat",
    releaseBranch: input.releaseBranch?.trim() || "s3/main",
    currentTag: input.currentTag?.trim() || undefined,
    currentCommit: input.currentCommit?.trim() || undefined,
    publishRepo: input.publishRepo?.trim() || undefined,
    notaryProfile: input.notaryProfile?.trim() || undefined,
  };
}

export const GitHubReleaseSchema = Schema.Struct({
  tag_name: Schema.String,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  draft: Schema.optionalKey(Schema.Boolean),
  prerelease: Schema.optionalKey(Schema.Boolean),
  published_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type GitHubRelease = typeof GitHubReleaseSchema.Type;

export const GitHubReleaseListSchema = Schema.Array(GitHubReleaseSchema);

export interface SelectedS3UpdateOffer {
  readonly tag: string;
  readonly version: string;
  readonly releaseName: string | null;
  readonly releaseDate: string | undefined;
  readonly releaseNotes: ReadonlyArray<{ readonly version: string; readonly note: string | null }>;
}

const STABLE_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const NIGHTLY_VERSION_PATTERN = /^\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/;
const MAX_FULL_CHANGELOG_ENTRIES = 8;

export function versionOfReleaseTag(tag: string): string | null {
  const trimmed = tag.trim();
  const withoutPrefix = trimmed.startsWith("v") ? trimmed.slice(1) : trimmed;
  if (STABLE_VERSION_PATTERN.test(withoutPrefix) || NIGHTLY_VERSION_PATTERN.test(withoutPrefix)) {
    return withoutPrefix;
  }
  return null;
}

function matchesDesktopUpdateChannel(version: string, channel: DesktopUpdateChannel): boolean {
  const releaseChannel = cliReleaseChannelOf(version);
  return channel === "nightly" ? releaseChannel === "nightly" : releaseChannel === "stable";
}

export function selectLatestReleaseForChannel(input: {
  readonly releases: ReadonlyArray<GitHubRelease>;
  readonly channel: DesktopUpdateChannel;
  readonly currentVersion: string;
  readonly allowDowngrade: boolean;
  readonly fullChangelog: boolean;
}): Option.Option<SelectedS3UpdateOffer> {
  const candidates: Array<{ readonly release: GitHubRelease; readonly version: string }> = [];
  for (const release of input.releases) {
    if (release.draft === true) continue;
    if (input.channel === "latest" && release.prerelease === true) continue;
    const version = versionOfReleaseTag(release.tag_name);
    if (version === null) continue;
    if (!matchesDesktopUpdateChannel(version, input.channel)) continue;
    candidates.push({ release, version });
  }

  candidates.sort((left, right) => compareSemverVersions(right.version, left.version));
  const newest = candidates[0];
  if (!newest) return Option.none();

  const cmp = compareSemverVersions(newest.version, input.currentVersion);
  if (cmp < 0 && !input.allowDowngrade) return Option.none();
  if (cmp === 0) return Option.none();

  const noteEntries = input.fullChangelog
    ? candidates
        .filter(({ version }) => compareSemverVersions(version, input.currentVersion) > 0)
        .slice(0, MAX_FULL_CHANGELOG_ENTRIES)
        .map(({ release, version }) => ({
          version,
          note: release.body ?? null,
        }))
    : [{ version: newest.version, note: newest.release.body ?? null }];

  return Option.some({
    tag: newest.release.tag_name,
    version: newest.version,
    releaseName: newest.release.name ?? null,
    releaseDate: newest.release.published_at ?? undefined,
    releaseNotes:
      noteEntries.length > 0
        ? noteEntries
        : [{ version: newest.version, note: newest.release.body ?? null }],
  });
}

/** Parses `git ls-remote --tags` stdout into synthetic GitHubRelease entries as an offline/rate-limit fallback. */
export function parseGitLsRemoteTags(stdout: string): ReadonlyArray<GitHubRelease> {
  const seen = new Set<string>();
  const releases: Array<GitHubRelease> = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const tabIndex = rawLine.indexOf("\t");
    if (tabIndex < 0) continue;
    const ref = rawLine.slice(tabIndex + 1).trim();
    if (!ref.startsWith("refs/tags/") || ref.endsWith("^{}")) continue;
    const tag = ref.slice("refs/tags/".length);
    if (seen.has(tag)) continue;
    const version = versionOfReleaseTag(tag);
    if (version === null) continue;
    seen.add(tag);
    releases.push({
      tag_name: tag,
      prerelease: cliReleaseChannelOf(version) !== "stable",
    });
  }
  return releases;
}

export type S3UpdateScriptEvent =
  | { readonly _tag: "progress"; readonly percent: number; readonly label: string }
  | { readonly _tag: "staged"; readonly appPath: string }
  | { readonly _tag: "error"; readonly message: string };

export function parseS3UpdateScriptLine(line: string): Option.Option<S3UpdateScriptEvent> {
  const trimmed = line.trim();
  if (trimmed.startsWith(S3_UPDATE_PROGRESS_PREFIX)) {
    const rest = trimmed.slice(S3_UPDATE_PROGRESS_PREFIX.length).trim();
    const space = rest.indexOf(" ");
    const rawPercent = space < 0 ? rest : rest.slice(0, space);
    const label = space < 0 ? "" : rest.slice(space + 1).trim();
    const percent = Number(rawPercent);
    if (Number.isFinite(percent)) {
      return Option.some({
        _tag: "progress",
        percent: Math.max(0, Math.min(100, percent)),
        label,
      });
    }
    return Option.none();
  }
  if (trimmed.startsWith(S3_UPDATE_STAGED_PREFIX)) {
    const appPath = trimmed.slice(S3_UPDATE_STAGED_PREFIX.length).trim();
    return appPath.length > 0 ? Option.some({ _tag: "staged", appPath }) : Option.none();
  }
  if (trimmed.startsWith(S3_UPDATE_ERROR_PREFIX)) {
    const message = trimmed.slice(S3_UPDATE_ERROR_PREFIX.length).trim();
    return message.length > 0 ? Option.some({ _tag: "error", message }) : Option.none();
  }
  return Option.none();
}

/** Extracts `/Applications/S3 Code.app` from `/Applications/S3 Code.app/Contents/MacOS/S3 Code`. */
export function resolveMacAppBundlePath(execPath: string): Option.Option<string> {
  const marker = ".app/Contents/";
  const index = execPath.indexOf(marker);
  if (index <= 0) return Option.none();
  return Option.some(execPath.slice(0, index + 4));
}

const S3StagedMetadataSchema = Schema.Struct({
  version: Schema.String,
  tag: Schema.String,
  commitSha: Schema.String,
});
export const decodeS3StagedMetadataJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(S3StagedMetadataSchema),
);
