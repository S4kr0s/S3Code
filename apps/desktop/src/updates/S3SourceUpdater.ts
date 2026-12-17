// oxlint-disable-next-line effecttsgo/node-builtin-import -- The app swapper must outlive Electron exiting; Effect's scoped spawn kills children on scope exit.
import * as NodeChildProcess from "node:child_process";

import type { DesktopUpdateChannel } from "@t3tools/contracts";
import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import {
  decodeS3StagedMetadataJson,
  decodeS3UpdateConfigJson,
  GitHubReleaseListSchema,
  GitHubReleaseSchema,
  parseGitLsRemoteTags,
  parseS3UpdateScriptLine,
  resolveMacAppBundlePath,
  resolveS3UpdateConfig,
  S3_UPDATE_CONFIG_FILE,
  S3_UPDATE_PREPARE_SCRIPT,
  selectLatestReleaseForChannel,
  type GitHubRelease,
  type ResolvedS3UpdateConfig,
  type SelectedS3UpdateOffer,
} from "./s3UpdateConfig.ts";

const {
  logInfo: logS3UpdaterInfo,
  logWarning: logS3UpdaterWarning,
  logError: logS3UpdaterError,
} = DesktopObservability.makeComponentLogger("s3-source-updater");

const MAX_SQLITE_BACKUPS = 5;
const EXTRA_MACOS_PATHS = [
  "/opt/homebrew/opt/rustup/bin",
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
];

const APP_SWAP_SCRIPT = [
  "set -eu",
  'PID="$1"',
  'TARGET_APP="$2"',
  'STAGED_APP="$3"',
  'STAGED_DIR="$4"',
  'RELAUNCH="$5"',
  'LOG_FILE="$6"',
  'BACKUP_APP="${TARGET_APP}.s3-prev"',
  'exec >>"$LOG_FILE" 2>&1',
  'echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] waiting for pid $PID to exit"',
  "i=0",
  'while kill -0 "$PID" 2>/dev/null; do',
  "  i=$((i + 1))",
  '  if [ "$i" -ge 300 ]; then',
  '    echo "timed out waiting for pid $PID"',
  "    exit 1",
  "  fi",
  "  sleep 0.1",
  "done",
  'if [ ! -d "$STAGED_APP" ]; then',
  '  echo "staged app missing: $STAGED_APP"',
  "  exit 1",
  "fi",
  'rm -rf "$BACKUP_APP"',
  'mv "$TARGET_APP" "$BACKUP_APP"',
  'if ! ditto "$STAGED_APP" "$TARGET_APP"; then',
  '  echo "copy failed; restoring backup"',
  '  rm -rf "$TARGET_APP"',
  '  mv "$BACKUP_APP" "$TARGET_APP"',
  "  exit 1",
  "fi",
  'rm -rf "$BACKUP_APP"',
  'rm -rf "$STAGED_DIR"',
  'echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] swapped $TARGET_APP"',
  'if [ "$RELAUNCH" = "1" ]; then',
  '  open -a "$TARGET_APP"',
  "fi",
].join("\n");

export interface S3AppSwapRequest {
  readonly pid: number;
  readonly targetAppPath: string;
  readonly stagedAppPath: string;
  readonly stagedDir: string;
  readonly relaunch: boolean;
  readonly logFilePath: string;
}

class S3ReleaseFetchError extends Schema.TaggedError<S3ReleaseFetchError>()("S3ReleaseFetchError", {
  source: Schema.Literals(["github", "git"]),
  status: Schema.optionalKey(Schema.Number),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    if (this.source === "github" && this.status !== undefined) {
      return `GitHub releases request returned HTTP ${this.status}.`;
    }
    return `Failed to fetch upstream releases via ${this.source}.`;
  }
}

class S3AppSwapSpawnError extends Schema.TaggedError<S3AppSwapSpawnError>()("S3AppSwapSpawnError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Failed to start the S3 Code app swapper.";
  }
}

export class S3AppSwapSpawner extends Context.Service<
  S3AppSwapSpawner,
  {
    readonly spawnSwap: (request: S3AppSwapRequest) => Effect.Effect<void, S3AppSwapSpawnError>;
  }
>()("@t3tools/desktop/updates/S3SourceUpdater/S3AppSwapSpawner") {}

const defaultSwapSpawner: S3AppSwapSpawner["Service"] = {
  spawnSwap: Effect.fn("S3AppSwapSpawner.spawnSwap")(function* (request) {
    yield* Effect.callback<void, S3AppSwapSpawnError>((resume) => {
      const child = NodeChildProcess.spawn(
        "/bin/sh",
        [
          "-c",
          APP_SWAP_SCRIPT,
          "--",
          String(request.pid),
          request.targetAppPath,
          request.stagedAppPath,
          request.stagedDir,
          request.relaunch ? "1" : "0",
          request.logFilePath,
        ],
        {
          detached: true,
          stdio: "ignore",
        },
      );
      child.once("error", (cause) => resume(Effect.fail(new S3AppSwapSpawnError({ cause }))));
      child.once("spawn", () => {
        child.unref();
        resume(Effect.void);
      });
    });
  }),
};

interface CachedGitHubReleases {
  readonly etag: string | null;
  readonly releases: ReadonlyArray<GitHubRelease>;
}

interface StagedS3Bundle {
  readonly version: string;
  readonly tag: string;
  readonly appPath: string;
  readonly stagedDir: string;
}

function buildSanitizedChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  extraPathEntries: ReadonlyArray<string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (
      key.startsWith("T3CODE_") ||
      key.startsWith("ELECTRON_") ||
      key === "GITHUB_REPOSITORY" ||
      key === "NODE_OPTIONS"
    ) {
      continue;
    }
    result[key] = value;
  }
  const existingParts = (result.PATH ?? "").split(":").filter(Boolean);
  const merged: Array<string> = [];
  for (const entry of [...existingParts, ...extraPathEntries]) {
    if (!merged.includes(entry)) merged.push(entry);
  }
  result.PATH = merged.join(":");
  return result;
}

function normalizeChannel(raw: string): DesktopUpdateChannel {
  return raw === "nightly" ? "nightly" : "latest";
}

function formatBackupTimestamp(now: DateTime.Utc): string {
  return DateTime.formatIso(now).replaceAll(":", "-").replaceAll(".", "-");
}

function toError(cause: unknown, fallback: string): Error {
  if (cause instanceof Error) return cause;
  if (typeof cause === "string" && cause.trim().length > 0) return new Error(cause);
  return new Error(fallback);
}

const decodeGitHubReleaseList = Schema.decodeUnknownEffect(GitHubReleaseListSchema);
const decodeGitHubRelease = Schema.decodeUnknownEffect(GitHubReleaseSchema);

const makeS3SourceUpdater = Effect.fn("S3SourceUpdater.make")(function* (
  config: ResolvedS3UpdateConfig,
) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const httpClient = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const electronApp = yield* ElectronApp.ElectronApp;
  const shellEnvironment = yield* Effect.serviceOption(
    DesktopShellEnvironment.DesktopShellEnvironment,
  );
  const swapSpawner = Option.getOrElse(
    yield* Effect.serviceOption(S3AppSwapSpawner),
    () => defaultSwapSpawner,
  );
  const execPath = yield* HostProcess.ExecutablePath;
  const processId = process.pid;

  const channelRef = yield* Ref.make<DesktopUpdateChannel>(
    environment.defaultDesktopSettings.updateChannel,
  );
  const allowDowngradeRef = yield* Ref.make(false);
  const fullChangelogRef = yield* Ref.make(false);
  const listenersRef = yield* Ref.make<
    ReadonlyMap<string, ReadonlyArray<(...args: Array<unknown>) => void>>
  >(new Map());
  const releaseCacheRef = yield* Ref.make<ReadonlyMap<DesktopUpdateChannel, CachedGitHubReleases>>(
    new Map(),
  );
  const pendingOfferRef = yield* Ref.make<Option.Option<SelectedS3UpdateOffer>>(Option.none());
  const stagedBundleRef = yield* Ref.make<Option.Option<StagedS3Bundle>>(Option.none());

  const updatesRootDir = path.join(environment.baseDir, "updates");
  const stagedRootDir = path.join(updatesRootDir, "staged");
  const backupsRootDir = path.join(environment.baseDir, "backups");
  const lastUpdateLogPath = path.join(updatesRootDir, "last-update.log");
  const installLogPath = path.join(updatesRootDir, "install.log");

  const emit = Effect.fnUntraced(function* (eventName: string, ...args: Array<unknown>) {
    const listeners = (yield* Ref.get(listenersRef)).get(eventName) ?? [];
    for (const listener of listeners) {
      listener(...args);
    }
  });

  const childEnvironment = Effect.gen(function* () {
    if (Option.isSome(shellEnvironment)) {
      yield* shellEnvironment.value.awaitDiscovery.pipe(
        Effect.timeoutOption("5 seconds"),
        Effect.ignore,
      );
    }
    const env = yield* HostProcess.Environment;
    return buildSanitizedChildEnv(env, EXTRA_MACOS_PATHS);
  });

  const runCapture = Effect.fn("S3SourceUpdater.runCapture")(function* (
    command: string,
    args: ReadonlyArray<string>,
    cwd: string,
  ) {
    const env = yield* childEnvironment;
    const child = yield* spawner.spawn(
      ChildProcess.make(command, [...args], {
        cwd,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        forceKillAfter: "2 seconds",
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        Stream.mkString(Stream.decodeText(child.stdout)),
        Stream.mkString(Stream.decodeText(child.stderr)),
        child.exitCode,
      ],
      { concurrency: 3 },
    );
    return { ok: Number(exitCode) === 0, stdout: stdout.trim(), stderr: stderr.trim() };
  }, Effect.scoped);

  const fetchReleasesFromGitHub = Effect.fn("S3SourceUpdater.fetchReleasesFromGitHub")(function* (
    channel: DesktopUpdateChannel,
  ) {
    const url =
      channel === "latest"
        ? `https://api.github.com/repos/${config.upstreamRepo}/releases/latest`
        : `https://api.github.com/repos/${config.upstreamRepo}/releases?per_page=20`;
    const cached = (yield* Ref.get(releaseCacheRef)).get(channel);
    let request = HttpClientRequest.get(url).pipe(
      HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
      HttpClientRequest.setHeader("User-Agent", "S3-Code-Updater"),
    );
    if (cached?.etag) {
      request = HttpClientRequest.setHeader(request, "If-None-Match", cached.etag);
    }
    const response = yield* httpClient.execute(request).pipe(Effect.timeout("15 seconds"));
    if (response.status === 304 && cached) {
      return cached.releases;
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* new S3ReleaseFetchError({ source: "github", status: response.status });
    }
    const json = yield* response.json;
    const releases: ReadonlyArray<GitHubRelease> =
      channel === "latest"
        ? [yield* decodeGitHubRelease(json)]
        : yield* decodeGitHubReleaseList(json);
    const etag = response.headers["etag"] ?? null;
    yield* Ref.update(releaseCacheRef, (current) => {
      const next = new Map(current);
      next.set(channel, { etag, releases });
      return next;
    });
    return releases;
  });

  const fetchReleasesFromGitFallback = Effect.fn("S3SourceUpdater.fetchReleasesFromGitFallback")(
    function* () {
      const result = yield* runCapture(
        "git",
        ["ls-remote", "--tags", config.upstreamRemote],
        config.checkoutDir,
      );
      if (!result.ok) {
        return yield* new S3ReleaseFetchError({
          source: "git",
          cause: result.stderr || `git ls-remote ${config.upstreamRemote} failed.`,
        });
      }
      return parseGitLsRemoteTags(result.stdout);
    },
  );

  const fetchReleases = Effect.fn("S3SourceUpdater.fetchReleases")(function* (
    channel: DesktopUpdateChannel,
  ) {
    return yield* fetchReleasesFromGitHub(channel).pipe(
      Effect.catch((githubError) =>
        logS3UpdaterWarning("GitHub releases lookup failed; falling back to git tags", {
          channel,
          cause: toError(githubError, "GitHub API request failed").message,
        }).pipe(Effect.andThen(fetchReleasesFromGitFallback())),
      ),
    );
  });

  const resolveLocalBaseRef = Effect.fn("S3SourceUpdater.resolveLocalBaseRef")(function* () {
    const hasRelease = (yield* runCapture(
      "git",
      ["show-ref", "--verify", "--quiet", `refs/heads/${config.releaseBranch}`],
      config.checkoutDir,
    ).pipe(Effect.orElseSucceed(() => ({ ok: false, stdout: "", stderr: "" })))).ok;
    const hasWork = (yield* runCapture(
      "git",
      ["show-ref", "--verify", "--quiet", `refs/heads/${config.workBranch}`],
      config.checkoutDir,
    ).pipe(Effect.orElseSucceed(() => ({ ok: false, stdout: "", stderr: "" })))).ok;
    if (hasRelease && hasWork) {
      const workAhead = (yield* runCapture(
        "git",
        ["merge-base", "--is-ancestor", config.releaseBranch, config.workBranch],
        config.checkoutDir,
      ).pipe(Effect.orElseSucceed(() => ({ ok: false, stdout: "", stderr: "" })))).ok;
      return workAhead ? config.workBranch : config.releaseBranch;
    }
    if (hasRelease) return config.releaseBranch;
    if (hasWork) return config.workBranch;
    return "HEAD";
  });

  const resolveCurrentSourceHead = Effect.fn("S3SourceUpdater.resolveCurrentSourceHead")(
    function* () {
      const baseRef = yield* resolveLocalBaseRef();
      const refResult = yield* runCapture(
        "git",
        ["rev-parse", "--verify", baseRef],
        config.checkoutDir,
      ).pipe(Effect.orElseSucceed(() => ({ ok: false, stdout: "", stderr: "" })));
      return refResult.ok ? Option.some(refResult.stdout) : Option.none<string>();
    },
  );

  const checkLocalCheckoutUpdate = Effect.fn("S3SourceUpdater.checkLocalCheckoutUpdate")(function* (
    channel: DesktopUpdateChannel,
  ) {
    if (config.currentCommit === undefined) return Option.none<SelectedS3UpdateOffer>();
    if (desktopUpdateChannelOf(environment.appVersion) !== channel) {
      return Option.none<SelectedS3UpdateOffer>();
    }
    const localHead = yield* resolveCurrentSourceHead();
    if (Option.isNone(localHead) || localHead.value === config.currentCommit) {
      return Option.none<SelectedS3UpdateOffer>();
    }

    const logRange = yield* runCapture(
      "git",
      [
        "log",
        "--no-merges",
        "--format=- %s",
        `${config.currentCommit}..${localHead.value}`,
        "-n",
        "8",
      ],
      config.checkoutDir,
    ).pipe(Effect.orElseSucceed(() => ({ ok: false, stdout: "", stderr: "" })));
    const fallbackLog =
      logRange.ok && logRange.stdout.length > 0
        ? logRange.stdout
        : (yield* runCapture(
            "git",
            ["log", "-1", "--format=- %s", localHead.value],
            config.checkoutDir,
          ).pipe(Effect.orElseSucceed(() => ({ ok: false, stdout: "", stderr: "" })))).stdout;
    const commitDate = (yield* runCapture(
      "git",
      ["show", "-s", "--format=%cI", localHead.value],
      config.checkoutDir,
    ).pipe(Effect.orElseSucceed(() => ({ ok: false, stdout: "", stderr: "" })))).stdout;
    const tag = config.currentTag ?? `v${environment.appVersion}`;
    const note =
      fallbackLog.length > 0
        ? fallbackLog
        : `- Local S3 Code update (${localHead.value.slice(0, 10)})`;

    return Option.some<SelectedS3UpdateOffer>({
      tag,
      version: environment.appVersion,
      releaseName: null,
      releaseDate: commitDate.length > 0 ? commitDate : undefined,
      releaseNotes: [{ version: environment.appVersion, note }],
    });
  });

  const findReusableStagedBundle = Effect.fn("S3SourceUpdater.findReusableStagedBundle")(function* (
    offer: SelectedS3UpdateOffer,
  ) {
    const stagedDir = path.join(stagedRootDir, offer.version);
    const appPath = path.join(stagedDir, "S3 Code.app");
    const plistExists = yield* fileSystem
      .exists(path.join(appPath, "Contents", "Info.plist"))
      .pipe(Effect.orElseSucceed(() => false));
    if (!plistExists) return Option.none<StagedS3Bundle>();

    const metadata = yield* fileSystem
      .readFileString(path.join(stagedDir, "metadata.json"))
      .pipe(Effect.flatMap(decodeS3StagedMetadataJson), Effect.option);
    if (Option.isNone(metadata)) return Option.none<StagedS3Bundle>();
    if (metadata.value.version !== offer.version || metadata.value.tag !== offer.tag) {
      return Option.none<StagedS3Bundle>();
    }
    const sourceHead = yield* resolveCurrentSourceHead();
    if (Option.isSome(sourceHead) && metadata.value.commitSha !== sourceHead.value) {
      return Option.none<StagedS3Bundle>();
    }
    return Option.some<StagedS3Bundle>({
      version: offer.version,
      tag: offer.tag,
      appPath,
      stagedDir,
    });
  });

  const pruneStagedExcept = Effect.fn("S3SourceUpdater.pruneStagedExcept")(function* (
    keepVersion: string,
  ) {
    const entries = yield* fileSystem
      .readDirectory(stagedRootDir)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    for (const entry of entries) {
      if (entry === keepVersion) continue;
      yield* fileSystem
        .remove(path.join(stagedRootDir, entry), { recursive: true, force: true })
        .pipe(Effect.ignore);
    }
  });

  const backupSqliteDatabase = Effect.fn("S3SourceUpdater.backupSqliteDatabase")(function* (
    targetVersion: string,
  ) {
    const sourceDb = path.join(environment.stateDir, "statev2.sqlite");
    const hasDb = yield* fileSystem.exists(sourceDb).pipe(Effect.orElseSucceed(() => false));
    if (!hasDb) return;

    const now = yield* DateTime.now;
    const backupDir = path.join(
      backupsRootDir,
      `${environment.appVersion}-to-${targetVersion}-${formatBackupTimestamp(now)}`,
    );
    const destDb = path.join(backupDir, "statev2.sqlite");
    yield* fileSystem.makeDirectory(backupDir, { recursive: true });

    const sqliteResult = yield* runCapture(
      "sqlite3",
      ["-readonly", sourceDb, `.backup '${destDb.replaceAll("'", "''")}'`],
      environment.baseDir,
    ).pipe(Effect.orElseSucceed(() => ({ ok: false, stdout: "", stderr: "sqlite3 unavailable" })));
    if (!sqliteResult.ok) {
      yield* fileSystem.copyFile(sourceDb, destDb);
    }

    const backups = yield* fileSystem
      .readDirectory(backupsRootDir)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    const sorted = [...backups].sort();
    const excess = sorted.slice(0, Math.max(0, sorted.length - MAX_SQLITE_BACKUPS));
    for (const oldEntry of excess) {
      yield* fileSystem
        .remove(path.join(backupsRootDir, oldEntry), { recursive: true, force: true })
        .pipe(Effect.ignore);
    }
  });

  const checkForUpdates = Effect.fn("S3SourceUpdater.checkForUpdates")(function* () {
    const channel = yield* Ref.get(channelRef);
    const allowDowngrade = yield* Ref.get(allowDowngradeRef);
    const fullChangelog = yield* Ref.get(fullChangelogRef);
    yield* emit("checking-for-update");

    const releasesResult = yield* Effect.result(fetchReleases(channel));
    let offer: Option.Option<SelectedS3UpdateOffer> = Option.none();
    if (releasesResult._tag === "Success") {
      offer = selectLatestReleaseForChannel({
        releases: releasesResult.success,
        channel,
        currentVersion: environment.appVersion,
        allowDowngrade,
        fullChangelog,
      });
    }

    if (Option.isNone(offer)) {
      offer = yield* checkLocalCheckoutUpdate(channel);
    }

    if (Option.isNone(offer) && releasesResult._tag === "Failure") {
      return yield* new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
        channel,
        cause: toError(releasesResult.failure, "Failed to fetch upstream T3 Code releases."),
      });
    }

    if (Option.isNone(offer)) {
      yield* Ref.set(pendingOfferRef, Option.none());
      yield* emit("update-not-available");
      return;
    }

    yield* Ref.set(pendingOfferRef, offer);
    yield* logS3UpdaterInfo("S3 Code update available", {
      channel,
      tag: offer.value.tag,
      version: offer.value.version,
    });
    yield* emit("update-available", {
      version: offer.value.version,
      releaseName: offer.value.releaseName,
      releaseDate: offer.value.releaseDate,
      releaseNotes: offer.value.releaseNotes,
    });
  });

  const downloadUpdate = Effect.fn("S3SourceUpdater.downloadUpdate")(function* () {
    const channel = yield* Ref.get(channelRef);
    const offerOption = yield* Ref.get(pendingOfferRef);
    if (Option.isNone(offerOption)) {
      return yield* new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
        channel,
        cause: new Error("No S3 Code update offer is available to build."),
      });
    }
    const offer = offerOption.value;
    const reusable = yield* findReusableStagedBundle(offer);
    if (Option.isSome(reusable)) {
      yield* Ref.set(stagedBundleRef, reusable);
      yield* emit("download-progress", { percent: 100 });
      yield* emit("update-downloaded", {
        version: reusable.value.version,
        downloadedFile: reusable.value.appPath,
      });
      return;
    }

    const scriptPath = path.join(config.checkoutDir, S3_UPDATE_PREPARE_SCRIPT);
    const scriptExists = yield* fileSystem
      .exists(scriptPath)
      .pipe(Effect.orElseSucceed(() => false));
    if (!scriptExists) {
      return yield* new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
        channel,
        cause: new Error(
          `S3 update script not found at ${scriptPath}. Reinstall S3 Code from your checkout.`,
        ),
      });
    }

    yield* fileSystem
      .makeDirectory(stagedRootDir, { recursive: true })
      .pipe(
        Effect.mapError(
          (cause) => new ElectronUpdater.ElectronUpdaterDownloadUpdateError({ channel, cause }),
        ),
      );
    const stagedDir = path.join(stagedRootDir, offer.version);
    yield* emit("download-progress", { percent: 2 });

    const env = yield* childEnvironment;
    const stagedAppRef = yield* Ref.make<Option.Option<string>>(Option.none());
    const lastErrorRef = yield* Ref.make<Option.Option<string>>(Option.none());

    const exitCode = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(
            "node",
            [
              scriptPath,
              "--tag",
              offer.tag,
              "--stage-dir",
              stagedDir,
              "--log-file",
              lastUpdateLogPath,
              "--checkout-dir",
              config.checkoutDir,
              "--upstream-remote",
              config.upstreamRemote,
              "--upstream-repo",
              config.upstreamRepo,
              "--work-branch",
              config.workBranch,
              "--release-branch",
              config.releaseBranch,
              ...(config.publishRepo && config.notaryProfile
                ? ["--publish-repo", config.publishRepo, "--notary-profile", config.notaryProfile]
                : []),
            ],
            {
              cwd: config.checkoutDir,
              env,
              stdin: "ignore",
              stdout: "pipe",
              stderr: "pipe",
              forceKillAfter: "5 seconds",
            },
          ),
        );

        const processLine = Effect.fnUntraced(function* (line: string) {
          const event = parseS3UpdateScriptLine(line);
          if (Option.isNone(event)) return;
          switch (event.value._tag) {
            case "progress":
              yield* logS3UpdaterInfo("s3 update build progress", {
                percent: event.value.percent,
                label: event.value.label,
              });
              yield* emit("download-progress", { percent: event.value.percent });
              break;
            case "staged":
              yield* Ref.set(stagedAppRef, Option.some(event.value.appPath));
              break;
            case "error":
              yield* Ref.set(lastErrorRef, Option.some(event.value.message));
              break;
          }
        });

        const stdoutFiber = child.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach(processLine),
        );
        const stderrCapture = Stream.mkString(Stream.decodeText(child.stderr));
        const [, stderr, code] = yield* Effect.all([stdoutFiber, stderrCapture, child.exitCode], {
          concurrency: 3,
        });
        return { code: Number(code), stderr: stderr.trim() };
      }),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
            channel,
            cause: toError(cause, "Could not start the S3 Code update builder."),
          }),
      ),
    );

    if (exitCode.code !== 0) {
      const explicitError = yield* Ref.get(lastErrorRef);
      const message = Option.getOrElse(explicitError, () =>
        exitCode.stderr.length > 0
          ? `${exitCode.stderr.split("\n").at(-1)} (see ${lastUpdateLogPath})`
          : `S3 Code update build failed (see ${lastUpdateLogPath}).`,
      );
      return yield* new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
        channel,
        cause: new Error(message),
      });
    }

    const stagedAppPath = Option.getOrElse(yield* Ref.get(stagedAppRef), () =>
      path.join(stagedDir, "S3 Code.app"),
    );
    const builtExists = yield* fileSystem
      .exists(path.join(stagedAppPath, "Contents", "Info.plist"))
      .pipe(Effect.orElseSucceed(() => false));
    if (!builtExists) {
      return yield* new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
        channel,
        cause: new Error(`Staged S3 Code.app was not found at ${stagedAppPath}.`),
      });
    }

    yield* pruneStagedExcept(offer.version);
    yield* Ref.set(
      stagedBundleRef,
      Option.some<StagedS3Bundle>({
        version: offer.version,
        tag: offer.tag,
        appPath: stagedAppPath,
        stagedDir,
      }),
    );
    yield* emit("download-progress", { percent: 100 });
    yield* emit("update-downloaded", {
      version: offer.version,
      downloadedFile: stagedAppPath,
    });
  });

  const quitAndInstall = Effect.fn("S3SourceUpdater.quitAndInstall")(function* ({
    isSilent,
    isForceRunAfter,
  }: {
    readonly isSilent: boolean;
    readonly isForceRunAfter: boolean;
  }) {
    const channel = yield* Ref.get(channelRef);
    const failInstall = (cause: unknown) =>
      new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
        channel,
        isSilent,
        isForceRunAfter,
        cause: toError(cause, "Failed to install the staged S3 Code update."),
      });

    if (environment.platform !== "darwin") {
      return yield* failInstall(
        new Error("In-place S3 Code app swaps are only supported on macOS."),
      );
    }
    const stagedOption = yield* Ref.get(stagedBundleRef);
    if (Option.isNone(stagedOption)) {
      return yield* failInstall(new Error("No staged S3 Code build is ready to install."));
    }
    const staged = stagedOption.value;
    const targetAppOption = resolveMacAppBundlePath(execPath);
    if (Option.isNone(targetAppOption)) {
      return yield* failInstall(
        new Error(`Could not determine the running S3 Code.app path from ${execPath}.`),
      );
    }
    const targetAppPath = targetAppOption.value;
    const stagedExists = yield* fileSystem
      .exists(path.join(staged.appPath, "Contents", "Info.plist"))
      .pipe(Effect.orElseSucceed(() => false));
    if (!stagedExists) {
      return yield* failInstall(new Error(`Staged app bundle is missing at ${staged.appPath}.`));
    }

    yield* fileSystem
      .makeDirectory(updatesRootDir, { recursive: true })
      .pipe(Effect.mapError(failInstall));
    yield* backupSqliteDatabase(staged.version).pipe(Effect.mapError(failInstall));
    yield* logS3UpdaterInfo("starting S3 Code app swap", {
      targetAppPath,
      stagedAppPath: staged.appPath,
      version: staged.version,
    });
    yield* swapSpawner
      .spawnSwap({
        pid: processId,
        targetAppPath,
        stagedAppPath: staged.appPath,
        stagedDir: staged.stagedDir,
        relaunch: isForceRunAfter,
        logFilePath: installLogPath,
      })
      .pipe(
        Effect.tapError((error) =>
          logS3UpdaterError("failed to spawn S3 Code app swapper", { cause: error.message }),
        ),
        Effect.mapError(failInstall),
      );
    yield* electronApp.quit;
  });

  return ElectronUpdater.ElectronUpdater.of({
    setFeedURL: Effect.fn("S3SourceUpdater.setFeedURL")(() => Effect.void),
    setAutoDownload: Effect.fn("S3SourceUpdater.setAutoDownload")(() => Effect.void),
    setAutoInstallOnAppQuit: Effect.fn("S3SourceUpdater.setAutoInstallOnAppQuit")(
      () => Effect.void,
    ),
    setChannel: Effect.fn("S3SourceUpdater.setChannel")((channel) =>
      Ref.set(channelRef, normalizeChannel(channel)),
    ),
    setAllowPrerelease: Effect.fn("S3SourceUpdater.setAllowPrerelease")(() => Effect.void),
    allowDowngrade: Ref.get(allowDowngradeRef),
    setAllowDowngrade: Effect.fn("S3SourceUpdater.setAllowDowngrade")((value) =>
      Ref.set(allowDowngradeRef, value),
    ),
    setFullChangelog: Effect.fn("S3SourceUpdater.setFullChangelog")((value) =>
      Ref.set(fullChangelogRef, value),
    ),
    setDisableDifferentialDownload: Effect.fn("S3SourceUpdater.setDisableDifferentialDownload")(
      () => Effect.void,
    ),
    checkForUpdates: Effect.fn("S3SourceUpdater.checkForUpdates")((_manualInstall: boolean) =>
      checkForUpdates(),
    ),
    downloadUpdate: downloadUpdate(),
    // The staged bundle is swapped in by quitAndInstall's detached swapper; nothing to stage first.
    prepareInstall: Effect.void,
    quitAndInstall,
    on: Effect.fn("S3SourceUpdater.on")(function (eventName, listener) {
      const untyped = listener as unknown as (...args: Array<unknown>) => void;
      return Effect.acquireRelease(
        Ref.update(listenersRef, (current) => {
          const next = new Map(current);
          next.set(eventName, [...(current.get(eventName) ?? []), untyped]);
          return next;
        }),
        () =>
          Ref.update(listenersRef, (current) => {
            const existing = current.get(eventName);
            if (!existing) return current;
            const next = new Map(current);
            next.set(
              eventName,
              existing.filter((item) => item !== untyped),
            );
            return next;
          }),
      ).pipe(Effect.asVoid);
    }),
  });
});

/**
 * Provides `ElectronUpdater` backed by S3's local source-merge builder when running a packaged
 * S3 Code app with `Contents/Resources/s3-update.json` and no `app-update.yml`. Everywhere else
 * (dev runs, or builds with a real electron-updater feed), delegates to upstream `ElectronUpdater`.
 */
const layerElectronUpdater = Layer.effect(
  ElectronUpdater.ElectronUpdater,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    if (!environment.isPackaged || environment.isDevelopment) {
      return ElectronUpdater.make;
    }

    const hasAppUpdateYml = yield* fileSystem
      .exists(environment.appUpdateYmlPath)
      .pipe(Effect.orElseSucceed(() => false));
    if (hasAppUpdateYml) {
      return ElectronUpdater.make;
    }

    const configPath = path.join(environment.resourcesPath, S3_UPDATE_CONFIG_FILE);
    const rawConfig = yield* fileSystem
      .readFileString(configPath, "utf-8")
      .pipe(Effect.flatMap(decodeS3UpdateConfigJson), Effect.option);
    if (Option.isNone(rawConfig)) {
      return ElectronUpdater.make;
    }

    const config = resolveS3UpdateConfig(rawConfig.value);
    if (config.checkoutDir.length === 0) {
      return ElectronUpdater.make;
    }
    return yield* makeS3SourceUpdater(config);
  }),
);

/**
 * Lets upstream `DesktopUpdates.layer` recognize `s3-update.json` without editing `DesktopUpdates.ts`,
 * avoiding future merge conflicts whenever upstream refactors the desktop updater.
 */
const layerFeedShimFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    if (!environment.isPackaged || environment.isDevelopment) {
      return fileSystem;
    }
    const hasAppUpdateYml = yield* fileSystem
      .exists(environment.appUpdateYmlPath)
      .pipe(Effect.orElseSucceed(() => false));
    if (hasAppUpdateYml) {
      return fileSystem;
    }
    const hasS3Config = yield* fileSystem
      .exists(path.join(environment.resourcesPath, S3_UPDATE_CONFIG_FILE))
      .pipe(Effect.orElseSucceed(() => false));
    if (!hasS3Config) {
      return fileSystem;
    }

    return FileSystem.FileSystem.of({
      ...fileSystem,
      readFileString: Effect.fn("S3SourceUpdater.readFileString")((filePath, encoding) =>
        filePath === environment.appUpdateYmlPath
          ? Effect.succeed("provider: s3-source\n")
          : fileSystem.readFileString(filePath, encoding),
      ),
    });
  }),
);

/** Drop-in replacement for `DesktopUpdates.layer` that activates S3's local source updater. */
export const layerDesktopUpdates = DesktopUpdates.layer.pipe(
  Layer.provide(layerElectronUpdater),
  Layer.provide(layerFeedShimFileSystem),
);
