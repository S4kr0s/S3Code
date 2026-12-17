import {
  type ChatAttachment,
  CommandId,
  GroupChatError,
  GroupChatMessageId,
  GroupChatParticipantId,
  GroupChatRoomId,
  GroupChatRoundId,
  MessageId,
  ThreadId,
  type GroupChatAskAnywayInput,
  type GroupChatAskAnywayResult,
  type GroupChatCreateInput,
  type GroupChatDeleteInput,
  type GroupChatGetInput,
  type GroupChatGetResult,
  type GroupChatHtmlRender,
  type GroupChatListInput,
  type GroupChatListResult,
  type GroupChatListStreamEvent,
  type GroupChatMessage,
  type GroupChatParticipant,
  type GroupChatParticipantDraft,
  type GroupChatPendingInteraction,
  type GroupChatReplyQuote,
  type GroupChatRoomDetail,
  type GroupChatRoomStreamEvent,
  type GroupChatSendInput,
  type GroupChatSendResult,
  type GroupChatStopInput,
  type GroupChatStopResult,
  type GroupChatTurnMode,
  type GroupChatUpdateInput,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type RunId,
} from "@t3tools/contracts";
import { htmlRenderFromToolItem, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as AttachmentClaims from "../orchestration-v2/AttachmentClaims.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import {
  buildParticipantPrompt,
  deliverySeqOf,
  extractMentionedParticipantIds,
  isPossiblePassPrefix,
  normalizeParticipants,
  parsePassResponse,
} from "./GroupChatPrompt.ts";
import * as GroupChatStore from "./GroupChatStore.ts";

const DEFAULT_ROOM_TITLE = "New group chat";
const MAX_PARTICIPANTS = 12;
const MAX_TITLE_LENGTH = 200;
const MAX_ERROR_MESSAGE_LENGTH = 240;
const WAIT_SLICE_MS = Duration.toMillis(Duration.minutes(10));
const isGroupChatError = Schema.is(GroupChatError);

interface ActiveRoundHandle {
  readonly roundId: GroupChatRoundId;
  readonly stopping: boolean;
  readonly fiber: Fiber.Fiber<void, never> | null;
  readonly runningThreads: ReadonlyMap<
    GroupChatParticipantId,
    { readonly threadId: ThreadId; readonly runId: RunId }
  >;
}

function deriveRoomTitleFromMessage(text: string): string {
  const singleLine = text.replaceAll(/\s+/g, " ").trim();
  if (singleLine.length <= 56) return singleLine || DEFAULT_ROOM_TITLE;
  return `${singleLine.slice(0, 53).trimEnd()}...`;
}

function makeExcerpt(text: string): string {
  const singleLine = text.replaceAll(/\s+/g, " ").trim();
  if (singleLine.length <= 120) return singleLine || "...";
  return `${singleLine.slice(0, 117).trimEnd()}...`;
}

function sanitizeErrorMessage(raw: string | null | undefined, fallback: string): string {
  const cleaned = (raw ?? "").replaceAll(/\s+/g, " ").trim();
  if (cleaned.length === 0) return fallback;
  if (cleaned.length <= MAX_ERROR_MESSAGE_LENGTH) return cleaned;
  return `${cleaned.slice(0, MAX_ERROR_MESSAGE_LENGTH - 3).trimEnd()}...`;
}

function extractTurnItemContent(turnItem: OrchestrationV2TurnItem): string | null {
  if (turnItem.type === "assistant_message") {
    return turnItem.text;
  }
  if (turnItem.type === "proposed_plan") {
    return turnItem.markdown;
  }
  if (turnItem.type === "dynamic_tool") {
    return sentMessageFromToolItem(turnItem) ?? null;
  }
  return null;
}

function extractTurnItemHtmlRender(turnItem: OrchestrationV2TurnItem): GroupChatHtmlRender | null {
  return turnItem.type === "dynamic_tool" ? (htmlRenderFromToolItem(turnItem) ?? null) : null;
}

function extractRunHtmlRenders(
  projection: OrchestrationV2ThreadProjection,
  runId: RunId,
): ReadonlyArray<GroupChatHtmlRender> {
  return projection.turnItems.flatMap((item) => {
    const htmlRender = item.runId === runId ? extractTurnItemHtmlRender(item) : null;
    return htmlRender === null ? [] : [htmlRender];
  });
}

function isOpenInteractionStatus(status: OrchestrationV2TurnItem["status"]): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

function extractRunAssistantText(
  projection: OrchestrationV2ThreadProjection,
  runId: RunId,
): string {
  const itemTexts = projection.turnItems
    .filter((item) => item.runId === runId)
    .map((item) => extractTurnItemContent(item)?.trim() ?? "")
    .filter((text) => text.length > 0);
  if (itemTexts.length > 0) {
    return itemTexts.join("\n\n");
  }
  const messageTexts = projection.messages
    .filter((message) => message.role === "assistant" && message.runId === runId)
    .map((message) => message.text.trim())
    .filter((text) => text.length > 0);
  return messageTexts.join("\n\n");
}

function extractRunErrorText(
  projection: OrchestrationV2ThreadProjection,
  runId: RunId,
): string | null {
  const errorItem = projection.turnItems.findLast(
    (item) => item.type === "error" && item.runId === runId,
  );
  if (
    errorItem &&
    "text" in errorItem &&
    typeof errorItem.text === "string" &&
    errorItem.text.trim().length > 0
  ) {
    return sanitizeErrorMessage(errorItem.text, "Participant turn failed.");
  }
  return null;
}

function validateParticipantDrafts(
  drafts: ReadonlyArray<GroupChatParticipantDraft>,
): Effect.Effect<void, GroupChatError> {
  if (drafts.length === 0) {
    return Effect.fail(
      new GroupChatError({
        code: "invalid_request",
        message: "A group chat requires at least one participant.",
      }),
    );
  }
  if (drafts.length > MAX_PARTICIPANTS) {
    return Effect.fail(
      new GroupChatError({
        code: "invalid_request",
        message: `A group chat supports at most ${MAX_PARTICIPANTS} participants.`,
      }),
    );
  }
  const seenIds = new Set<GroupChatParticipantId>();
  for (const draft of drafts) {
    if (draft.id === undefined) continue;
    if (seenIds.has(draft.id)) {
      return Effect.fail(
        new GroupChatError({
          code: "invalid_request",
          message: `Duplicate participant id ${draft.id}.`,
        }),
      );
    }
    seenIds.add(draft.id);
  }
  return Effect.void;
}

function validateTitle(title: string | undefined): Effect.Effect<void, GroupChatError> {
  if (title !== undefined && title.length > MAX_TITLE_LENGTH) {
    return Effect.fail(
      new GroupChatError({
        code: "invalid_request",
        message: `Room title must be at most ${MAX_TITLE_LENGTH} characters.`,
      }),
    );
  }
  return Effect.void;
}

export class GroupChatService extends Context.Service<
  GroupChatService,
  {
    readonly list: (
      input: GroupChatListInput,
    ) => Effect.Effect<GroupChatListResult, GroupChatError>;
    readonly subscribeList: Stream.Stream<GroupChatListStreamEvent, GroupChatError>;
    readonly get: (input: GroupChatGetInput) => Effect.Effect<GroupChatGetResult, GroupChatError>;
    readonly subscribeRoom: (
      input: GroupChatGetInput,
    ) => Stream.Stream<GroupChatRoomStreamEvent, GroupChatError>;
    readonly create: (
      input: GroupChatCreateInput,
    ) => Effect.Effect<GroupChatGetResult, GroupChatError>;
    readonly update: (
      input: GroupChatUpdateInput,
    ) => Effect.Effect<GroupChatGetResult, GroupChatError>;
    readonly delete: (
      input: GroupChatDeleteInput,
    ) => Effect.Effect<Record<string, never>, GroupChatError>;
    readonly send: (
      input: GroupChatSendInput,
    ) => Effect.Effect<GroupChatSendResult, GroupChatError>;
    readonly askAnyway: (
      input: GroupChatAskAnywayInput,
    ) => Effect.Effect<GroupChatAskAnywayResult, GroupChatError>;
    readonly stop: (
      input: GroupChatStopInput,
    ) => Effect.Effect<GroupChatStopResult, GroupChatError>;
  }
>()("t3/groupChat/GroupChatService") {}

const make = Effect.gen(function* () {
  const store = yield* GroupChatStore.GroupChatStore;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const eventSink = yield* EventSink.EventSinkV2;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  // The intake claims each uploaded file into the backing thread, so every participant gets a copy.
  const sendToThread = yield* ThreadMessageIntake.makeAttachmentSender;
  const intakeContext = yield* Effect.context<
    | Effect.Services<ReturnType<typeof ThreadMessageIntake.launchThread>>
    | Effect.Services<ReturnType<typeof sendToThread>>
  >();
  const instanceNonce = (yield* random.uuidV4()).slice(0, 8);
  let idCounter = 0;
  const nextIdSuffix = () => {
    idCounter += 1;
    return `${instanceNonce}-${idCounter}`;
  };

  const listPubSub = yield* PubSub.unbounded<GroupChatListStreamEvent>();
  const roomPubSub = yield* PubSub.unbounded<{
    readonly roomId: GroupChatRoomId;
    readonly event: GroupChatRoomStreamEvent;
  }>();
  const activeRoundsRef = yield* Ref.make(new Map<GroupChatRoomId, ActiveRoundHandle>());

  const emitRoomEvent = (roomId: GroupChatRoomId, event: GroupChatRoomStreamEvent) =>
    PubSub.publish(roomPubSub, { roomId, event }).pipe(Effect.asVoid);

  const emitRoomUpserted = (room: GroupChatRoomDetail) => {
    const summary = GroupChatStore.toRoomSummary(room);
    return Effect.all([
      PubSub.publish(listPubSub, { type: "room.upserted", room: summary }),
      emitRoomEvent(room.id, { type: "room.updated", room: summary }),
    ]).pipe(Effect.asVoid);
  };

  const requireRoom = Effect.fn("GroupChatService.requireRoom")(function* (
    roomId: GroupChatRoomId,
  ) {
    const room = yield* store.get(roomId);
    if (room === null) {
      return yield* new GroupChatError({
        code: "not_found",
        message: `Group chat room ${roomId} was not found.`,
      });
    }
    return room;
  });

  const updateRoom = Effect.fn("GroupChatService.updateRoom")(function* (
    roomId: GroupChatRoomId,
    fn: (room: GroupChatRoomDetail) => GroupChatRoomDetail,
  ) {
    return yield* store.updateRooms((rooms) =>
      Effect.gen(function* () {
        const current = rooms.get(roomId);
        if (current === undefined) {
          return yield* new GroupChatError({
            code: "not_found",
            message: `Group chat room ${roomId} was not found.`,
          });
        }
        const nextRoom = fn(current);
        const nextMap = new Map(rooms);
        nextMap.set(roomId, nextRoom);
        return [nextMap, nextRoom] as const;
      }),
    );
  });

  const isRoundStopping = (roomId: GroupChatRoomId, roundId: GroupChatRoundId) =>
    Ref.get(activeRoundsRef).pipe(
      Effect.map((map) => {
        const entry = map.get(roomId);
        return entry === undefined || entry.roundId !== roundId || entry.stopping;
      }),
    );

  /** Atomically registers a running thread only if this round is still active and not stopping. */
  const registerRunningThreadIfActive = (
    roomId: GroupChatRoomId,
    roundId: GroupChatRoundId,
    participantId: GroupChatParticipantId,
    threadId: ThreadId,
    runId: RunId,
  ) =>
    Ref.modify(activeRoundsRef, (map) => {
      const entry = map.get(roomId);
      if (entry === undefined || entry.roundId !== roundId || entry.stopping) {
        return [false, map] as const;
      }
      const nextMap = new Map(map);
      const nextRunning = new Map(entry.runningThreads);
      nextRunning.set(participantId, { threadId, runId });
      nextMap.set(roomId, { ...entry, runningThreads: nextRunning });
      return [true, nextMap] as const;
    });

  const unregisterRunningThread = (
    roomId: GroupChatRoomId,
    roundId: GroupChatRoundId,
    participantId: GroupChatParticipantId,
  ) =>
    Ref.update(activeRoundsRef, (map) => {
      const entry = map.get(roomId);
      if (entry === undefined || entry.roundId !== roundId) return map;
      const nextMap = new Map(map);
      const nextRunning = new Map(entry.runningThreads);
      nextRunning.delete(participantId);
      nextMap.set(roomId, { ...entry, runningThreads: nextRunning });
      return nextMap;
    });

  const cleanupBackingThreads = Effect.fn("GroupChatService.cleanupBackingThreads")(function* (
    projectId: GroupChatRoomDetail["projectId"],
    threadIds: ReadonlyArray<ThreadId>,
  ) {
    if (threadIds.length === 0) return;
    yield* Effect.forEach(
      threadIds,
      (threadId) =>
        Effect.gen(function* () {
          yield* threads
            .interruptThread({
              projectId,
              commandId: CommandId.make(`group-chat:cleanup-stop:${nextIdSuffix()}`),
              threadId,
              reason: "Group chat backing thread removed.",
            })
            .pipe(Effect.ignore);
          yield* threads
            .dispatch({
              type: "thread.delete",
              commandId: CommandId.make(`group-chat:cleanup-delete:${nextIdSuffix()}`),
              threadId,
            })
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Failed to delete orphaned group chat backing thread", {
                  threadId,
                  cause,
                }),
              ),
            );
        }),
      { concurrency: "unbounded" },
    );
  });

  const syncBackingThreadModes = Effect.fn("GroupChatService.syncBackingThreadModes")(function* (
    threadId: ThreadId,
    room: GroupChatRoomDetail,
  ) {
    const shell = yield* threads.getThreadShell(threadId).pipe(
      Effect.mapError(
        (cause) =>
          new GroupChatError({
            code: "internal",
            message: "Could not read backing thread permissions before sending.",
            cause,
          }),
      ),
    );
    if (shell === null) {
      return yield* new GroupChatError({
        code: "internal",
        message: "Backing thread is missing and could not verify room permissions.",
      });
    }
    if (shell.runtimeMode !== room.runtimeMode) {
      yield* threads
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make(`group-chat:runtime-mode:${yield* random.uuidV4()}`),
          threadId,
          runtimeMode: room.runtimeMode,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new GroupChatError({
                code: "internal",
                message: `Failed to enforce room permission mode (${room.runtimeMode}).`,
                cause,
              }),
          ),
        );
    }
    if (shell.interactionMode !== room.interactionMode) {
      yield* threads
        .dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make(`group-chat:interaction-mode:${yield* random.uuidV4()}`),
          threadId,
          interactionMode: room.interactionMode,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new GroupChatError({
                code: "internal",
                message: `Failed to enforce room interaction mode (${room.interactionMode}).`,
                cause,
              }),
          ),
        );
    }

    const verified = yield* threads.getThreadShell(threadId).pipe(
      Effect.mapError(
        (cause) =>
          new GroupChatError({
            code: "internal",
            message: "Could not verify backing thread permissions after synchronization.",
            cause,
          }),
      ),
    );
    if (
      verified === null ||
      verified.runtimeMode !== room.runtimeMode ||
      verified.interactionMode !== room.interactionMode
    ) {
      return yield* new GroupChatError({
        code: "internal",
        message: "Backing thread permissions did not match the room mode; turn aborted.",
      });
    }
  });

  const finalizeRoundCleanup = Effect.fn("GroupChatService.finalizeRoundCleanup")(function* (
    roomId: GroupChatRoomId,
    roundId: GroupChatRoundId,
  ) {
    yield* Ref.update(activeRoundsRef, (map) => {
      if (map.get(roomId)?.roundId !== roundId) return map;
      const next = new Map(map);
      next.delete(roomId);
      return next;
    });
    const endIso = DateTime.formatIso(yield* DateTime.now);
    const updated = yield* updateRoom(roomId, (current) => {
      const hasStaleRoundMessages = current.messages.some(
        (m) =>
          (m.roundId === roundId || current.activeRoundId === roundId) &&
          (m.status === "waiting" || m.status === "streaming"),
      );
      if (current.activeRoundId !== roundId && !hasStaleRoundMessages) {
        return current;
      }
      return {
        ...current,
        activeRoundId: current.activeRoundId === roundId ? null : current.activeRoundId,
        updatedAt: endIso,
        messages: current.messages.map((m) =>
          m.status === "waiting" || m.status === "streaming"
            ? {
                ...m,
                status: "interrupted" as const,
                pendingInteraction: null,
                completedAt: m.completedAt ?? endIso,
              }
            : m,
        ),
      };
    }).pipe(Effect.orElseSucceed(() => null));
    if (updated) {
      for (const message of updated.messages) {
        if (message.status === "interrupted" && message.completedAt === endIso) {
          yield* emitRoomEvent(roomId, { type: "message.upserted", message });
        }
      }
      yield* emitRoomUpserted(updated);
    }
  });

  const runSingleParticipant = Effect.fn("GroupChatService.runSingleParticipant")(
    function* (input: {
      readonly roomId: GroupChatRoomId;
      readonly roundId: GroupChatRoundId;
      readonly participantId: GroupChatParticipantId;
      readonly placeholderMessageId: GroupChatMessageId;
      readonly userMessage: GroupChatMessage;
      readonly turnMode: GroupChatTurnMode;
      readonly allowPass: boolean;
      readonly isAskAnyway?: boolean;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
    }) {
      if (yield* isRoundStopping(input.roomId, input.roundId)) {
        return;
      }

      const room = yield* store.get(input.roomId);
      if (room === null) return;
      const participant = room.participants.find((p) => p.id === input.participantId);
      if (participant === undefined) return;

      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const updatedStreaming = yield* updateRoom(input.roomId, (current) => ({
        ...current,
        updatedAt: nowIso,
        messages: current.messages.map((m) =>
          m.id === input.placeholderMessageId
            ? {
                ...m,
                status: "streaming" as const,
                error: null,
                passReason: null,
                pendingInteraction: null,
                htmlRenders: [],
              }
            : m,
        ),
      })).pipe(Effect.orElseSucceed(() => null));
      const streamingMsg = updatedStreaming?.messages.find(
        (m) => m.id === input.placeholderMessageId,
      );
      if (streamingMsg) {
        yield* emitRoomEvent(input.roomId, { type: "message.upserted", message: streamingMsg });
      }

      const latestRoom = updatedStreaming ?? room;
      const isFirstTurn = participant.backingThreadId === null;
      const placeholderMessage = latestRoom.messages.find(
        (m) => m.id === input.placeholderMessageId,
      );
      const currentMessageDeliverySeq = placeholderMessage
        ? deliverySeqOf(placeholderMessage)
        : Number.MAX_SAFE_INTEGER;
      const { prompt, maxDeliveredSeq } = buildParticipantPrompt({
        participant,
        allParticipants: latestRoom.participants,
        priorMessages: latestRoom.messages.filter((m) => m.id !== input.placeholderMessageId),
        currentUserMessage: input.userMessage,
        currentMessageSeq: currentMessageDeliverySeq,
        turnMode: input.turnMode,
        isFirstTurn,
        allowPass: input.allowPass,
        ...(input.isAskAnyway ? { isAskAnyway: true } : {}),
      });

      const commandId = CommandId.make(`group-chat:send:${yield* random.uuidV4()}`);
      const messageId = MessageId.make(`group-chat:msg:${yield* random.uuidV4()}`);

      // Capture the event cursor BEFORE dispatch so fast providers cannot emit deltas we miss.
      const preDispatchSequence =
        participant.backingThreadId === null
          ? 0
          : yield* eventSink
              .latestSequence({ threadId: participant.backingThreadId })
              .pipe(Effect.orElseSucceed(() => 0));

      const startTurn = Effect.gen(function* () {
        if (yield* isRoundStopping(input.roomId, input.roundId)) {
          return yield* new GroupChatError({
            code: "conflict",
            message: "Round was stopped before dispatch.",
          });
        }

        if (participant.backingThreadId === null) {
          const threadId = ThreadId.make(
            `group-chat:${input.roomId}:${participant.id}:${nextIdSuffix()}`,
          );
          const launched = yield* ThreadMessageIntake.launchThread({
            commandId,
            threadId,
            projectId: latestRoom.projectId,
            title: `${latestRoom.title} · ${participant.label}`,
            titleRenamed: true,
            modelSelection: participant.modelSelection,
            runtimeMode: latestRoom.runtimeMode,
            interactionMode: latestRoom.interactionMode,
            workspaceStrategy: { type: "root" },
            initialMessage: {
              messageId,
              text: prompt,
              attachments: input.attachments ?? [],
            },
            createdBy: "user",
            creationSource: "server",
            groupChat: true,
          }).pipe(Effect.provide(intakeContext));
          // Save the backingThreadId immediately once created so a later failure never orphans it.
          yield* updateRoom(input.roomId, (current) => ({
            ...current,
            participants: current.participants.map((p) =>
              p.id === participant.id ? { ...p, backingThreadId: launched.threadId } : p,
            ),
            messages: current.messages.map((m) =>
              m.id === input.placeholderMessageId
                ? { ...m, backingThreadId: launched.threadId }
                : m,
            ),
          })).pipe(Effect.ignore);

          const run = launched.projection.runs.find(
            (candidate) => candidate.userMessageId === messageId,
          );
          if (run === undefined) {
            return yield* new GroupChatError({
              code: "internal",
              message: `Participant ${participant.label} started without a run.`,
            });
          }
          return { threadId: launched.threadId, runId: run.id };
        }

        yield* syncBackingThreadModes(participant.backingThreadId, latestRoom);
        const sent = yield* sendToThread({
          retryable: false,
          projectId: latestRoom.projectId,
          commandId,
          threadId: participant.backingThreadId,
          messageId,
          text: prompt,
          attachments: input.attachments ?? [],
          modelSelection: participant.modelSelection,
          mode: "queue",
          createdBy: "user",
          creationSource: "server",
        }).pipe(Effect.provide(intakeContext));
        return { threadId: participant.backingThreadId, runId: sent.run.id };
      });

      const started = yield* startTurn.pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Group chat participant turn failed to start", {
            roomId: input.roomId,
            participantId: participant.id,
            cause,
          }),
        ),
        Effect.mapError((cause) =>
          isGroupChatError(cause)
            ? cause
            : new GroupChatError({
                code: "internal",
                message: sanitizeErrorMessage(
                  cause instanceof Error ? cause.message : String(cause),
                  "Participant turn failed to start.",
                ),
                cause,
              }),
        ),
        Effect.result,
      );

      if (started._tag === "Failure") {
        if (yield* isRoundStopping(input.roomId, input.roundId)) {
          return;
        }
        const failIso = DateTime.formatIso(yield* DateTime.now);
        const failedRoom = yield* updateRoom(input.roomId, (current) => ({
          ...current,
          updatedAt: failIso,
          messages: current.messages.map((m) =>
            m.id === input.placeholderMessageId
              ? {
                  ...m,
                  status: "failed" as const,
                  error: sanitizeErrorMessage(
                    started.failure.message,
                    "Participant turn failed to start.",
                  ),
                  pendingInteraction: null,
                  completedAt: failIso,
                }
              : m,
          ),
        })).pipe(Effect.orElseSucceed(() => null));
        const failedMsg = failedRoom?.messages.find((m) => m.id === input.placeholderMessageId);
        if (failedMsg) {
          yield* emitRoomEvent(input.roomId, { type: "message.upserted", message: failedMsg });
        }
        return;
      }

      const { threadId, runId } = started.success;
      const registered = yield* registerRunningThreadIfActive(
        input.roomId,
        input.roundId,
        participant.id,
        threadId,
        runId,
      );
      if (!registered) {
        // Stop arrived while launch/send was in flight: interrupt the provider run immediately.
        yield* threads
          .interruptThread({
            projectId: latestRoom.projectId,
            commandId: CommandId.make(`group-chat:stop-late:${nextIdSuffix()}`),
            threadId,
            runId,
            reason: "Stopped by user in group chat.",
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Failed to interrupt in-flight group chat participant run", {
                roomId: input.roomId,
                threadId,
                runId,
                cause,
              }),
            ),
          );
        return;
      }

      const linkedRoom = yield* updateRoom(input.roomId, (current) => ({
        ...current,
        participants: current.participants.map((p) =>
          p.id === participant.id ? { ...p, backingThreadId: threadId } : p,
        ),
        messages: current.messages.map((m) =>
          m.id === input.placeholderMessageId
            ? { ...m, backingThreadId: threadId, backingRunId: runId }
            : m,
        ),
      })).pipe(Effect.orElseSucceed(() => null));
      const linkedMsg = linkedRoom?.messages.find((m) => m.id === input.placeholderMessageId);
      if (linkedMsg) {
        yield* emitRoomEvent(input.roomId, { type: "message.upserted", message: linkedMsg });
      }

      const itemTextsRef = yield* Ref.make(new Map<string, string>());
      const openInteractionsRef = yield* Ref.make(new Map<string, GroupChatPendingInteraction>());
      const htmlRendersRef = yield* Ref.make(new Map<string, GroupChatHtmlRender>());
      let lastEmittedText = "";
      let lastPendingInteraction: GroupChatPendingInteraction | null = null;

      const deltaFiber = yield* eventSink
        .stream({ threadId, afterSequence: preDispatchSequence })
        .pipe(
          Stream.runForEach((stored) =>
            Effect.gen(function* () {
              if (stored.event.type !== "turn-item.updated") {
                return;
              }
              const turnItem = stored.event.payload;
              if (turnItem.runId !== runId) {
                return;
              }

              if (turnItem.type === "approval_request" || turnItem.type === "user_input_request") {
                const kind: GroupChatPendingInteraction =
                  turnItem.type === "approval_request" ? "approval" : "user-input";
                const nextInteractions = yield* Ref.updateAndGet(openInteractionsRef, (current) => {
                  const copy = new Map(current);
                  if (isOpenInteractionStatus(turnItem.status)) {
                    copy.set(turnItem.id, kind);
                  } else {
                    copy.delete(turnItem.id);
                  }
                  return copy;
                });
                const nextPending: GroupChatPendingInteraction | null =
                  Array.from(nextInteractions.values())[0] ?? null;
                if (nextPending !== lastPendingInteraction) {
                  lastPendingInteraction = nextPending;
                  const updatedRoom = yield* updateRoom(input.roomId, (current) => ({
                    ...current,
                    messages: current.messages.map((m) =>
                      m.id === input.placeholderMessageId
                        ? { ...m, pendingInteraction: nextPending }
                        : m,
                    ),
                  })).pipe(Effect.orElseSucceed(() => null));
                  const updatedMsg = updatedRoom?.messages.find(
                    (m) => m.id === input.placeholderMessageId,
                  );
                  if (updatedMsg) {
                    yield* emitRoomEvent(input.roomId, {
                      type: "message.upserted",
                      message: { ...updatedMsg, text: lastEmittedText },
                    });
                  }
                }
                return;
              }

              const htmlRender = extractTurnItemHtmlRender(turnItem);
              if (htmlRender !== null) {
                const known = (yield* Ref.get(htmlRendersRef)).get(turnItem.id);
                if (known?.attachmentId === htmlRender.attachmentId) return;
                const renders = yield* Ref.updateAndGet(htmlRendersRef, (current) =>
                  new Map(current).set(turnItem.id, htmlRender),
                );
                const updatedRoom = yield* updateRoom(input.roomId, (current) => ({
                  ...current,
                  messages: current.messages.map((m) =>
                    m.id === input.placeholderMessageId
                      ? { ...m, htmlRenders: Array.from(renders.values()) }
                      : m,
                  ),
                })).pipe(Effect.orElseSucceed(() => null));
                const updatedMsg = updatedRoom?.messages.find(
                  (m) => m.id === input.placeholderMessageId,
                );
                if (updatedMsg) {
                  yield* emitRoomEvent(input.roomId, {
                    type: "message.upserted",
                    message: { ...updatedMsg, text: lastEmittedText },
                  });
                }
                return;
              }

              const content = extractTurnItemContent(turnItem);
              if (content === null) {
                return;
              }

              const nextMap = yield* Ref.updateAndGet(itemTextsRef, (current) => {
                const copy = new Map(current);
                copy.set(turnItem.id, content);
                return copy;
              });
              const combined = Array.from(nextMap.values())
                .map((part) => part.trim())
                .filter((part) => part.length > 0)
                .join("\n\n");
              if (combined === lastEmittedText) return;
              if (input.allowPass && isPossiblePassPrefix(combined)) return;

              if (combined.startsWith(lastEmittedText)) {
                const delta = combined.slice(lastEmittedText.length);
                lastEmittedText = combined;
                yield* emitRoomEvent(input.roomId, {
                  type: "message.delta",
                  roomId: input.roomId,
                  messageId: input.placeholderMessageId,
                  delta,
                });
              } else {
                lastEmittedText = combined;
                const snapshot = yield* store.get(input.roomId);
                const msg = snapshot?.messages.find((m) => m.id === input.placeholderMessageId);
                if (msg) {
                  yield* emitRoomEvent(input.roomId, {
                    type: "message.upserted",
                    message: { ...msg, text: combined },
                  });
                }
              }
            }),
          ),
          Effect.ignore,
          Effect.forkChild,
        );

      const waitLoop = Effect.gen(function* () {
        while (true) {
          const waited = yield* threads.waitForThread({
            projectId: latestRoom.projectId,
            threadId,
            runId,
            timeoutMs: WAIT_SLICE_MS,
          });
          if (!waited.timedOut) {
            return waited.run;
          }
        }
      });

      const waitOutcome = yield* waitLoop.pipe(
        Effect.ensuring(
          Effect.all([
            Fiber.interrupt(deltaFiber).pipe(Effect.ignore),
            unregisterRunningThread(input.roomId, input.roundId, participant.id),
          ]).pipe(Effect.asVoid),
        ),
        Effect.result,
      );

      const doneIso = DateTime.formatIso(yield* DateTime.now);
      const projection = yield* threads
        .getThreadProjection(threadId)
        .pipe(Effect.orElseSucceed(() => null));

      const finalText = projection ? extractRunAssistantText(projection, runId) : lastEmittedText;
      const runError = projection ? extractRunErrorText(projection, runId) : null;
      const htmlRenders = projection
        ? extractRunHtmlRenders(projection, runId)
        : Array.from((yield* Ref.get(htmlRendersRef)).values());

      let finalStatus: GroupChatMessage["status"] = "completed";
      let finalPassReason: string | null = null;
      let finalError: string | null = null;
      let storedText = finalText;

      if (waitOutcome._tag === "Failure") {
        yield* Effect.logWarning("Group chat participant wait failed", {
          roomId: input.roomId,
          participantId: participant.id,
          threadId,
          runId,
          cause: waitOutcome.failure,
        });
        finalStatus = "failed";
        finalError = sanitizeErrorMessage(
          waitOutcome.failure instanceof Error
            ? waitOutcome.failure.message
            : String(waitOutcome.failure),
          "Participant turn failed.",
        );
      } else {
        const run = waitOutcome.success;
        if (run === null) {
          finalStatus = "failed";
          finalError = "Backing turn ended without a run record.";
        } else if (run.status === "interrupted" || run.status === "cancelled") {
          finalStatus = "interrupted";
        } else if (run.status === "failed") {
          finalStatus = "failed";
          finalError = runError ?? "Participant turn failed.";
        } else if (input.allowPass) {
          const pass = parsePassResponse(finalText);
          if (pass.passed) {
            finalStatus = "passed";
            finalPassReason = pass.reason;
            storedText = "";
          }
        }
      }

      const finishedRoom = yield* updateRoom(input.roomId, (current) => ({
        ...current,
        updatedAt: doneIso,
        participants: current.participants.map((p) =>
          p.id === participant.id
            ? {
                ...p,
                backingThreadId: threadId,
                lastSeenSeq:
                  finalStatus === "completed" || finalStatus === "passed"
                    ? Math.max(p.lastSeenSeq, maxDeliveredSeq)
                    : p.lastSeenSeq,
              }
            : p,
        ),
        messages: current.messages.map((m) =>
          m.id === input.placeholderMessageId
            ? {
                ...m,
                status: finalStatus,
                text: storedText,
                passReason: finalPassReason,
                error: finalError,
                pendingInteraction: null,
                htmlRenders,
                backingThreadId: threadId,
                backingRunId: runId,
                completedAt: doneIso,
              }
            : m,
        ),
      })).pipe(Effect.orElseSucceed(() => null));

      const finalizedMessage = finishedRoom?.messages.find(
        (m) => m.id === input.placeholderMessageId,
      );
      if (finalizedMessage) {
        yield* emitRoomEvent(input.roomId, { type: "message.upserted", message: finalizedMessage });
      }
      if (finishedRoom) {
        yield* emitRoomUpserted(finishedRoom);
      }
    },
  );

  const launchRoundFiber = Effect.fn("GroupChatService.launchRoundFiber")(function* (
    roomId: GroupChatRoomId,
    roundId: GroupChatRoundId,
    body: Effect.Effect<void, never, never>,
  ) {
    const readyGate = yield* Deferred.make<void>();
    const wrapped = Deferred.await(readyGate).pipe(
      Effect.andThen(body),
      Effect.ensuring(finalizeRoundCleanup(roomId, roundId)),
      Effect.ignore,
    );
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* Ref.update(activeRoundsRef, (map) => {
          const next = new Map(map);
          next.set(roomId, {
            roundId,
            stopping: false,
            fiber: null,
            runningThreads: new Map(),
          });
          return next;
        });
        const fiber = yield* Effect.forkIn(wrapped, scope);
        yield* Ref.update(activeRoundsRef, (map) => {
          const entry = map.get(roomId);
          if (entry === undefined || entry.roundId !== roundId) return map;
          const next = new Map(map);
          next.set(roomId, { ...entry, fiber });
          return next;
        });
        yield* Deferred.succeed(readyGate, undefined);
      }),
    );
  });

  const stop = Effect.fn("GroupChatService.stop")(function* (
    input: GroupChatStopInput,
  ): Effect.fn.Return<GroupChatStopResult, GroupChatError> {
    const room = yield* requireRoom(input.roomId);
    // Mark stopping first without removing the handle so late launches see `stopping: true`.
    const active = yield* Ref.modify(activeRoundsRef, (map) => {
      const existing = map.get(input.roomId) ?? null;
      if (existing === null) return [null, map] as const;
      const next = new Map(map);
      next.set(input.roomId, { ...existing, stopping: true });
      return [existing, next] as const;
    });

    let stopped = 0;
    if (active !== null) {
      const runningEntries = Array.from(active.runningThreads.values());
      const interruptResults = yield* Effect.forEach(
        runningEntries,
        ({ threadId, runId }) =>
          threads
            .interruptThread({
              projectId: room.projectId,
              commandId: CommandId.make(`group-chat:stop:${nextIdSuffix()}`),
              threadId,
              runId,
              reason: "Stopped by user in group chat.",
            })
            .pipe(
              Effect.as(true),
              Effect.catch((cause) =>
                Effect.logWarning("Failed to interrupt group chat backing thread", {
                  roomId: input.roomId,
                  threadId,
                  runId,
                  cause,
                }).pipe(Effect.as(false)),
              ),
            ),
        { concurrency: "unbounded" },
      );
      stopped = interruptResults.filter(Boolean).length;
      if (active.fiber !== null) {
        yield* Fiber.interrupt(active.fiber).pipe(Effect.ignore);
      }
      yield* finalizeRoundCleanup(input.roomId, active.roundId);
    } else if (room.activeRoundId !== null) {
      yield* finalizeRoundCleanup(input.roomId, room.activeRoundId);
    }

    return { stopped };
  });

  const list = Effect.fn("GroupChatService.list")(function* (input: GroupChatListInput) {
    const all = yield* store.list();
    const filtered = all.filter((room) => {
      if (!input.includeArchived && room.archivedAt !== null) return false;
      if (input.projectId !== undefined && room.projectId !== input.projectId) return false;
      return true;
    });
    return { rooms: filtered };
  });

  const subscribeList: Stream.Stream<GroupChatListStreamEvent, GroupChatError> = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(listPubSub);
      const rooms = yield* store.list();
      const snapshot: GroupChatListStreamEvent = {
        type: "snapshot",
        rooms: rooms.filter((room) => room.archivedAt === null),
      };
      return Stream.concat(Stream.make(snapshot), Stream.fromSubscription(subscription));
    }),
  );

  const get = Effect.fn("GroupChatService.get")(function* (input: GroupChatGetInput) {
    const room = yield* requireRoom(input.roomId);
    return { room };
  });

  const subscribeRoom = (
    input: GroupChatGetInput,
  ): Stream.Stream<GroupChatRoomStreamEvent, GroupChatError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(roomPubSub);
        const room = yield* requireRoom(input.roomId);
        const snapshot: GroupChatRoomStreamEvent = { type: "snapshot", room };
        return Stream.concat(
          Stream.make(snapshot),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((entry) => entry.roomId === input.roomId),
            Stream.map((entry) => entry.event),
          ),
        );
      }),
    );

  const create = Effect.fn("GroupChatService.create")(function* (input: GroupChatCreateInput) {
    yield* validateParticipantDrafts(input.participants);
    yield* validateTitle(input.title);
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const roomId = GroupChatRoomId.make(`room:${yield* random.uuidV4()}`);
    const participants = normalizeParticipants({
      drafts: input.participants,
      allocateId: () => GroupChatParticipantId.make(`participant:${nextIdSuffix()}`),
    });
    const room: GroupChatRoomDetail = {
      id: roomId,
      projectId: input.projectId,
      title: input.title ?? DEFAULT_ROOM_TITLE,
      participants: [...participants],
      runtimeMode: input.runtimeMode ?? "approval-required",
      interactionMode: input.interactionMode ?? "default",
      turnMode: input.turnMode ?? "parallel",
      activeRoundId: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      archivedAt: null,
      messages: [],
    };
    yield* store.updateRooms((rooms) => {
      const next = new Map(rooms);
      next.set(roomId, room);
      return [next, room] as const;
    });
    yield* emitRoomUpserted(room);
    return { room };
  });

  const update = Effect.fn("GroupChatService.update")(function* (input: GroupChatUpdateInput) {
    if (input.participants !== undefined) {
      yield* validateParticipantDrafts(input.participants);
    }
    yield* validateTitle(input.title);
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const { updated, removedBackingThreadIds } = yield* store.updateRooms((rooms) =>
      Effect.gen(function* () {
        const current = rooms.get(input.roomId);
        if (current === undefined) {
          return yield* new GroupChatError({
            code: "not_found",
            message: `Group chat room ${input.roomId} was not found.`,
          });
        }
        if (input.participants !== undefined && current.activeRoundId !== null) {
          return yield* new GroupChatError({
            code: "conflict",
            message: "Stop or wait for the current round before changing room participants.",
          });
        }

        const nextParticipants =
          input.participants !== undefined
            ? [
                ...normalizeParticipants({
                  drafts: input.participants,
                  existing: current.participants,
                  allocateId: () => GroupChatParticipantId.make(`participant:${nextIdSuffix()}`),
                }),
              ]
            : current.participants;

        const keptThreadIds = new Set(
          nextParticipants
            .map((p) => p.backingThreadId)
            .filter((id): id is ThreadId => id !== null),
        );
        const removedThreads = current.participants
          .map((p) => p.backingThreadId)
          .filter((id): id is ThreadId => id !== null && !keptThreadIds.has(id));

        const nextRoom: GroupChatRoomDetail = {
          ...current,
          title: input.title ?? current.title,
          participants: nextParticipants,
          runtimeMode: input.runtimeMode ?? current.runtimeMode,
          interactionMode: input.interactionMode ?? current.interactionMode,
          turnMode: input.turnMode ?? current.turnMode,
          archivedAt:
            input.archived === undefined ? current.archivedAt : input.archived ? nowIso : null,
          updatedAt: nowIso,
        };
        const nextMap = new Map(rooms);
        nextMap.set(input.roomId, nextRoom);
        return [nextMap, { updated: nextRoom, removedBackingThreadIds: removedThreads }] as const;
      }),
    );

    if (removedBackingThreadIds.length > 0) {
      yield* cleanupBackingThreads(updated.projectId, removedBackingThreadIds);
    }
    yield* emitRoomUpserted(updated);
    return { room: updated };
  });

  const remove = Effect.fn("GroupChatService.delete")(function* (input: GroupChatDeleteInput) {
    const existing = yield* store.get(input.roomId);
    yield* stop({ roomId: input.roomId }).pipe(Effect.ignore);
    yield* store.updateRooms((rooms) => {
      const next = new Map(rooms);
      next.delete(input.roomId);
      return [next, undefined] as const;
    });
    if (existing !== null) {
      const backingThreadIds = existing.participants
        .map((p) => p.backingThreadId)
        .filter((id): id is ThreadId => id !== null);
      yield* cleanupBackingThreads(existing.projectId, backingThreadIds);
    }
    yield* Effect.all([
      PubSub.publish(listPubSub, { type: "room.deleted", roomId: input.roomId }),
      emitRoomEvent(input.roomId, { type: "room.deleted", roomId: input.roomId }),
    ]);
    return {};
  });

  const send = Effect.fn("GroupChatService.send")(function* (input: GroupChatSendInput) {
    const attachments = input.attachments ?? [];
    yield* AttachmentClaims.validateAttachmentLimits(attachments).pipe(
      Effect.mapError(
        (error) => new GroupChatError({ code: "invalid_request", message: error.message }),
      ),
    );
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const roundId = GroupChatRoundId.make(`round:${yield* random.uuidV4()}`);
    const userMessageId = GroupChatMessageId.make(`gmsg:${yield* random.uuidV4()}`);

    const committed = yield* store.updateRooms((rooms) =>
      Effect.gen(function* () {
        const room = rooms.get(input.roomId);
        if (room === undefined) {
          return yield* new GroupChatError({
            code: "not_found",
            message: `Group chat room ${input.roomId} was not found.`,
          });
        }
        if (room.activeRoundId !== null) {
          return yield* new GroupChatError({
            code: "conflict",
            message:
              "Wait for the current round to finish or stop it before sending another message.",
          });
        }

        const turnMode = input.turnMode ?? room.turnMode;
        let replyTo: GroupChatReplyQuote | null = null;
        let replyTargetParticipantId: GroupChatParticipantId | null = null;
        if (input.replyToMessageId !== undefined) {
          const referenced = room.messages.find((m) => m.id === input.replyToMessageId);
          if (referenced !== undefined) {
            replyTo = {
              messageId: referenced.id,
              participantId: referenced.participantId,
              authorLabel: referenced.authorLabel,
              excerpt: makeExcerpt(referenced.text),
            };
            replyTargetParticipantId = referenced.participantId;
          }
        }

        const participantById = new Map(room.participants.map((p) => [p.id, p]));
        const activeParticipants = room.participants.filter((p) => p.active);
        const mentionedIds = extractMentionedParticipantIds(input.text, room.participants);

        let targets: ReadonlyArray<GroupChatParticipant>;
        let direct: boolean;

        if (input.targetParticipantIds !== undefined) {
          const seen = new Set<GroupChatParticipantId>();
          const explicit: Array<GroupChatParticipant> = [];
          for (const id of input.targetParticipantIds) {
            if (seen.has(id)) continue;
            seen.add(id);
            const participant = participantById.get(id);
            if (participant === undefined) {
              return yield* new GroupChatError({
                code: "invalid_request",
                message: `Unknown target participant ${id}.`,
              });
            }
            explicit.push(participant);
          }
          if (explicit.length === 0) {
            return yield* new GroupChatError({
              code: "invalid_request",
              message: "Select at least one participant to respond.",
            });
          }
          targets = explicit;
          direct = targets.length <= 1 || targets.length < room.participants.length;
        } else if (
          replyTargetParticipantId !== null &&
          participantById.has(replyTargetParticipantId)
        ) {
          targets = [participantById.get(replyTargetParticipantId)!];
          direct = true;
        } else if (mentionedIds.length > 0) {
          targets = mentionedIds
            .map((id) => participantById.get(id))
            .filter((p): p is GroupChatParticipant => p !== undefined);
          direct = true;
        } else {
          if (activeParticipants.length === 0) {
            return yield* new GroupChatError({
              code: "invalid_request",
              message: "Select at least one participant to respond.",
            });
          }
          targets = activeParticipants;
          direct = targets.length <= 1;
        }

        const allowPass = !direct && targets.length > 1;
        const lastSeq = room.messages.reduce((max, m) => Math.max(max, deliverySeqOf(m)), 0);
        const userMessage: GroupChatMessage = {
          id: userMessageId,
          roomId: room.id,
          seq: lastSeq + 1,
          roundId,
          role: "user",
          participantId: null,
          authorLabel: "You",
          modelSelection: null,
          replyTo,
          turnMode,
          direct,
          targetParticipantIds: targets.map((t) => t.id),
          status: "completed",
          text: input.text,
          ...(attachments.length > 0
            ? {
                attachments: attachments.map(({ type, name, mimeType, sizeBytes }) => ({
                  type,
                  name,
                  mimeType,
                  sizeBytes,
                })),
              }
            : {}),
          passReason: null,
          error: null,
          pendingInteraction: null,
          backingThreadId: null,
          backingRunId: null,
          createdAt: nowIso,
          completedAt: nowIso,
        };

        const placeholders: Array<GroupChatMessage> = targets.map((target, index) => ({
          id: GroupChatMessageId.make(`gmsg:${nextIdSuffix()}`),
          roomId: room.id,
          seq: lastSeq + 2 + index,
          roundId,
          role: "participant",
          participantId: target.id,
          authorLabel: target.label,
          modelSelection: target.modelSelection,
          replyTo: null,
          turnMode,
          direct,
          targetParticipantIds: [],
          status: turnMode === "parallel" || index === 0 ? "streaming" : "waiting",
          text: "",
          passReason: null,
          error: null,
          pendingInteraction: null,
          backingThreadId: target.backingThreadId,
          backingRunId: null,
          createdAt: nowIso,
          completedAt: null,
        }));

        const nextTitle =
          room.messages.length === 0 && room.title === DEFAULT_ROOM_TITLE
            ? deriveRoomTitleFromMessage(input.text)
            : room.title;

        const nextRoom: GroupChatRoomDetail = {
          ...room,
          title: nextTitle,
          turnMode,
          activeRoundId: roundId,
          updatedAt: nowIso,
          messages: [...room.messages, userMessage, ...placeholders],
        };
        const nextMap = new Map(rooms);
        nextMap.set(room.id, nextRoom);
        return [
          nextMap,
          { room: nextRoom, userMessage, placeholders, targets, turnMode, allowPass },
        ] as const;
      }),
    );

    yield* emitRoomEvent(committed.room.id, {
      type: "message.upserted",
      message: committed.userMessage,
    });
    for (const placeholder of committed.placeholders) {
      yield* emitRoomEvent(committed.room.id, { type: "message.upserted", message: placeholder });
    }
    yield* emitRoomUpserted(committed.room);

    const roundBody = Effect.forEach(
      committed.targets.map((target, index) => ({
        target,
        placeholder: committed.placeholders[index]!,
      })),
      ({ target, placeholder }) =>
        runSingleParticipant({
          roomId: committed.room.id,
          roundId,
          participantId: target.id,
          placeholderMessageId: placeholder.id,
          userMessage: committed.userMessage,
          turnMode: committed.turnMode,
          allowPass: committed.allowPass,
          attachments,
        }),
      { concurrency: committed.turnMode === "parallel" ? "unbounded" : 1 },
    ).pipe(Effect.asVoid);

    yield* launchRoundFiber(committed.room.id, roundId, roundBody);
    return { roundId, userMessage: committed.userMessage };
  });

  const askAnyway = Effect.fn("GroupChatService.askAnyway")(function* (
    input: GroupChatAskAnywayInput,
  ) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const roundId = GroupChatRoundId.make(`round:${yield* random.uuidV4()}`);

    const committed = yield* store.updateRooms((rooms) =>
      Effect.gen(function* () {
        const room = rooms.get(input.roomId);
        if (room === undefined) {
          return yield* new GroupChatError({
            code: "not_found",
            message: `Group chat room ${input.roomId} was not found.`,
          });
        }
        if (room.activeRoundId !== null) {
          return yield* new GroupChatError({
            code: "conflict",
            message: "Wait for the current round to finish before asking a passed participant.",
          });
        }
        const targetMessage = room.messages.find((m) => m.id === input.messageId);
        if (
          targetMessage === undefined ||
          targetMessage.role !== "participant" ||
          targetMessage.participantId === null
        ) {
          return yield* new GroupChatError({
            code: "not_found",
            message: `Participant message ${input.messageId} was not found.`,
          });
        }
        if (
          targetMessage.status !== "passed" &&
          targetMessage.status !== "failed" &&
          targetMessage.status !== "interrupted"
        ) {
          return yield* new GroupChatError({
            code: "invalid_request",
            message: "Only passed, failed, or interrupted participant messages can be re-asked.",
          });
        }
        const participant = room.participants.find((p) => p.id === targetMessage.participantId);
        if (participant === undefined) {
          return yield* new GroupChatError({
            code: "not_found",
            message: "That participant is no longer in this room.",
          });
        }
        const userMessage = room.messages.find(
          (m) => m.roundId === targetMessage.roundId && m.role === "user",
        );
        if (userMessage === undefined) {
          return yield* new GroupChatError({
            code: "not_found",
            message: "Original prompt for that round was not found.",
          });
        }

        // Assign a fresh deliverySeq so peers whose lastSeenSeq passed the original seq still see
        // the replacement on their next turn, while keeping seq intact for in-place UI rendering.
        const freshDeliverySeq =
          room.messages.reduce((max, m) => Math.max(max, deliverySeqOf(m)), 0) + 1;
        const restarted: GroupChatMessage = {
          ...targetMessage,
          deliverySeq: freshDeliverySeq,
          status: "streaming",
          direct: true,
          text: "",
          passReason: null,
          error: null,
          pendingInteraction: null,
          completedAt: null,
        };
        const nextRoom: GroupChatRoomDetail = {
          ...room,
          activeRoundId: roundId,
          updatedAt: nowIso,
          messages: room.messages.map((m) => (m.id === targetMessage.id ? restarted : m)),
        };
        const nextMap = new Map(rooms);
        nextMap.set(room.id, nextRoom);
        return [
          nextMap,
          { room: nextRoom, restarted, userMessage, participantId: participant.id },
        ] as const;
      }),
    );

    yield* emitRoomEvent(committed.room.id, {
      type: "message.upserted",
      message: committed.restarted,
    });
    yield* emitRoomUpserted(committed.room);

    const body = runSingleParticipant({
      roomId: committed.room.id,
      roundId,
      participantId: committed.participantId,
      placeholderMessageId: committed.restarted.id,
      userMessage: committed.userMessage,
      turnMode: "sequential",
      allowPass: false,
      isAskAnyway: true,
    });
    yield* launchRoundFiber(committed.room.id, roundId, body);
    return { message: committed.restarted };
  });

  return GroupChatService.of({
    list,
    subscribeList,
    get,
    subscribeRoom,
    create,
    update,
    delete: remove,
    send,
    askAnyway,
    stop,
  });
});

export const layer = Layer.effect(GroupChatService, make);
