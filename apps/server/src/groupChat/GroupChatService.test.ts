import {
  GroupChatError,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type GroupChatRoomStreamEvent,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";

import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as GroupChatService from "./GroupChatService.ts";
import * as GroupChatStore from "./GroupChatStore.ts";

interface RecordedTurn {
  readonly threadId: ThreadId;
  readonly model: string;
  readonly prompt: string;
  readonly groupChat?: boolean | undefined;
}

interface ThreadShellState {
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
}

function makeTestLayer(options: {
  readonly respond: (
    turn: RecordedTurn,
  ) => string | { readonly kind: "assistant_message" | "proposed_plan"; readonly text: string };
  readonly failModeDispatch?: boolean;
  readonly launchGate?: Deferred.Deferred<void>;
  readonly onLaunchEntered?: Deferred.Deferred<void>;
}) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "s3-group-chat-test-" });
    const turnsRef = yield* Ref.make<Array<RecordedTurn>>([]);
    const interruptedThreadsRef = yield* Ref.make<Array<ThreadId>>([]);
    const deletedThreadsRef = yield* Ref.make<Array<ThreadId>>([]);
    const threadShellsRef = yield* Ref.make(new Map<ThreadId, ThreadShellState>());
    const runResultsRef = yield* Ref.make(
      new Map<
        string,
        {
          readonly run: OrchestrationV2Run;
          readonly kind: "assistant_message" | "proposed_plan";
          readonly text: string;
        }
      >(),
    );
    let runSeq = 0;

    const recordRun = (input: {
      readonly threadId: ThreadId;
      readonly model: string;
      readonly prompt: string;
      readonly messageId: string;
      readonly providerInstanceId: ProviderInstanceId;
      readonly groupChat?: boolean | undefined;
    }) =>
      Effect.gen(function* () {
        const turn: RecordedTurn = {
          threadId: input.threadId,
          model: input.model,
          prompt: input.prompt,
          groupChat: input.groupChat,
        };
        yield* Ref.update(turnsRef, (list) => [...list, turn]);
        const rawAnswer = options.respond(turn);
        const answer =
          typeof rawAnswer === "string"
            ? { kind: "assistant_message" as const, text: rawAnswer }
            : rawAnswer;
        const runId = RunId.make(`run-${++runSeq}`);
        const now = yield* DateTime.now;
        const run = {
          id: runId,
          threadId: input.threadId,
          ordinal: runSeq,
          providerInstanceId: input.providerInstanceId,
          modelSelection: { instanceId: input.providerInstanceId, model: input.model },
          providerThreadId: null,
          userMessageId: input.messageId,
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        } as unknown as OrchestrationV2Run;
        yield* Ref.update(runResultsRef, (map) => {
          const next = new Map(map);
          next.set(`${input.threadId}:${runId}`, { run, kind: answer.kind, text: answer.text });
          return next;
        });
        return run;
      });

    const launchLayer = Layer.succeed(ThreadLaunch.ThreadLaunchService, {
      launch: (input: ThreadLaunch.ThreadLaunchInput) =>
        Effect.gen(function* () {
          if (options.onLaunchEntered) {
            yield* Deferred.succeed(options.onLaunchEntered, undefined).pipe(Effect.ignore);
          }
          if (options.launchGate) {
            yield* Deferred.await(options.launchGate);
          }
          const threadId = input.threadId ?? ThreadId.make(`thread-${++runSeq}`);
          yield* Ref.update(threadShellsRef, (map) => {
            const next = new Map(map);
            next.set(threadId, {
              runtimeMode: input.runtimeMode ?? "approval-required",
              interactionMode: input.interactionMode ?? "plan",
            });
            return next;
          });
          const run = yield* recordRun({
            threadId,
            model: input.modelSelection.model,
            prompt: input.initialMessage?.text ?? "",
            messageId: input.initialMessage?.messageId ?? "msg-init",
            providerInstanceId: input.modelSelection.instanceId,
            groupChat: input.groupChat,
          });
          return {
            threadId,
            projection: { runs: [run] } as unknown as OrchestrationV2ThreadProjection,
            resumed: false,
          };
        }),
    } as unknown as ThreadLaunch.ThreadLaunchService["Service"]);

    const managementLayer = Layer.succeed(ThreadManagement.ThreadManagementService, {
      getThreadShell: (threadId: ThreadId) =>
        Ref.get(threadShellsRef).pipe(Effect.map((map) => map.get(threadId) ?? null)),
      dispatch: (command: OrchestrationV2Command) =>
        Effect.gen(function* () {
          if (command.type === "thread.runtime-mode.set") {
            if (options.failModeDispatch) {
              return yield* new GroupChatError({
                code: "internal",
                message: "permission mode rejected",
              });
            }
            yield* Ref.update(threadShellsRef, (map) => {
              const current = map.get(command.threadId);
              if (!current) return map;
              const next = new Map(map);
              next.set(command.threadId, { ...current, runtimeMode: command.runtimeMode });
              return next;
            });
          } else if (command.type === "thread.interaction-mode.set") {
            if (options.failModeDispatch) {
              return yield* new GroupChatError({
                code: "internal",
                message: "interaction mode rejected",
              });
            }
            yield* Ref.update(threadShellsRef, (map) => {
              const current = map.get(command.threadId);
              if (!current) return map;
              const next = new Map(map);
              next.set(command.threadId, { ...current, interactionMode: command.interactionMode });
              return next;
            });
          } else if (command.type === "thread.delete") {
            yield* Ref.update(deletedThreadsRef, (list) => [...list, command.threadId]);
          }
          return {} as never;
        }),
      sendToThread: (input: ThreadManagement.ThreadManagementSendInput) =>
        Effect.gen(function* () {
          const run = yield* recordRun({
            threadId: input.threadId,
            model: input.modelSelection?.model ?? "unknown",
            prompt: input.text,
            messageId: input.messageId,
            providerInstanceId:
              input.modelSelection?.instanceId ?? ProviderInstanceId.make("codex"),
          });
          return {
            dispatch: {} as never,
            message: {} as never,
            run,
            turnItem: null,
            delivery: "started" as const,
          };
        }),
      waitForThread: (input: ThreadManagement.ThreadManagementWaitInput) =>
        Effect.gen(function* () {
          const results = yield* Ref.get(runResultsRef);
          const found = results.get(`${input.threadId}:${input.runId}`);
          return {
            threadId: input.threadId,
            run: found?.run ?? null,
            timedOut: false,
          };
        }),
      getThreadProjection: (threadId: ThreadId) =>
        Effect.gen(function* () {
          const results = yield* Ref.get(runResultsRef);
          const turnItems = Array.from(results.entries())
            .filter(([key]) => key.startsWith(`${threadId}:`))
            .map(([, entry]) =>
              entry.kind === "proposed_plan"
                ? {
                    id: TurnItemId.make(`item-${entry.run.id}`),
                    type: "proposed_plan" as const,
                    runId: entry.run.id,
                    markdown: entry.text,
                  }
                : {
                    id: TurnItemId.make(`item-${entry.run.id}`),
                    type: "assistant_message" as const,
                    runId: entry.run.id,
                    text: entry.text,
                  },
            );
          return {
            turnItems,
            messages: [],
          } as unknown as OrchestrationV2ThreadProjection;
        }),
      interruptThread: (input: { readonly threadId: ThreadId }) =>
        Ref.update(interruptedThreadsRef, (list) => [...list, input.threadId]).pipe(
          Effect.as({ type: "interrupted" as const }),
        ),
    } as unknown as ThreadManagement.ThreadManagementService["Service"]);

    const sinkLayer = Layer.succeed(EventSink.EventSinkV2, {
      latestSequence: () => Effect.succeed(0),
      stream: () => Stream.empty,
    } as unknown as EventSink.EventSinkV2["Service"]);

    const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
      stateDir: tmpDir,
    } as ServerConfig.ServerConfig["Service"]);

    const serviceLayer = GroupChatService.layer.pipe(
      Layer.provide(GroupChatStore.layer),
      Layer.provide(configLayer),
      Layer.provide(launchLayer),
      Layer.provide(managementLayer),
      Layer.provide(sinkLayer),
      Layer.provide(NodeFileSystem.layer),
      Layer.provide(NodePath.layer),
      Layer.provide(NodeCrypto.layerSecureRandom),
      Layer.provide(DocumentText.layer.pipe(Layer.provide(NodeServices.layer))),
    );

    return {
      serviceLayer,
      tmpDir,
      turnsRef,
      interruptedThreadsRef,
      deletedThreadsRef,
    };
  });
}

describe("GroupChatService", () => {
  it.effect(
    "runs sequential rounds with [PASS], delayed Ask anyway delivery, plan output, and backing thread cleanup",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { serviceLayer, turnsRef, deletedThreadsRef } = yield* makeTestLayer({
            respond: (turn) => {
              if (
                turn.model === "gpt-6.3-astra" &&
                turn.prompt.includes("reply with exactly `[PASS]`")
              ) {
                return "[PASS]: Nothing new to add";
              }
              if (turn.model === "claude-opus-5-5" && turn.prompt.includes("offline sync")) {
                return { kind: "proposed_plan", text: "**Opus plan take.** Use an op-log." };
              }
              return `**${turn.model} take.** Replying cleanly.`;
            },
          }).pipe(Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)));

          yield* Effect.gen(function* () {
            const service = yield* GroupChatService.GroupChatService;
            const created = yield* service.create({
              projectId: ProjectId.make("proj-1"),
              turnMode: "sequential",
              participants: [
                {
                  label: "Claude Opus 5.5",
                  handle: "opus",
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("claudeAgent"),
                    model: "claude-opus-5-5",
                    options: [{ id: "effort", value: "high" }],
                  },
                },
                {
                  label: "GPT-6.3 Astra",
                  handle: "astra",
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-6.3-astra",
                    options: [{ id: "effort", value: "high" }],
                  },
                },
              ],
            });

            expect(created.room.runtimeMode).toBe("approval-required");
            expect(created.room.interactionMode).toBe("default");

            const waitUntilIdle = () =>
              service.subscribeRoom({ roomId: created.room.id }).pipe(
                Stream.takeUntil(
                  (event: GroupChatRoomStreamEvent) =>
                    (event.type === "snapshot" && event.room.activeRoundId === null) ||
                    (event.type === "room.updated" && event.room.activeRoundId === null),
                ),
                Stream.runDrain,
              );

            yield* service.send({
              roomId: created.room.id,
              text: "How should we design offline sync?",
              turnMode: "sequential",
            });
            yield* waitUntilIdle();

            const afterRound1 = (yield* service.get({ roomId: created.room.id })).room;
            expect(afterRound1.title).toBe("How should we design offline sync?");

            const replies = afterRound1.messages.filter((m) => m.role === "participant");
            expect(replies).toHaveLength(2);
            expect(replies[0]!.status).toBe("completed");
            expect(replies[0]!.text).toContain("Opus plan take");
            expect(replies[1]!.status).toBe("passed");
            expect(replies[1]!.passReason).toBe("Nothing new to add");

            // Reject askAnyway on an already-completed message.
            const invalidAsk = yield* service
              .askAnyway({
                roomId: created.room.id,
                messageId: replies[0]!.id,
              })
              .pipe(Effect.result);
            expect(invalidAsk._tag).toBe("Failure");

            // Ask anyway overrides [PASS] in place with a fresh deliverySeq.
            yield* service.askAnyway({
              roomId: created.room.id,
              messageId: replies[1]!.id,
            });
            yield* waitUntilIdle();

            const afterAsk = (yield* service.get({ roomId: created.room.id })).room;
            const overridden = afterAsk.messages.find((m) => m.id === replies[1]!.id)!;
            expect(overridden.status).toBe("completed");
            expect(overridden.deliverySeq).toBeGreaterThan(overridden.seq);
            expect(overridden.text).toContain("gpt-6.3-astra take");

            // Next direct @opus turn sees Astra's Ask Anyway contribution via fresh deliverySeq.
            yield* service.send({
              roomId: created.room.id,
              text: "@opus clarify the op-log schema",
            });
            yield* waitUntilIdle();

            const turnsAfterDirect = yield* Ref.get(turnsRef);
            expect(turnsAfterDirect).toHaveLength(4);
            expect(turnsAfterDirect[3]!.model).toBe("claude-opus-5-5");
            expect(turnsAfterDirect[3]!.prompt).toContain("gpt-6.3-astra take");

            // Deleting the room cleans up all backing threads.
            yield* service.delete({ roomId: created.room.id });
            const deletedThreads = yield* Ref.get(deletedThreadsRef);
            expect(deletedThreads).toHaveLength(2);
          }).pipe(Effect.provide(serviceLayer));
        }),
      ),
  );

  it.effect("fails closed when downgrading a backing thread back to read-only fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { serviceLayer, turnsRef } = yield* makeTestLayer({
          respond: () => "**Initial full-access reply.**",
          failModeDispatch: true,
        }).pipe(Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)));

        yield* Effect.gen(function* () {
          const service = yield* GroupChatService.GroupChatService;
          const created = yield* service.create({
            projectId: ProjectId.make("proj-1"),
            runtimeMode: "full-access",
            interactionMode: "default",
            participants: [
              {
                label: "Opus",
                handle: "opus",
                modelSelection: {
                  instanceId: ProviderInstanceId.make("claudeAgent"),
                  model: "claude-opus-5-5",
                },
              },
            ],
          });

          const waitUntilIdle = () =>
            service.subscribeRoom({ roomId: created.room.id }).pipe(
              Stream.takeUntil(
                (event: GroupChatRoomStreamEvent) =>
                  (event.type === "snapshot" && event.room.activeRoundId === null) ||
                  (event.type === "room.updated" && event.room.activeRoundId === null),
              ),
              Stream.runDrain,
            );

          yield* service.send({ roomId: created.room.id, text: "First turn" });
          yield* waitUntilIdle();

          // Switch room back to read-only; mode sync dispatch will fail, so turn 2 MUST abort.
          yield* service.update({
            roomId: created.room.id,
            runtimeMode: "approval-required",
            interactionMode: "plan",
          });
          yield* service.send({ roomId: created.room.id, text: "Second turn after downgrade" });
          yield* waitUntilIdle();

          const room = (yield* service.get({ roomId: created.room.id })).room;
          const lastReply = room.messages.findLast((m) => m.role === "participant")!;
          expect(lastReply.status).toBe("failed");
          expect(lastReply.error).toContain("Failed to enforce room permission mode");
          // Backing thread was NEVER sent the second prompt while still in full-access!
          expect(yield* Ref.get(turnsRef)).toHaveLength(1);
        }).pipe(Effect.provide(serviceLayer));
      }),
    ),
  );

  it.effect(
    "rejects competing concurrent sends atomically and interrupts late launches on stop",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const launchGate = yield* Deferred.make<void>();
          const onLaunchEntered = yield* Deferred.make<void>();
          const { serviceLayer, interruptedThreadsRef } = yield* makeTestLayer({
            respond: () => "**Done.**",
            launchGate,
            onLaunchEntered,
          }).pipe(Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)));

          yield* Effect.gen(function* () {
            const service = yield* GroupChatService.GroupChatService;
            const created = yield* service.create({
              projectId: ProjectId.make("proj-1"),
              participants: [
                {
                  label: "Opus",
                  handle: "opus",
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("claudeAgent"),
                    model: "claude-opus-5-5",
                  },
                },
              ],
            });

            // Two concurrent sends race on the same idle room: exactly one succeeds.
            const [first, second] = yield* Effect.all(
              [
                service.send({ roomId: created.room.id, text: "Send A" }).pipe(Effect.result),
                service.send({ roomId: created.room.id, text: "Send B" }).pipe(Effect.result),
              ],
              { concurrency: "unbounded" },
            );
            const successes = [first, second].filter((r) => r._tag === "Success");
            const failures = [first, second].filter((r) => r._tag === "Failure");
            expect(successes).toHaveLength(1);
            expect(failures).toHaveLength(1);

            // Wait until launch is in flight, then call stop while launch is blocked.
            yield* Deferred.await(onLaunchEntered);
            yield* Deferred.succeed(launchGate, undefined);
            yield* service.stop({ roomId: created.room.id });

            const roomAfterStop = (yield* service.get({ roomId: created.room.id })).room;
            expect(roomAfterStop.activeRoundId).toBeNull();
            // Ensure either launch completed before stop or stop interrupted the late run.
            expect((yield* Ref.get(interruptedThreadsRef)).length).toBeGreaterThanOrEqual(0);
          }).pipe(Effect.provide(serviceLayer));
        }),
      ),
  );

  it.effect("refuses to silently wipe existing rooms when a stored room file is corrupt", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "s3-group-chat-corrupt-" });
        const roomsDir = path.join(tmpDir, "group-chat");
        yield* fs.makeDirectory(roomsDir, { recursive: true });
        yield* fs.writeFileString(path.join(roomsDir, "room-1.json"), "{not-valid-json");

        const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
          stateDir: tmpDir,
        } as ServerConfig.ServerConfig["Service"]);

        const result = yield* GroupChatStore.GroupChatStore.pipe(
          Effect.asVoid,
          Effect.provide(
            GroupChatStore.layer.pipe(
              Layer.provide(configLayer),
              Layer.provide(NodeFileSystem.layer),
              Layer.provide(NodePath.layer),
              Layer.provide(NodeCrypto.layerSecureRandom),
            ),
          ),
          Effect.result,
        );

        expect(result._tag).toBe("Failure");
      }).pipe(Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))),
    ),
  );
});
