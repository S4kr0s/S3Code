#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/extends-native-error, effecttsgo/global-date, t3code/no-global-process-runtime -- One-shot Node script invoked by S3SourceUpdater; imports no Effect.
// Merges a target upstream T3 Code release tag (nightly or stable) with S3 Code's fork commits
// in an isolated worktree, runs S3 checks and tests, builds and signs `S3 Code.app` with
// `s3-update.json`, stages it for atomic swap, and safely advances `s3/main` (and `voice-chat`
// when clean). With --publish-repo it builds a signed, notarized release instead and publishes
// it on GitHub before staging the local copy; notarization uses --notary-profile or, without it,
// electron-builder's APPLE_ID environment. --no-stage (the release workflow) only publishes,
// and --skip-older exits quietly for a tag older than the one already merged.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  UPDATE_LOCK_FILE,
  AGENT_CONTEXT_BUDGET_FILE,
  appendS3CatalogKeys,
  mergeAgentContextBudget,
  isGeneratedFile,
  isTranslationCatalog,
} from "../../apps/server/src/s3update/nightly.ts";
import { publishS3Release } from "./publish-s3-release.ts";

const PROGRESS_PREFIX = "S3_UPDATE_PROGRESS ";
const STAGED_PREFIX = "S3_UPDATE_STAGED ";
const ERROR_PREFIX = "S3_UPDATE_ERROR ";
const FAILURE_TAIL_LINES = 80;
const RELEASE_TAG_PATTERN = /^v(\d+\.\d+\.\d+(?:-nightly\.\d{8}\.\d+)?)$/;

class Failure extends Error {}

interface Options {
  readonly tag: string;
  readonly version: string;
  readonly stageDir: string;
  readonly logFile: string | null;
  readonly checkoutDir: string;
  readonly upstreamRemote: string;
  readonly upstreamRepo: string;
  readonly workBranch: string;
  readonly releaseBranch: string;
  readonly publishRepo: string | null;
  readonly notaryProfile: string | null;
  readonly dryRun: boolean;
  readonly stage: boolean;
  readonly skipOlder: boolean;
}

function parseArgs(argv: ReadonlyArray<string>): Options {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--dry-run" || arg === "--no-stage" || arg === "--skip-older") {
      flags.add(arg);
      continue;
    }
    if (!arg.startsWith("--") || index + 1 >= argv.length) {
      throw new Failure(`Unexpected argument: ${arg}`);
    }
    values.set(arg.slice(2), argv[index + 1]!);
    index += 1;
  }

  const tag = values.get("tag")?.trim() ?? "";
  const match = RELEASE_TAG_PATTERN.exec(tag);
  if (!match?.[1]) {
    throw new Failure(`Invalid or missing --tag value: "${tag}".`);
  }
  const stage = !flags.has("--no-stage");
  const stageDir = values.get("stage-dir")?.trim() ?? "";
  if (stage && stageDir.length === 0) {
    throw new Failure("Missing required --stage-dir argument.");
  }
  const publishRepo = values.get("publish-repo")?.trim() || null;
  if (!stage && publishRepo === null) {
    throw new Failure("--no-stage needs --publish-repo.");
  }

  return {
    tag,
    version: match[1],
    stageDir: NodePath.resolve(stageDir),
    logFile: values.get("log-file")?.trim()
      ? NodePath.resolve(values.get("log-file")!.trim())
      : null,
    checkoutDir: NodePath.resolve(
      values.get("checkout-dir")?.trim() || NodePath.resolve(import.meta.dirname, "../.."),
    ),
    upstreamRemote: values.get("upstream-remote")?.trim() || "upstream",
    upstreamRepo: values.get("upstream-repo")?.trim() || "pingdotgg/t3code",
    workBranch: values.get("work-branch")?.trim() || "voice-chat",
    releaseBranch: values.get("release-branch")?.trim() || "s3/main",
    publishRepo,
    notaryProfile: values.get("notary-profile")?.trim() || null,
    dryRun: flags.has("--dry-run"),
    stage,
    skipOlder: flags.has("--skip-older"),
  };
}

const childEnv: Record<string, string> = {};
for (const [name, value] of Object.entries(process.env)) {
  if (value === undefined) continue;
  if (
    name.startsWith("T3CODE_") ||
    name.startsWith("ELECTRON_") ||
    name === "GITHUB_REPOSITORY" ||
    name === "NODE_OPTIONS"
  ) {
    continue;
  }
  childEnv[name] = value;
}
const pathParts = (childEnv.PATH ?? "").split(":").filter(Boolean);
for (const dir of [
  NodePath.dirname(process.execPath),
  "/opt/homebrew/opt/rustup/bin",
  "/opt/homebrew/bin",
  "/usr/local/bin",
]) {
  if (!pathParts.includes(dir)) pathParts.unshift(dir);
}
childEnv.PATH = pathParts.join(":");

let activeLogFile: string | null = null;

function say(line: string) {
  console.log(line);
  if (activeLogFile !== null) {
    NodeFS.appendFileSync(activeLogFile, `${line}\n`);
  }
}

function progress(percent: number, label: string) {
  say(`${PROGRESS_PREFIX}${Math.round(percent)} ${label}`);
}

function run(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  extraEnv: Record<string, string> = {},
) {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd,
    env: { ...childEnv, ...extraEnv },
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? "",
    output: `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? `\n${result.error.message}` : ""}`,
  };
}

function printTail(output: string) {
  const lines = output.trimEnd().split("\n");
  for (const line of lines.slice(-FAILURE_TAIL_LINES)) say(`    ${line}`);
}

function git(cwd: string, ...args: string[]): string {
  const result = run("git", args, cwd);
  if (!result.ok) {
    printTail(result.output);
    throw new Failure(`git ${args.join(" ")} failed.`);
  }
  return result.stdout.trim();
}

function step(
  label: string,
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  extraEnv: Record<string, string> = {},
) {
  say(`==> ${label}`);
  const result = run(command, args, cwd, extraEnv);
  if (!result.ok) {
    printTail(result.output);
    throw new Failure(`${label} failed.`);
  }
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireLock(gitDir: string) {
  const lock = NodePath.join(gitDir, UPDATE_LOCK_FILE);
  const holder = NodeFS.existsSync(lock) ? Number(NodeFS.readFileSync(lock, "utf8").trim()) : NaN;
  if (Number.isInteger(holder) && holder > 0 && holder !== process.pid && isAlive(holder)) {
    throw new Failure(`Another S3 Code update is already running (pid ${holder}).`);
  }
  NodeFS.writeFileSync(lock, `${process.pid}\n`);
  process.on("exit", () => {
    if (
      NodeFS.existsSync(lock) &&
      NodeFS.readFileSync(lock, "utf8").trim() === String(process.pid)
    ) {
      NodeFS.rmSync(lock, { force: true });
    }
  });
}

function refExists(repo: string, ref: string): boolean {
  return run("git", ["show-ref", "--verify", "--quiet", ref], repo).ok;
}

function removeWorktreeAndBranch(repo: string, worktree: string, branch: string | null) {
  if (NodeFS.existsSync(worktree)) {
    if (NodeFS.existsSync(NodePath.join(worktree, ".git"))) {
      run("git", ["merge", "--abort"], worktree);
      run("git", ["worktree", "remove", "--force", worktree], repo);
    }
    NodeFS.rmSync(worktree, { recursive: true, force: true });
  }
  run("git", ["worktree", "prune"], repo);
  if (branch !== null && refExists(repo, `refs/heads/${branch}`)) {
    run("git", ["branch", "-D", branch], repo);
  }
}

const ROUTE_TREE_FILE = "apps/web/src/routeTree.gen.ts";

function resolveConflicts(worktree: string): {
  readonly remaining: string[];
  readonly regenerateRouteTree: boolean;
} {
  const conflicted = git(worktree, "diff", "--name-only", "--diff-filter=U")
    .split("\n")
    .filter(Boolean);
  const unresolved = new Set(git(worktree, "rerere", "remaining").split("\n").filter(Boolean));
  const remaining: string[] = [];
  let regenerateRouteTree = false;

  for (const file of conflicted) {
    if (isTranslationCatalog(file)) {
      const base = run("git", ["show", `:1:${file}`], worktree);
      const ours = run("git", ["show", `:2:${file}`], worktree);
      const theirs = run("git", ["show", `:3:${file}`], worktree);
      if (!ours.ok || !theirs.ok) {
        remaining.push(file);
        continue;
      }
      try {
        const merged = appendS3CatalogKeys({
          base: base.ok ? base.stdout : null,
          ours: ours.stdout,
          theirs: theirs.stdout,
        });
        NodeFS.writeFileSync(NodePath.join(worktree, file), merged.text);
        git(worktree, "add", "--", file);
        say(`    ${file}: took upstream + ${merged.added.length} S3 keys`);
      } catch {
        remaining.push(file);
      }
    } else if (file === AGENT_CONTEXT_BUDGET_FILE) {
      const [base, ours, theirs] = [1, 2, 3].map((n) =>
        run("git", ["show", `:${n}:${file}`], worktree),
      );
      if (!base?.ok || !ours?.ok || !theirs?.ok) {
        remaining.push(file);
        continue;
      }
      NodeFS.writeFileSync(
        NodePath.join(worktree, file),
        mergeAgentContextBudget({ base: base.stdout, ours: ours.stdout, theirs: theirs.stdout }),
      );
      git(worktree, "add", "--", file);
      say(`    ${file}: took upstream + S3's budget growth`);
    } else if (file === ROUTE_TREE_FILE) {
      git(worktree, "checkout", "--theirs", "--", file);
      git(worktree, "add", "--", file);
      regenerateRouteTree = true;
      say(`    ${file}: queued for TanStack Router regeneration`);
    } else if (isGeneratedFile(file)) {
      git(worktree, "checkout", "--theirs", "--", file);
      git(worktree, "add", "--", file);
      say(`    ${file}: took upstream (generated)`);
    } else if (
      !unresolved.has(file) &&
      !/^(<<<<<<<|>>>>>>>) /m.test(NodeFS.readFileSync(NodePath.join(worktree, file), "utf8"))
    ) {
      git(worktree, "add", "--", file);
      say(`    ${file}: resolved by rerere`);
    } else {
      remaining.push(file);
    }
  }
  return { remaining, regenerateRouteTree };
}

function compareReleaseTags(leftTag: string, rightTag: string): number {
  const parse = (tag: string) => {
    const clean = tag.startsWith("v") ? tag.slice(1) : tag;
    const [core, prerelease] = clean.split("-", 2);
    const [major = 0, minor = 0, patch = 0] = (core ?? "").split(".").map(Number);
    const nightly = prerelease ? /^nightly\.(\d{8})\.(\d+)$/.exec(prerelease) : null;
    return {
      major,
      minor,
      patch,
      isStable: prerelease === undefined,
      day: nightly ? Number(nightly[1]) : 0,
      build: nightly ? Number(nightly[2]) : 0,
    };
  };
  const a = parse(leftTag);
  const b = parse(rightTag);
  for (const diff of [
    a.major - b.major,
    a.minor - b.minor,
    a.patch - b.patch,
    Number(a.isStable) - Number(b.isStable),
    a.day - b.day,
    a.build - b.build,
  ]) {
    if (diff !== 0) return diff;
  }
  return 0;
}

function newestUpstreamTagAt(repo: string, ref: string): string | null {
  const merged = run("git", ["tag", "--merged", ref, "--list", "v*"], repo);
  if (!merged.ok) return null;
  let best: string | null = null;
  for (const raw of merged.stdout.split("\n")) {
    const tag = raw.trim();
    if (!RELEASE_TAG_PATTERN.test(tag)) continue;
    if (best === null || compareReleaseTags(tag, best) > 0) best = tag;
  }
  return best;
}

function resolveBaseBranch(options: Options): string {
  const hasRelease = refExists(options.checkoutDir, `refs/heads/${options.releaseBranch}`);
  const hasWork = refExists(options.checkoutDir, `refs/heads/${options.workBranch}`);
  if (hasRelease && hasWork) {
    if (
      run(
        "git",
        ["merge-base", "--is-ancestor", options.releaseBranch, options.workBranch],
        options.checkoutDir,
      ).ok
    ) {
      return options.workBranch;
    }
    return options.releaseBranch;
  }
  if (hasRelease) return options.releaseBranch;
  if (hasWork) return options.workBranch;
  return "HEAD";
}

function resolveSigningIdentity(cwd: string): string {
  const configured = process.env.S3_CODESIGN_IDENTITY?.trim();
  if (configured) return configured;
  const identities = run("security", ["find-identity", "-v", "-p", "codesigning"], cwd);
  if (identities.ok) {
    for (const prefix of ["Developer ID Application:", "Apple Development:"]) {
      for (const line of identities.stdout.split("\n")) {
        const match = /"([^"]+)"/.exec(line);
        if (match?.[1]?.startsWith(prefix)) return match[1];
      }
    }
  }
  return "-";
}

function signAppBundle(builtApp: string, cwd: string) {
  const identity = resolveSigningIdentity(cwd);
  say(`==> Code-signing S3 Code.app (${identity === "-" ? "ad-hoc" : identity})`);
  const signed = run("codesign", ["--force", "--deep", "--sign", identity, builtApp], cwd);
  if (!signed.ok) {
    // Offline builds cannot contact Apple's timestamp server; retry without timestamping.
    const offline = run(
      "codesign",
      ["--force", "--deep", "--timestamp=none", "--sign", identity, builtApp],
      cwd,
    );
    if (!offline.ok) {
      printTail(offline.output);
      throw new Failure("Code-signing S3 Code.app failed.");
    }
  }
  step("Verifying signature", "codesign", ["--verify", "--deep", "--strict", builtApp], cwd);
}

function findBuiltApp(outputDir: string): string | null {
  const direct = NodePath.join(outputDir, "S3 Code.app");
  if (NodeFS.existsSync(NodePath.join(direct, "Contents", "Info.plist"))) return direct;
  if (!NodeFS.existsSync(outputDir)) return null;
  for (const entry of NodeFS.readdirSync(outputDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const nested = NodePath.join(outputDir, entry.name, "S3 Code.app");
    if (NodeFS.existsSync(NodePath.join(nested, "Contents", "Info.plist"))) return nested;
  }
  return null;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.logFile !== null) {
    NodeFS.mkdirSync(NodePath.dirname(options.logFile), { recursive: true });
    NodeFS.writeFileSync(options.logFile, "");
    activeLogFile = options.logFile;
  }

  const gitDir = NodePath.resolve(
    options.checkoutDir,
    git(options.checkoutDir, "rev-parse", "--git-common-dir"),
  );
  if (!options.dryRun) acquireLock(gitDir);

  progress(5, `Fetching ${options.tag} from ${options.upstreamRemote}`);
  const tagFetch = run(
    "git",
    [
      "fetch",
      "--quiet",
      "--no-filter",
      options.upstreamRemote,
      `refs/tags/${options.tag}:refs/tags/${options.tag}`,
    ],
    options.checkoutDir,
  );
  if (!tagFetch.ok) {
    git(options.checkoutDir, "fetch", "--quiet", "--no-filter", options.upstreamRemote, "--tags");
  }
  if (!refExists(options.checkoutDir, `refs/tags/${options.tag}`)) {
    throw new Failure(`Upstream tag ${options.tag} was not found on ${options.upstreamRemote}.`);
  }

  const baseBranch = resolveBaseBranch(options);
  const alreadyAncestor = run(
    "git",
    ["merge-base", "--is-ancestor", options.tag, baseBranch],
    options.checkoutDir,
  ).ok;
  const currentUpstreamTag = newestUpstreamTagAt(options.checkoutDir, baseBranch);
  let needsMerge = !alreadyAncestor;

  if (alreadyAncestor) {
    if (currentUpstreamTag !== null && compareReleaseTags(currentUpstreamTag, options.tag) > 0) {
      if (options.skipOlder) {
        say(`==> ${options.tag} is older than ${currentUpstreamTag}; nothing to build`);
        return;
      }
      throw new Failure(
        `${options.tag} is older than ${currentUpstreamTag} already merged into ${baseBranch}. Wait for a newer release on that track.`,
      );
    }
    say(`==> ${options.tag} is already merged into ${baseBranch}; building from ${baseBranch}`);
    needsMerge = false;
  }

  const worktree = NodePath.resolve(
    options.checkoutDir,
    "..",
    ".worktrees",
    NodePath.basename(options.checkoutDir),
    `prepare-${options.tag}`,
  );
  const integrationBranch = needsMerge ? `integrate/${options.tag}` : null;

  if (options.dryRun) {
    say(`Dry run for ${options.tag} (${options.version}):`);
    say(`  baseBranch: ${baseBranch} (needsMerge=${needsMerge})`);
    say(`  worktree: ${worktree}`);
    say(`  stageDir: ${options.stageDir}`);
    return;
  }

  removeWorktreeAndBranch(options.checkoutDir, worktree, integrationBranch);
  NodeFS.mkdirSync(NodePath.dirname(worktree), { recursive: true });

  progress(15, `Preparing isolated worktree from ${baseBranch}`);
  if (integrationBranch !== null) {
    git(
      options.checkoutDir,
      "worktree",
      "add",
      "--quiet",
      "-b",
      integrationBranch,
      worktree,
      baseBranch,
    );
  } else {
    git(options.checkoutDir, "worktree", "add", "--quiet", "--detach", worktree, baseBranch);
  }

  let commitSha: string;
  let regenerateRouteTree = false;
  try {
    if (needsMerge) {
      progress(20, `Merging ${options.tag} with S3 Code changes`);
      const merge = run("git", ["merge", "--no-ff", "--no-commit", options.tag], worktree);
      if (!merge.ok) {
        const resolved = resolveConflicts(worktree);
        regenerateRouteTree = resolved.regenerateRouteTree;
        if (resolved.remaining.length > 0) {
          say("Conflicts that need manual resolution:");
          for (const file of resolved.remaining) say(`    ${file}`);
          const logHint = options.logFile ? ` (log: ${options.logFile})` : "";
          throw new Failure(
            `Merge conflicts in ${resolved.remaining.join(", ")}. Resolve in ${options.checkoutDir} and retry${logHint}.`,
          );
        }
      }
      if (!run("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], worktree).ok) {
        printTail(merge.output);
        throw new Failure(`Merge of ${options.tag} did not start cleanly.`);
      }
    }

    progress(35, "Installing dependencies");
    step("pnpm install", "corepack", ["pnpm", "install", "--prefer-offline"], worktree);
    if (regenerateRouteTree) {
      step(
        "Regenerating TanStack route tree",
        "corepack",
        ["pnpm", "--dir", "apps/web", "exec", "vp", "build"],
        worktree,
      );
      git(worktree, "add", "--", ROUTE_TREE_FILE);
    }

    progress(50, "Running S3 Code checks and tests");
    const checkTargets = [
      "apps/web/src/voiceChat",
      "apps/server/src/voiceChat",
      "apps/web/src/groupChat",
      "apps/server/src/groupChat",
      "packages/contracts/src/groupChat.ts",
      "apps/desktop/src/updates/s3UpdateConfig.ts",
      "apps/desktop/src/updates/S3SourceUpdater.ts",
    ].filter((relative) => NodeFS.existsSync(NodePath.join(worktree, relative)));
    if (checkTargets.length > 0) {
      step(
        "Checking S3 modules",
        "corepack",
        ["pnpm", "exec", "vp", "run", "check", ...checkTargets],
        worktree,
      );
    }
    for (const app of ["apps/web", "apps/server"]) {
      if (NodeFS.existsSync(NodePath.join(worktree, app, "src/voiceChat"))) {
        step(
          `Testing ${app} voice chat`,
          "corepack",
          ["pnpm", "exec", "vp", "test", "run", "src/voiceChat"],
          NodePath.join(worktree, app),
        );
      }
    }
    if (NodeFS.existsSync(NodePath.join(worktree, "apps/server/src/groupChat"))) {
      step(
        "Testing apps/server group chat",
        "corepack",
        ["pnpm", "exec", "vp", "test", "run", "src/groupChat"],
        NodePath.join(worktree, "apps/server"),
      );
    }
    const desktopTests = [
      "src/updates/s3UpdateConfig.test.ts",
      "src/updates/S3SourceUpdater.test.ts",
    ].filter((relative) => NodeFS.existsSync(NodePath.join(worktree, "apps/desktop", relative)));
    if (desktopTests.length > 0) {
      step(
        "Testing S3 desktop updater",
        "corepack",
        ["pnpm", "exec", "vp", "test", "run", ...desktopTests],
        NodePath.join(worktree, "apps/desktop"),
      );
    }
    step("i18n:check", "corepack", ["pnpm", "exec", "vp", "run", "i18n:check"], worktree);

    if (needsMerge) {
      progress(65, "Committing merged S3 Code tree");
      git(worktree, "commit", "--quiet", "--no-edit", "--no-verify");
    }
    commitSha = git(worktree, "rev-parse", "HEAD");

    progress(70, `Building S3 Code ${options.version}`);
    const buildOutputDir = NodePath.join(worktree, "release", "s3-update");
    NodeFS.rmSync(buildOutputDir, { recursive: true, force: true });
    const arch = process.arch === "x64" ? "x64" : "arm64";
    const publish =
      options.publishRepo !== null
        ? { repo: options.publishRepo, notaryProfile: options.notaryProfile }
        : null;
    step(
      publish ? "Building signed, notarized S3 Code release" : "Building S3 Code.app",
      "corepack",
      [
        "pnpm",
        "exec",
        "node",
        "scripts/build-desktop-artifact.ts",
        "--platform",
        "mac",
        "--target",
        publish ? "dmg" : "dir",
        ...(publish ? ["--signed"] : []),
        "--arch",
        arch,
        "--build-version",
        options.version,
        "--output-dir",
        buildOutputDir,
      ],
      worktree,
      publish
        ? {
            T3CODE_DESKTOP_UPDATE_REPOSITORY: publish.repo,
            ...(publish.notaryProfile ? { APPLE_KEYCHAIN_PROFILE: publish.notaryProfile } : {}),
            // Keeps the builder's home directory out of the published Rust binaries.
            RUSTFLAGS: `--remap-path-prefix=${NodeOS.homedir()}=~`,
          }
        : {},
    );

    if (publish) {
      const zip = NodeFS.readdirSync(buildOutputDir).find((name) => name.endsWith(".zip"));
      if (zip === undefined) throw new Failure(`No release zip found under ${buildOutputDir}.`);
      step(
        "Unpacking release app",
        "ditto",
        ["-x", "-k", NodePath.join(buildOutputDir, zip), NodePath.join(buildOutputDir, "local")],
        worktree,
      );
    }
    const builtApp = findBuiltApp(
      publish ? NodePath.join(buildOutputDir, "local") : buildOutputDir,
    );
    if (builtApp === null) {
      throw new Failure(`No S3 Code.app found under ${buildOutputDir}.`);
    }
    const resourcesDir = NodePath.join(builtApp, "Contents", "Resources");

    if (publish) {
      step("Checking notarization", "xcrun", ["stapler", "validate", builtApp], worktree);
      step("Checking Gatekeeper", "spctl", ["-a", "-vv", builtApp], worktree);
      progress(85, `Publishing S3 Code ${options.version} on GitHub`);
      try {
        say(
          publishS3Release({
            repo: publish.repo,
            version: options.version,
            outputDir: buildOutputDir,
            checkoutDir: options.checkoutDir,
            commitSha,
            upstreamTag: options.tag,
            env: childEnv,
          }).message,
        );
      } catch (error) {
        if (!options.stage) throw error;
        // The local update still installs; the build is discarded with the worktree.
        say(`Warning: ${error instanceof Error ? error.message : String(error)}`);
        say(
          "Publish it again with s3code/scripts/install-s3-app.sh --publish-repo … --notary-profile ….",
        );
      }
    }

    if (!options.stage) {
      removeWorktreeAndBranch(options.checkoutDir, worktree, integrationBranch);
      progress(100, `S3 Code ${options.version} is published`);
      return;
    }

    progress(90, "Writing S3 update manifest and signing bundle");
    NodeFS.writeFileSync(
      NodePath.join(resourcesDir, "s3-update.json"),
      `${JSON.stringify(
        {
          checkoutDir: options.checkoutDir,
          upstreamRepo: options.upstreamRepo,
          upstreamRemote: options.upstreamRemote,
          workBranch: options.workBranch,
          releaseBranch: options.releaseBranch,
          currentTag: options.tag,
          currentCommit: commitSha,
          ...(publish?.notaryProfile
            ? { publishRepo: publish.repo, notaryProfile: publish.notaryProfile }
            : {}),
        },
        null,
        2,
      )}\n`,
    );

    signAppBundle(builtApp, worktree);

    progress(95, "Staging S3 Code.app for install");
    const stagedAppPath = NodePath.join(options.stageDir, "S3 Code.app");
    NodeFS.rmSync(options.stageDir, { recursive: true, force: true });
    NodeFS.mkdirSync(options.stageDir, { recursive: true });
    step("Staging app bundle", "ditto", [builtApp, stagedAppPath], worktree);
    NodeFS.writeFileSync(
      NodePath.join(options.stageDir, "metadata.json"),
      `${JSON.stringify(
        {
          version: options.version,
          tag: options.tag,
          commitSha,
          builtAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
    );

    removeWorktreeAndBranch(options.checkoutDir, worktree, null);

    if (needsMerge) {
      const checkedOutBranch = run(
        "git",
        ["rev-parse", "--abbrev-ref", "HEAD"],
        options.checkoutDir,
      ).stdout.trim();
      const checkoutClean =
        run(
          "git",
          ["status", "--porcelain", "--untracked-files=no"],
          options.checkoutDir,
        ).stdout.trim() === "";

      if (checkedOutBranch === options.releaseBranch) {
        if (checkoutClean) {
          git(options.checkoutDir, "merge", "--quiet", "--ff-only", commitSha);
        }
      } else {
        git(options.checkoutDir, "branch", "-f", options.releaseBranch, commitSha);
      }

      if (
        checkedOutBranch === options.workBranch &&
        checkoutClean &&
        run(
          "git",
          ["merge-base", "--is-ancestor", options.workBranch, commitSha],
          options.checkoutDir,
        ).ok
      ) {
        git(options.checkoutDir, "merge", "--quiet", "--ff-only", commitSha);
      }
      if (
        integrationBranch !== null &&
        refExists(options.checkoutDir, `refs/heads/${integrationBranch}`)
      ) {
        run("git", ["branch", "-D", integrationBranch], options.checkoutDir);
      }
    }

    progress(100, `S3 Code ${options.version} is ready to install`);
    say(`${STAGED_PREFIX}${stagedAppPath}`);
  } catch (error) {
    removeWorktreeAndBranch(options.checkoutDir, worktree, integrationBranch);
    throw error;
  }
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  say(`${ERROR_PREFIX}${message}`);
  process.exit(1);
}
