import {
  GroupChatError,
  GroupChatRoomDetail,
  GroupChatRoomId,
  type GroupChatRoomSummary,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerConfig from "../config.ts";

const GroupChatPersistedRoom = Schema.Struct({
  version: Schema.Literal(1),
  room: GroupChatRoomDetail,
});

const LegacyGroupChatPersistedState = Schema.Struct({
  version: Schema.Literal(1),
  rooms: Schema.Array(GroupChatRoomDetail),
});

const GroupChatPersistedRoomJson = Schema.fromJsonString(GroupChatPersistedRoom);
const decodePersistedRoomJson = Schema.decodeUnknownEffect(GroupChatPersistedRoomJson);
const encodePersistedRoomJson = Schema.encodeEffect(GroupChatPersistedRoomJson);

const LegacyGroupChatPersistedStateJson = Schema.fromJsonString(LegacyGroupChatPersistedState);
const decodeLegacyStateJson = Schema.decodeUnknownEffect(LegacyGroupChatPersistedStateJson);

export function toRoomSummary(room: GroupChatRoomDetail): GroupChatRoomSummary {
  const { messages: _messages, ...summary } = room;
  return summary;
}

function recoverInterruptedRoom(
  room: GroupChatRoomDetail,
  recoveredAt: string,
): GroupChatRoomDetail {
  const hasInFlight =
    room.activeRoundId !== null ||
    room.messages.some((m) => m.status === "waiting" || m.status === "streaming");
  if (!hasInFlight) return room;
  return {
    ...room,
    activeRoundId: null,
    messages: room.messages.map((message) =>
      message.status === "waiting" || message.status === "streaming"
        ? {
            ...message,
            status: "interrupted" as const,
            pendingInteraction: null,
            completedAt: message.completedAt ?? recoveredAt,
          }
        : message,
    ),
  };
}

export class GroupChatStore extends Context.Service<
  GroupChatStore,
  {
    readonly list: () => Effect.Effect<ReadonlyArray<GroupChatRoomSummary>>;
    readonly get: (roomId: GroupChatRoomId) => Effect.Effect<GroupChatRoomDetail | null>;
    readonly updateRooms: <A>(
      updater: (
        rooms: ReadonlyMap<GroupChatRoomId, GroupChatRoomDetail>,
      ) =>
        | readonly [ReadonlyMap<GroupChatRoomId, GroupChatRoomDetail>, A]
        | Effect.Effect<
            readonly [ReadonlyMap<GroupChatRoomId, GroupChatRoomDetail>, A],
            GroupChatError
          >,
    ) => Effect.Effect<A, GroupChatError>;
  }
>()("t3/groupChat/GroupChatStore") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const roomsDir = path.join(config.stateDir, "group-chat");
  const legacyFilePath = path.join(config.stateDir, "group-chat.json");
  const lock = yield* Semaphore.make(1);

  const roomFilePath = (roomId: GroupChatRoomId) =>
    path.join(roomsDir, `${encodeURIComponent(roomId)}.json`);

  const persistRoomFile = Effect.fn("GroupChatStore.persistRoomFile")(function* (
    room: GroupChatRoomDetail,
  ) {
    const encoded = yield* encodePersistedRoomJson({
      version: 1,
      room,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new GroupChatError({
            code: "internal",
            message: "Failed to encode group chat room.",
            cause,
          }),
      ),
    );
    const targetPath = roomFilePath(room.id);
    const suffix = yield* random.uuidV4();
    const tmpPath = `${targetPath}.${suffix}.tmp`;
    yield* fs.makeDirectory(roomsDir, { recursive: true }).pipe(
      Effect.flatMap(() => fs.writeFileString(tmpPath, encoded)),
      Effect.flatMap(() => fs.rename(tmpPath, targetPath)),
      Effect.tapError(() => fs.remove(tmpPath).pipe(Effect.ignore)),
      Effect.mapError(
        (cause) =>
          new GroupChatError({
            code: "internal",
            message: "Failed to persist group chat room.",
            cause,
          }),
      ),
    );
  });

  const removeRoomFile = Effect.fn("GroupChatStore.removeRoomFile")(function* (
    roomId: GroupChatRoomId,
  ) {
    const targetPath = roomFilePath(roomId);
    const exists = yield* fs.exists(targetPath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return;
    yield* fs.remove(targetPath).pipe(
      Effect.mapError(
        (cause) =>
          new GroupChatError({
            code: "internal",
            message: "Failed to delete group chat room file.",
            cause,
          }),
      ),
    );
  });

  const loadInitial = Effect.fn("GroupChatStore.loadInitial")(function* () {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const rooms = new Map<GroupChatRoomId, GroupChatRoomDetail>();

    const dirExists = yield* fs.exists(roomsDir).pipe(
      Effect.mapError(
        (cause) =>
          new GroupChatError({
            code: "internal",
            message: "Failed to inspect group chat storage directory.",
            cause,
          }),
      ),
    );

    if (dirExists) {
      const entries = yield* fs.readDirectory(roomsDir).pipe(
        Effect.mapError(
          (cause) =>
            new GroupChatError({
              code: "internal",
              message: "Failed to list group chat storage directory.",
              cause,
            }),
        ),
      );
      for (const entry of entries) {
        if (!entry.endsWith(".json")) continue;
        const entryPath = path.join(roomsDir, entry);
        const raw = yield* fs.readFileString(entryPath).pipe(
          Effect.mapError(
            (cause) =>
              new GroupChatError({
                code: "internal",
                message: `Failed to read group chat room file ${entry}.`,
                cause,
              }),
          ),
        );
        const decoded = yield* decodePersistedRoomJson(raw).pipe(
          Effect.mapError(
            (cause) =>
              new GroupChatError({
                code: "internal",
                message: `Invalid group chat room file ${entry}.`,
                cause,
              }),
          ),
        );
        // Rooms no longer use plan mode: it kept Claude from showing visuals in supervised rooms.
        const room =
          decoded.room.interactionMode === "plan"
            ? { ...decoded.room, interactionMode: "default" as const }
            : decoded.room;
        const recovered = recoverInterruptedRoom(room, nowIso);
        rooms.set(recovered.id, recovered);
      }
      return rooms;
    }

    const legacyExists = yield* fs.exists(legacyFilePath).pipe(
      Effect.mapError(
        (cause) =>
          new GroupChatError({
            code: "internal",
            message: "Failed to inspect legacy group chat store.",
            cause,
          }),
      ),
    );
    if (!legacyExists) return rooms;

    const raw = yield* fs.readFileString(legacyFilePath).pipe(
      Effect.mapError(
        (cause) =>
          new GroupChatError({
            code: "internal",
            message: "Failed to read legacy group-chat.json.",
            cause,
          }),
      ),
    );
    const decoded = yield* decodeLegacyStateJson(raw).pipe(
      Effect.mapError(
        (cause) =>
          new GroupChatError({
            code: "internal",
            message: "Invalid legacy group-chat.json.",
            cause,
          }),
      ),
    );
    for (const room of decoded.rooms) {
      const recovered = recoverInterruptedRoom(room, nowIso);
      rooms.set(recovered.id, recovered);
      yield* persistRoomFile(recovered);
    }
    return rooms;
  });

  const roomsRef = yield* Ref.make<ReadonlyMap<GroupChatRoomId, GroupChatRoomDetail>>(
    yield* loadInitial(),
  );

  const list = Effect.fn("GroupChatStore.list")(function* () {
    const rooms = yield* Ref.get(roomsRef);
    return Array.from(rooms.values())
      .map(toRoomSummary)
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  });

  const get = Effect.fn("GroupChatStore.get")(function* (roomId: GroupChatRoomId) {
    const rooms = yield* Ref.get(roomsRef);
    return rooms.get(roomId) ?? null;
  });

  const updateRooms = Effect.fn("GroupChatStore.updateRooms")(function* <A>(
    updater: (
      rooms: ReadonlyMap<GroupChatRoomId, GroupChatRoomDetail>,
    ) =>
      | readonly [ReadonlyMap<GroupChatRoomId, GroupChatRoomDetail>, A]
      | Effect.Effect<
          readonly [ReadonlyMap<GroupChatRoomId, GroupChatRoomDetail>, A],
          GroupChatError
        >,
  ) {
    return yield* lock.withPermits(1)(
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(roomsRef);
          const evaluated = updater(current);
          const [next, result] = Effect.isEffect(evaluated) ? yield* restore(evaluated) : evaluated;

          const changedRooms: Array<GroupChatRoomDetail> = [];
          const removedRoomIds: Array<GroupChatRoomId> = [];

          for (const [id, room] of next) {
            if (current.get(id) !== room) {
              changedRooms.push(room);
            }
          }
          for (const id of current.keys()) {
            if (!next.has(id)) {
              removedRoomIds.push(id);
            }
          }

          for (const room of changedRooms) {
            yield* persistRoomFile(room);
          }
          for (const id of removedRoomIds) {
            yield* removeRoomFile(id);
          }

          yield* Ref.set(roomsRef, next);
          return result;
        }),
      ),
    );
  });

  return GroupChatStore.of({ list, get, updateRooms });
});

export const layer = Layer.effect(GroupChatStore, make);
