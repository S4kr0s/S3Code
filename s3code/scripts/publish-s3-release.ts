#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- One-shot Node script shared by prepare-s3-update.ts and install-s3-app.sh; imports no Effect.
// Publishes a signed S3 Code build as a GitHub release that packaged apps update from.
//
//   node s3code/scripts/publish-s3-release.ts --repo <owner/repo> --version <x.y.z[-nightly.YYYYMMDD.N]>
//     --output-dir <electron-builder output> [--commit <sha>] [--checkout-dir <dir>] [--upstream-tag <tag>]
//
// Pushes the commit to the repository's main branch (fast-forward only), then creates the release
// `v<version>` with the dmg, zip, blockmaps and update manifest. An existing release is left alone.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface PublishS3ReleaseInput {
  readonly repo: string;
  readonly version: string;
  readonly outputDir: string;
  readonly checkoutDir: string;
  readonly commitSha: string;
  readonly upstreamTag: string | null;
  readonly env?: NodeJS.ProcessEnv;
}

export interface PublishS3ReleaseResult {
  readonly published: boolean;
  readonly message: string;
}

const RELEASE_FILE_PATTERN = /(\.dmg|\.zip|\.blockmap|-mac\.yml)$/;

function run(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  const result = NodeChildProcess.spawnSync(command, args, { cwd, env, encoding: "utf8" });
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? (result.error ? String(result.error) : ""),
  };
}

export function isNightlyVersion(version: string): boolean {
  return /-nightly\.\d{8}\.\d+$/.test(version);
}

export function releaseFilesIn(outputDir: string): ReadonlyArray<string> {
  return NodeFS.readdirSync(outputDir)
    .filter((name) => RELEASE_FILE_PATTERN.test(name))
    .map((name) => NodePath.join(outputDir, name))
    .toSorted();
}

export function publishS3Release(input: PublishS3ReleaseInput): PublishS3ReleaseResult {
  const tag = `v${input.version}`;
  const files = releaseFilesIn(input.outputDir);
  if (
    !files.some((file) => file.endsWith(".zip")) ||
    !files.some((file) => file.endsWith(".yml"))
  ) {
    throw new Error(`No signed zip and update manifest under ${input.outputDir}.`);
  }

  if (run("gh", ["release", "view", tag, "--repo", input.repo], input.checkoutDir, input.env).ok) {
    return { published: false, message: `${input.repo} already has release ${tag}; not replaced.` };
  }

  // gh's credential helper for this one push, so the global git config stays untouched.
  const push = run(
    "git",
    [
      "-c",
      "credential.helper=",
      "-c",
      "credential.helper=!gh auth git-credential",
      "push",
      `https://github.com/${input.repo}.git`,
      `${input.commitSha}:refs/heads/main`,
    ],
    input.checkoutDir,
    input.env,
  );
  if (!push.ok) {
    throw new Error(
      `Pushing ${input.commitSha} to ${input.repo} main failed: ${push.stderr.trim()}`,
    );
  }

  const nightly = isNightlyVersion(input.version);
  const basedOn = input.upstreamTag ? ` on top of T3 Code ${input.upstreamTag}` : "";
  const notes = [
    `S3 Code ${input.version}, built from ${input.commitSha.slice(0, 12)}${basedOn}.`,
    "",
    "Installed S3 Code apps offer this update from the update button in the sidebar.",
    "New install: download the dmg for your Mac, open it and drag S3 Code into Applications.",
  ].join("\n");
  const create = run(
    "gh",
    [
      "release",
      "create",
      tag,
      "--repo",
      input.repo,
      "--target",
      input.commitSha,
      "--title",
      `S3 Code ${input.version}`,
      "--notes",
      notes,
      ...(nightly ? ["--prerelease"] : ["--latest"]),
      ...files,
    ],
    input.checkoutDir,
    input.env,
  );
  if (!create.ok) {
    throw new Error(`Creating release ${tag} on ${input.repo} failed: ${create.stderr.trim()}`);
  }
  return { published: true, message: `Published ${tag} to ${input.repo}.` };
}

function parseArgs(argv: ReadonlyArray<string>): PublishS3ReleaseInput {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (!name?.startsWith("--") || value === undefined) {
      throw new Error(`Unexpected argument: ${name ?? ""}`);
    }
    values.set(name.slice(2), value);
  }
  const required = (name: string) => {
    const value = values.get(name)?.trim();
    if (!value) throw new Error(`Missing --${name}.`);
    return value;
  };
  const checkoutDir = NodePath.resolve(
    values.get("checkout-dir")?.trim() || NodePath.resolve(import.meta.dirname, "../.."),
  );
  const commit = values.get("commit")?.trim() || "HEAD";
  const commitSha = run("git", ["rev-parse", "--verify", `${commit}^{commit}`], checkoutDir);
  if (!commitSha.ok) throw new Error(`Unknown commit: ${commit}`);
  return {
    repo: required("repo"),
    version: required("version"),
    outputDir: NodePath.resolve(required("output-dir")),
    checkoutDir,
    commitSha: commitSha.stdout.trim(),
    upstreamTag: values.get("upstream-tag")?.trim() || null,
  };
}

if (import.meta.main) {
  try {
    console.log(publishS3Release(parseArgs(process.argv.slice(2))).message);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
