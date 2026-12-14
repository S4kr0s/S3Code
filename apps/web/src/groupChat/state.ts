import {
  WS_METHODS,
  type GroupChatListStreamEvent,
  type GroupChatParticipantDraft,
  type GroupChatRoomDetail,
  type GroupChatRoomStreamEvent,
  type GroupChatRoomSummary,
  type ModelSelection,
  type ProviderOptionSelection,
  type SelectProviderOptionDescriptor,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import * as Stream from "effect/Stream";

import { connectionAtomRuntime } from "../connection/runtime";

const LAST_LINEUP_STORAGE_KEY = "s3code:group-chat:last-lineup";
const REASONING_OPTION_IDS = new Set(["effort", "reasoningEffort", "thought_level", "variant"]);

function reduceListEvent(
  current: ReadonlyArray<GroupChatRoomSummary>,
  event: GroupChatListStreamEvent,
): ReadonlyArray<GroupChatRoomSummary> {
  switch (event.type) {
    case "snapshot":
      return event.rooms;
    case "room.upserted": {
      if (event.room.archivedAt !== null) {
        return current.filter((room) => room.id !== event.room.id);
      }
      const next = [event.room, ...current.filter((room) => room.id !== event.room.id)];
      return next.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }
    case "room.deleted":
      return current.filter((room) => room.id !== event.roomId);
  }
}

function reduceRoomEvent(
  current: GroupChatRoomDetail | null,
  event: GroupChatRoomStreamEvent,
): GroupChatRoomDetail | null {
  switch (event.type) {
    case "snapshot":
      return event.room;
    case "room.updated":
      return current === null ? null : { ...current, ...event.room };
    case "message.upserted": {
      if (current === null) return null;
      const exists = current.messages.some((message) => message.id === event.message.id);
      const messages = exists
        ? current.messages.map((message) =>
            message.id === event.message.id ? event.message : message,
          )
        : [...current.messages, event.message].toSorted((a, b) => a.seq - b.seq);
      return { ...current, messages };
    }
    case "message.delta": {
      if (current === null) return null;
      return {
        ...current,
        messages: current.messages.map((message) =>
          message.id === event.messageId
            ? { ...message, text: `${message.text}${event.delta}` }
            : message,
        ),
      };
    }
    case "room.deleted":
      return null;
  }
}

export const groupChatList = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:group-chat:list",
  tag: WS_METHODS.groupChatSubscribeList,
  transform: (stream) =>
    Stream.scan(stream, (): ReadonlyArray<GroupChatRoomSummary> => [], reduceListEvent).pipe(
      Stream.drop(1),
    ),
});

export const groupChatRoom = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:group-chat:room",
  tag: WS_METHODS.groupChatSubscribeRoom,
  transform: (stream) =>
    Stream.scan(stream, (): GroupChatRoomDetail | null => null, reduceRoomEvent).pipe(
      Stream.drop(1),
    ),
});

export const groupChatCreate = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:group-chat:create",
  tag: WS_METHODS.groupChatCreate,
});

export const groupChatUpdate = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:group-chat:update",
  tag: WS_METHODS.groupChatUpdate,
});

export const groupChatDelete = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:group-chat:delete",
  tag: WS_METHODS.groupChatDelete,
});

export const groupChatSend = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:group-chat:send",
  tag: WS_METHODS.groupChatSend,
});

export const groupChatAskAnyway = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:group-chat:ask-anyway",
  tag: WS_METHODS.groupChatAskAnyway,
});

export const groupChatStop = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:group-chat:stop",
  tag: WS_METHODS.groupChatStop,
});

export function findEffortDescriptor(
  model: ServerProviderModel | null | undefined,
): SelectProviderOptionDescriptor | null {
  const descriptors = model?.capabilities?.optionDescriptors;
  if (!descriptors) return null;
  for (const descriptor of descriptors) {
    if (descriptor.type !== "select") continue;
    if (descriptor.role === "reasoning" || REASONING_OPTION_IDS.has(descriptor.id)) {
      return descriptor;
    }
  }
  return null;
}

export function getSelectionOptionValue(
  selection: ModelSelection,
  optionId: string,
): string | null {
  const options = selection.options;
  if (!options) return null;
  const found = options.find((entry) => entry.id === optionId);
  return found && typeof found.value === "string" ? found.value : null;
}

export function getEffortLabel(
  selection: ModelSelection,
  model?: ServerProviderModel | null,
): string | null {
  const descriptor = findEffortDescriptor(model);
  if (descriptor) {
    const selectedId =
      getSelectionOptionValue(selection, descriptor.id) ??
      descriptor.currentValue ??
      descriptor.options.find((opt) => opt.isDefault)?.id ??
      null;
    if (selectedId === null || selectedId === "t3:default") return null;
    const choice = descriptor.options.find((opt) => opt.id === selectedId);
    return choice?.label ?? selectedId;
  }
  const options = selection.options;
  if (!options) return null;
  for (const entry of options) {
    if (REASONING_OPTION_IDS.has(entry.id) && typeof entry.value === "string") {
      return entry.value === "t3:default" ? null : entry.value;
    }
  }
  return null;
}

export function withSelectionOption(
  selection: ModelSelection,
  optionId: string,
  value: string,
): ModelSelection {
  const existing: ReadonlyArray<ProviderOptionSelection> = selection.options ?? [];
  const filtered = existing.filter((entry) => entry.id !== optionId);
  return {
    ...selection,
    options: [...filtered, { id: optionId, value }],
  };
}

export function saveLastRoomLineup(participants: ReadonlyArray<GroupChatParticipantDraft>): void {
  try {
    const stored = participants.map((p) => ({
      label: p.label,
      modelSelection: p.modelSelection,
    }));
    localStorage.setItem(LAST_LINEUP_STORAGE_KEY, JSON.stringify(stored));
  } catch {}
}

export function loadLastRoomLineup(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<GroupChatParticipantDraft> {
  const enabledById = new Map(
    providers.filter((p) => p.enabled && p.models.length > 0).map((p) => [p.instanceId, p]),
  );
  try {
    const raw = localStorage.getItem(LAST_LINEUP_STORAGE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const valid: Array<GroupChatParticipantDraft> = [];
        for (const item of parsed) {
          if (
            typeof item === "object" &&
            item !== null &&
            "modelSelection" in item &&
            typeof item.modelSelection === "object" &&
            item.modelSelection !== null
          ) {
            const sel = item.modelSelection as ModelSelection;
            const provider = enabledById.get(sel.instanceId);
            if (provider && provider.models.some((m) => m.slug === sel.model)) {
              valid.push({
                ...(typeof (item as { label?: unknown }).label === "string"
                  ? { label: (item as { label: string }).label }
                  : {}),
                modelSelection: sel,
                active: true,
              });
            }
          }
        }
        if (valid.length > 0) return valid;
      }
    }
  } catch {}

  const readyProviders = providers.filter(
    (p) => p.enabled && p.status !== "error" && p.models.length > 0,
  );
  const picks: Array<GroupChatParticipantDraft> = [];
  for (const provider of readyProviders.slice(0, 2)) {
    const firstModel = provider.models.find((m) => !m.isCustom) ?? provider.models[0];
    if (!firstModel) continue;
    const descriptor = findEffortDescriptor(firstModel);
    const defaultEffort =
      descriptor?.currentValue ?? descriptor?.options.find((opt) => opt.isDefault)?.id;
    picks.push({
      label: firstModel.name,
      modelSelection: {
        instanceId: provider.instanceId,
        model: firstModel.slug,
        ...(descriptor && defaultEffort
          ? { options: [{ id: descriptor.id, value: defaultEffort }] }
          : {}),
      },
      active: true,
    });
  }
  return picks;
}
