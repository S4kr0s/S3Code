#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/extends-native-error -- A one-shot maintainer script run with plain Node; it imports no Effect.
// Merges the newest upstream T3 Code nightly into `voice-chat` on an isolated integration
// worktree, checks it, then fast-forwards the checkout and `s3/main`. Takes no arguments.
// S3_UPDATE_DRY_RUN=1 stops after choosing the nightly and prints the plan.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  RESULT_PREFIX,
  UPDATE_LOCK_FILE,
  UPDATE_LOG_FILE,
  AGENT_CONTEXT_BUDGET_FILE,
  appendS3CatalogKeys,
  mergeAgentContextBudget,
  isGeneratedFile,
  isTranslationCatalog,
  newestNightlyTag,
  type UpdateRunResult,
} from "../../apps/server/src/s3update/nightly.ts";

const WORK_BRANCH = "voice-chat";
const RELEASE_BRANCH = "s3/main";
const UPSTREAM_REMOTE = "upstream";
const FAILURE_TAIL_LINES = 80;

const repo = NodePath.resolve(import.meta.dirname, "../..");
const dryRun = process.env.S3_UPDATE_DRY_RUN === "1";

class Failure extends Error {}

// The server that starts this script runs inside Electron or a dev runner; their variables
// must not leak into pnpm, vp, or the tests.
const childEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !name.startsWith("T3CODE_") && !name.startsWith("ELECTRON_"),
  ),
);

let logFile: string | null = null;

function say(line: string) {
  console.log(line);
  if (logFile !== null) NodeFS.appendFileSync(logFile, `${line}\n`);
}

function run(command: string, args: ReadonlyArray<string>, cwd: string) {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd,
    env: childEnv,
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

function git(cwd: string, ...args: string[]): string {
  const result = run("git", args, cwd);
  if (!result.ok) {
    printTail(result.output);
    throw new Failure(`git ${args.join(" ")} failed.`);
  }
  return result.stdout.trim();
}

function printTail(output: string) {
  const lines = output.trimEnd().split("\n");
  for (const line of lines.slice(-FAILURE_TAIL_LINES)) say(`    ${line}`);
}

function step(label: string, command: string, args: ReadonlyArray<string>, cwd: string) {
  say(`==> ${label}`);
  const result = run(command, args, cwd);
  if (!result.ok) {
    printTail(result.output);
    throw new Failure(`${label} failed.`);
  }
}

function finish(result: UpdateRunResult, code: number): never {
  say(`${RESULT_PREFIX}${result}`);
  process.exit(code);
}

function acquireLock(gitDir: string) {
  const lock = NodePath.join(gitDir, UPDATE_LOCK_FILE);
  const holder = NodeFS.existsSync(lock) ? Number(NodeFS.readFileSync(lock, "utf8").trim()) : NaN;
  if (Number.isInteger(holder) && holder > 0 && holder !== process.pid && isAlive(holder)) {
    console.error(`Another update is running (process ${holder}).`);
    process.exit(1);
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
  logFile = NodePath.join(gitDir, UPDATE_LOG_FILE);
  NodeFS.writeFileSync(logFile, "");
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function branchExists(name: string) {
  return run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${name}`], repo).ok;
}

function removeIntegration(worktree: string, branch: string) {
  if (NodeFS.existsSync(worktree)) {
    if (NodeFS.existsSync(NodePath.join(worktree, ".git"))) {
      run("git", ["merge", "--abort"], worktree);
      run("git", ["worktree", "remove", "--force", worktree], repo);
    }
    NodeFS.rmSync(worktree, { recursive: true, force: true });
  }
  run("git", ["worktree", "prune"], repo);
  if (branchExists(branch)) run("git", ["branch", "-D", branch], repo);
}

/** Resolves catalog and generated-file conflicts; returns the conflicts left for a person. */
function resolveConflicts(worktree: string): string[] {
  const conflicted = git(worktree, "diff", "--name-only", "--diff-filter=U")
    .split("\n")
    .filter(Boolean);
  // rerere may already have replayed an earlier resolution; it lists only what it could not.
  const unresolved = new Set(git(worktree, "rerere", "remaining").split("\n").filter(Boolean));
  const remaining: string[] = [];
  for (const file of conflicted) {
    if (isTranslationCatalog(file)) {
      const stage = (n: number) => {
        const result = run("git", ["show", `:${n}:${file}`], worktree);
        return result.ok ? result.stdout : null;
      };
      const ours = stage(2);
      const theirs = stage(3);
      if (ours === null || theirs === null) {
        remaining.push(file);
        continue;
      }
      const { text, added } = appendS3CatalogKeys({ base: stage(1), ours, theirs });
      NodeFS.writeFileSync(NodePath.join(worktree, file), text);
      git(worktree, "add", "--", file);
      say(`    ${file}: took upstream, re-added ${added.length} S3 keys`);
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
  return remaining;
}

function main() {
  if (process.argv.length > 2) {
    console.error("update-to-nightly takes no arguments.");
    process.exit(2);
  }
  const gitDir = NodePath.resolve(repo, git(repo, "rev-parse", "--git-common-dir"));
  if (!dryRun) acquireLock(gitDir);

  const branch = git(repo, "rev-parse", "--abbrev-ref", "HEAD");
  const refuse = (message: string) => {
    if (!dryRun) throw new Failure(message);
    say(`Warning: ${message}`);
  };
  if (branch !== WORK_BRANCH) refuse(`The checkout is on "${branch}", not "${WORK_BRANCH}".`);
  const dirty = git(repo, "status", "--porcelain", "--untracked-files=no");
  if (dirty !== "") {
    say(dirty);
    refuse("The checkout has uncommitted changes. Commit or stash them first.");
  }

  say(`==> Fetching tags from ${UPSTREAM_REMOTE}`);
  git(repo, "fetch", "--quiet", UPSTREAM_REMOTE, "--tags");
  const tag = newestNightlyTag(git(repo, "tag", "--list", "v*-nightly.*").split("\n"));
  if (tag === null) throw new Failure("No nightly tag found.");
  const current =
    run(
      "git",
      ["describe", "--tags", "--match", "v*-nightly.*", "--abbrev=0", "HEAD"],
      repo,
    ).stdout.trim() || "(none)";
  say(`    current base: ${current}`);
  say(`    newest nightly: ${tag}`);
  if (run("git", ["merge-base", "--is-ancestor", tag, "HEAD"], repo).ok) {
    say(`Already up to date with ${tag}.`);
    finish("up-to-date", 0);
  }

  const worktree = NodePath.resolve(
    repo,
    "..",
    ".worktrees",
    NodePath.basename(repo),
    `update-${tag}`,
  );
  const integration = `integrate/${tag}`;
  if (dryRun) {
    say("Dry run. Would:");
    say(`    create ${worktree} on ${integration} from ${WORK_BRANCH}`);
    say(`    git merge --no-ff ${tag} (catalogs and generated files resolved automatically)`);
    say("    pnpm install, voice chat checks and tests, i18n:check");
    say(`    fast-forward ${WORK_BRANCH} and ${RELEASE_BRANCH}, pnpm install in ${repo}`);
    return;
  }

  removeIntegration(worktree, integration);
  say(`==> Creating ${worktree}`);
  NodeFS.mkdirSync(NodePath.dirname(worktree), { recursive: true });
  git(repo, "worktree", "add", "--quiet", "-b", integration, worktree, WORK_BRANCH);
  try {
    say(`==> Merging ${tag}`);
    const merge = run("git", ["merge", "--no-ff", "--no-commit", tag], worktree);
    if (!merge.ok) {
      const remaining = resolveConflicts(worktree);
      if (remaining.length > 0) {
        say("Conflicts that need a person:");
        for (const file of remaining) say(`    ${file}`);
        throw new Failure("The merge has conflicts the script cannot resolve.");
      }
    }
    if (!run("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], worktree).ok) {
      printTail(merge.output);
      throw new Failure("The merge did not start.");
    }
    const pnpm = ["pnpm"];
    step("pnpm install", "corepack", [...pnpm, "install"], worktree);
    step(
      "Checking voice chat",
      "corepack",
      [
        ...pnpm,
        "exec",
        "vp",
        "run",
        "check",
        "apps/web/src/voiceChat",
        "apps/server/src/voiceChat",
      ],
      worktree,
    );
    for (const app of ["apps/web", "apps/server"]) {
      step(
        `Testing ${app} voice chat`,
        "corepack",
        [...pnpm, "exec", "vp", "test", "run", "src/voiceChat"],
        NodePath.join(worktree, app),
      );
    }
    step("i18n:check", "corepack", [...pnpm, "exec", "vp", "run", "i18n:check"], worktree);
    say("==> Committing the merge");
    // The pre-commit hook would lint every upstream file in the merge; the checks above stand in.
    git(worktree, "commit", "--quiet", "--no-edit", "--no-verify");
  } catch (error) {
    say("==> Cleaning up");
    removeIntegration(worktree, integration);
    throw error;
  }

  run("git", ["worktree", "remove", "--force", worktree], repo);
  say(`==> Fast-forwarding ${WORK_BRANCH} and ${RELEASE_BRANCH}`);
  git(repo, "merge", "--quiet", "--ff-only", integration);
  git(repo, "branch", "-f", RELEASE_BRANCH, WORK_BRANCH);
  git(repo, "branch", "-D", integration);
  step("pnpm install", "corepack", ["pnpm", "install"], repo);
  say(`Updated to ${tag}. Restart S3 Code to load it.`);
  finish("updated", 0);
}

try {
  main();
} catch (error) {
  say(error instanceof Failure ? error.message : String(error));
  finish("failed", 1);
}
