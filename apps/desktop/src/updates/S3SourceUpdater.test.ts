import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { DesktopUpdateState } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import * as S3SourceUpdater from "./S3SourceUpdater.ts";
import { S3_UPDATE_CONFIG_FILE, S3_UPDATE_PREPARE_SCRIPT } from "./s3UpdateConfig.ts";

const textEncoder = new TextEncoder();

function makeHandle(
  stdoutText: string,
  exitCode = 0,
  stderrText = "",
): ChildProcessSpawner.ChildProcessHandle {
  const stdout =
    stdoutText.length === 0 ? Stream.empty : Stream.make(textEncoder.encode(stdoutText));
  const stderr =
    stderrText.length === 0 ? Stream.empty : Stream.make(textEncoder.encode(stderrText));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(4242),
    stdout,
    stderr,
    all: stdout,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(exitCode) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
}

interface TestSetupOptions {
  readonly appVersion?: string;
  readonly currentCommit?: string;
  readonly httpHandler: (url: string) => Response;
  readonly spawnHandler?: (
    command: string,
    args: ReadonlyArray<string>,
  ) => Effect.Effect<ChildProcessSpawner.ChildProcessHandle>;
}

const makeTestLayer = (tempDir: string, options: TestSetupOptions) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const resourcesDir = path.join(tempDir, "S3 Code.app", "Contents", "Resources");
    const checkoutDir = path.join(tempDir, "checkout");
    const homeDir = path.join(tempDir, "home");
    const scriptPath = path.join(checkoutDir, S3_UPDATE_PREPARE_SCRIPT);
    const stateDir = path.join(homeDir, ".s3", "userdata");

    yield* fs.makeDirectory(resourcesDir, { recursive: true });
    yield* fs.makeDirectory(path.dirname(scriptPath), { recursive: true });
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* fs.writeFileString(scriptPath, "#!/usr/bin/env node\n");
    yield* fs.writeFileString(path.join(stateDir, "statev2.sqlite"), "sqlite-bytes");
    yield* fs.writeFileString(
      path.join(resourcesDir, S3_UPDATE_CONFIG_FILE),
      JSON.stringify({
        checkoutDir,
        upstreamRepo: "pingdotgg/t3code",
        upstreamRemote: "upstream",
        workBranch: "voice-chat",
        releaseBranch: "s3/main",
        currentTag: `v${options.appVersion ?? "0.1.17-nightly.20261212.6120"}`,
        ...(options.currentCommit ? { currentCommit: options.currentCommit } : {}),
      }),
    );

    const sentStates: Array<DesktopUpdateState> = [];
    const swapRequests: Array<S3SourceUpdater.S3AppSwapRequest> = [];
    let quitCount = 0;

    const layerEnv = DesktopEnvironment.layer({
      dirname: path.join(tempDir, "S3 Code.app", "Contents", "Resources", "app", "dist"),
      homeDirectory: homeDir,
      platform: "darwin",
      processArch: "arm64",
      appVersion: options.appVersion ?? "0.1.17-nightly.20261212.6120",
      appPath: path.join(tempDir, "S3 Code.app", "Contents", "Resources", "app"),
      isPackaged: true,
      resourcesPath: resourcesDir,
      runningUnderArm64Translation: false,
    }).pipe(Layer.provide(DesktopConfig.layerTest({})), Layer.provide(NodeServices.layer));

    const layerHttp = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, options.httpHandler(request.url))),
      ),
    );

    const layerSpawner = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") {
          return Effect.succeed(makeHandle(""));
        }
        return options.spawnHandler
          ? options.spawnHandler(
              command.command,
              command.args.map((arg) => (typeof arg === "string" ? arg : "")),
            )
          : Effect.succeed(makeHandle(""));
      }),
    );

    const layerElectronApp = Layer.succeed(ElectronApp.ElectronApp, {
      quit: Effect.sync(() => {
        quitCount += 1;
      }),
    } as unknown as ElectronApp.ElectronApp["Service"]);

    const layerWindow = Layer.succeed(ElectronWindow.ElectronWindow, {
      sendAll: (_channel: string, payload: unknown) =>
        Effect.sync(() => {
          sentStates.push(payload as DesktopUpdateState);
        }),
    } as unknown as ElectronWindow.ElectronWindow["Service"]);

    const layerPowerMonitor = Layer.succeed(ElectronPowerMonitor.ElectronPowerMonitor, {
      onSimpleEvent: () => Effect.void,
    } as unknown as ElectronPowerMonitor.ElectronPowerMonitor["Service"]);

    const layerPool = Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
      list: Effect.succeed([]),
    } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]);

    const layerSsh = Layer.succeed(DesktopSshEnvironment.DesktopSshEnvironment, {
      closeAllTunnels: Effect.void,
    } as unknown as DesktopSshEnvironment.DesktopSshEnvironment["Service"]);

    const layerPolicy = Layer.succeed(DesktopUpdatePolicy.DesktopUpdatePolicy, {
      mode: "auto",
      allowNightly: true,
      feedUrl: undefined,
      message: null,
    });

    const layerSwapSpawner = Layer.succeed(S3SourceUpdater.S3AppSwapSpawner, {
      spawnSwap: (request) =>
        Effect.sync(() => {
          swapRequests.push(request);
        }),
    });

    const layerHostProcess = Layer.mergeAll(
      Layer.succeed(
        HostProcess.ExecutablePath,
        path.join(tempDir, "S3 Code.app", "Contents", "MacOS", "S3 Code"),
      ),
      Layer.succeed(HostProcess.Environment, { PATH: "/usr/bin:/bin" }),
    );

    const layerFoundation = Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      layerEnv,
      DesktopState.layer,
      layerWindow,
      layerPowerMonitor,
      layerPool,
      layerSsh,
      layerPolicy,
      layerHttp,
      layerSpawner,
      layerElectronApp,
      layerSwapSpawner,
      layerHostProcess,
    );

    const layerSettings = DesktopAppSettings.layer.pipe(Layer.provide(layerFoundation));
    const layerFull = S3SourceUpdater.layerDesktopUpdates.pipe(
      Layer.provideMerge(layerSettings),
      Layer.provideMerge(layerFoundation),
    );

    return {
      layer: layerFull,
      sentStates,
      swapRequests,
      getQuitCount: () => quitCount,
      homeDir,
      tempDir,
    };
  });

describe("S3SourceUpdater + DesktopUpdates integration", () => {
  it.effect(
    "enables native DesktopUpdates, checks GitHub releases, builds, backs up SQLite, and swaps on install",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped();
          const stagedAppDir = path.join(
            tempDir,
            "home",
            ".s3",
            "updates",
            "staged",
            "0.1.17-nightly.20261213.6158",
            "S3 Code.app",
          );

          const harness = yield* makeTestLayer(tempDir, {
            httpHandler: (url) => {
              assert.include(url, "api.github.com/repos/pingdotgg/t3code/releases");
              return Response.json(
                [
                  {
                    tag_name: "v0.1.17-nightly.20261213.6158",
                    name: "T3 Code Nightly 0.1.17-nightly.20261213.6158",
                    body: "- Align provider icons\n- Customize swipe actions",
                    draft: false,
                    prerelease: true,
                    published_at: "2026-12-13T11:49:28Z",
                  },
                ],
                { status: 200, headers: { etag: '"etag-1"' } },
              );
            },
            spawnHandler: (command, args) =>
              Effect.gen(function* () {
                if (command === "node" && args[0]?.endsWith(S3_UPDATE_PREPARE_SCRIPT)) {
                  yield* fs.makeDirectory(path.join(stagedAppDir, "Contents"), { recursive: true });
                  yield* fs.writeFileString(
                    path.join(stagedAppDir, "Contents", "Info.plist"),
                    "<plist/>",
                  );
                  return makeHandle(
                    [
                      "S3_UPDATE_PROGRESS 25 Merging v0.1.17-nightly.20261213.6158",
                      "S3_UPDATE_PROGRESS 75 Building S3 Code.app",
                      `S3_UPDATE_STAGED ${stagedAppDir}`,
                    ].join("\n"),
                  );
                }
                return makeHandle("");
              }).pipe(Effect.orDie),
          });

          yield* Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            const initial = yield* updates.getState;
            assert.equal(initial.enabled, true);
            assert.equal(initial.status, "idle");
            assert.equal(initial.channel, "nightly");
            assert.isTrue(Option.isNone(yield* updates.disabledReason));

            const checked = yield* updates.check("web-ui");
            assert.equal(checked.checked, true);
            assert.equal(checked.state.status, "available");
            assert.equal(checked.state.availableVersion, "0.1.17-nightly.20261213.6158");
            assert.equal(checked.state.releaseNotes.length, 1);
            assert.include(
              checked.state.releaseNotes[0]?.items.join(" ") ?? "",
              "Align provider icons",
            );

            const downloaded = yield* updates.download;
            assert.equal(downloaded.accepted, true);
            assert.equal(downloaded.completed, true);
            assert.equal(downloaded.state.status, "downloaded");
            assert.equal(downloaded.state.downloadedVersion, "0.1.17-nightly.20261213.6158");

            const installed = yield* updates.install;
            assert.equal(installed.accepted, true);
            assert.equal(harness.getQuitCount(), 1);
            assert.equal(harness.swapRequests.length, 1);
            assert.equal(harness.swapRequests[0]?.targetAppPath, path.join(tempDir, "S3 Code.app"));
            assert.equal(harness.swapRequests[0]?.stagedAppPath, stagedAppDir);
            assert.equal(harness.swapRequests[0]?.relaunch, true);

            const backups = yield* fs.readDirectory(path.join(harness.homeDir, ".s3", "backups"));
            assert.equal(backups.length, 1);
          }).pipe(Effect.provide(harness.layer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "falls back to git ls-remote tags when GitHub API is rate-limited and surfaces merge conflict errors",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped();

          const harness = yield* makeTestLayer(tempDir, {
            httpHandler: () => new Response("rate limited", { status: 403 }),
            spawnHandler: (command, args) => {
              if (command === "git" && args[0] === "ls-remote") {
                return Effect.succeed(
                  makeHandle("abc123\trefs/tags/v0.1.17-nightly.20261213.6158\n"),
                );
              }
              if (command === "node" && args[0]?.endsWith(S3_UPDATE_PREPARE_SCRIPT)) {
                return Effect.succeed(
                  makeHandle(
                    "S3_UPDATE_ERROR Merge conflicts in apps/web/src/components/ChatComposer.tsx.",
                    1,
                  ),
                );
              }
              return Effect.succeed(makeHandle(""));
            },
          });

          yield* Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            const checked = yield* updates.check("web-ui");
            assert.equal(checked.state.status, "available");
            assert.equal(checked.state.availableVersion, "0.1.17-nightly.20261213.6158");

            const downloaded = yield* updates.download;
            assert.equal(downloaded.accepted, true);
            assert.equal(downloaded.completed, false);
            assert.equal(downloaded.state.status, "available");
            assert.equal(downloaded.state.errorContext, "download");
            assert.equal(downloaded.state.canRetry, true);
            assert.include(
              downloaded.state.message ?? "",
              "Merge conflicts in apps/web/src/components/ChatComposer.tsx.",
            );
          }).pipe(Effect.provide(harness.layer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect("tracks the Stable release channel via /releases/latest", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped();
        const requestedUrls: Array<string> = [];

        const harness = yield* makeTestLayer(tempDir, {
          appVersion: "0.1.16",
          httpHandler: (url) => {
            requestedUrls.push(url);
            return Response.json(
              {
                tag_name: "v0.1.17",
                name: "T3 Code v0.1.17",
                body: "- Stable release improvements",
                draft: false,
                prerelease: false,
                published_at: "2026-12-20T12:00:00Z",
              },
              { status: 200 },
            );
          },
        });

        yield* Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          const checked = yield* updates.check("web-ui");
          assert.equal(checked.state.channel, "latest");
          assert.equal(checked.state.status, "available");
          assert.equal(checked.state.availableVersion, "0.1.17");
          assert.isTrue(
            requestedUrls.some((url) => url.endsWith("/repos/pingdotgg/t3code/releases/latest")),
          );
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

  it.effect(
    "offers an update when local S3 commits are ahead of the built commit even without a newer upstream release",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped();

          const harness = yield* makeTestLayer(tempDir, {
            appVersion: "0.1.17-nightly.20261214.6195",
            currentCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            httpHandler: () =>
              Response.json(
                [
                  {
                    tag_name: "v0.1.17-nightly.20261214.6195",
                    name: "T3 Code Nightly 0.1.17-nightly.20261214.6195",
                    body: "- Already installed upstream nightly",
                    draft: false,
                    prerelease: true,
                    published_at: "2026-12-14T08:00:00Z",
                  },
                ],
                { status: 200 },
              ),
            spawnHandler: (command, args) => {
              if (command === "git" && args[0] === "show-ref") {
                return Effect.succeed(makeHandle(""));
              }
              if (command === "git" && args[0] === "merge-base") {
                return Effect.succeed(makeHandle(""));
              }
              if (command === "git" && args[0] === "rev-parse") {
                return Effect.succeed(makeHandle("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n"));
              }
              if (command === "git" && args[0] === "log") {
                return Effect.succeed(
                  makeHandle(
                    "- fix(group-chat): preserve existing participant labels when editing effort\n",
                  ),
                );
              }
              if (command === "git" && args[0] === "show") {
                return Effect.succeed(makeHandle("2026-12-14T11:25:00+01:00\n"));
              }
              return Effect.succeed(makeHandle(""));
            },
          });

          yield* Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            const checked = yield* updates.check("web-ui");
            assert.equal(checked.checked, true);
            assert.equal(checked.state.status, "available");
            assert.equal(checked.state.availableVersion, "0.1.17-nightly.20261214.6195");
            assert.equal(checked.state.releaseNotes.length, 1);
            assert.include(
              checked.state.releaseNotes[0]?.items.join(" ") ?? "",
              "fix(group-chat): preserve existing participant labels when editing effort",
            );
          }).pipe(Effect.provide(harness.layer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
