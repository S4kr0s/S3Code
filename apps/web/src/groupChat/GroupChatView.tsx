import type {
  EnvironmentId,
  GroupChatMessage,
  GroupChatParticipant,
  GroupChatParticipantDraft,
  GroupChatParticipantId,
  GroupChatRoomDetail,
  GroupChatRoomId,
  GroupChatTurnMode,
} from "@t3tools/contracts";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages, Var } from "gt-react";
import { runtimeModeConfig } from "../components/chat/runtimeModeConfig";
import { useNavigate } from "@tanstack/react-router";
import {
  AlertCircleIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  CopyIcon,
  CornerUpLeftIcon,
  ExternalLinkIcon,
  ListOrderedIcon,
  PencilIcon,
  RotateCcwIcon,
  PaperclipIcon,
  SplitIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import ChatMarkdown from "../components/ChatMarkdown";
import { HtmlRenderFrame } from "../components/chat/HtmlRenderFrame";
import { ComposerControl, ComposerControlIcon } from "../components/chat/ComposerControl";
import { ProviderInstanceIcon } from "../components/chat/ProviderInstanceIcon";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../components/WorkspaceBreadcrumb";
import { Button } from "../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { SidebarInset, SidebarTrigger } from "../components/ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import {
  ComposerAttachButton,
  ComposerAttachInput,
} from "../components/chat/ComposerAttachmentStrip";
import { toastManager } from "../components/ui/toast";
import { useProject } from "../state/entities";
import { useEnvironmentProviders } from "../state/environments";
import { useAtomCommand } from "../state/use-atom-command";
import { cn } from "~/lib/utils";
import {
  GroupChatParticipantsList,
  providerSupportsRuntimeMode,
} from "./GroupChatParticipantsList";
import { GroupChatProviderStack, hasDuplicateDriver } from "./GroupChatProviderStack";
import { RoomAttachmentChips, useRoomAttachments } from "./useRoomAttachments";
import {
  getEffortLabel,
  groupChatAskAnyway,
  groupChatRoom,
  groupChatSend,
  groupChatStop,
  groupChatUpdate,
  saveLastRoomLineup,
} from "./state";

interface MessageRound {
  readonly roundId: string;
  readonly userMessage: GroupChatMessage | null;
  readonly replies: ReadonlyArray<GroupChatMessage>;
  readonly passed: ReadonlyArray<GroupChatMessage>;
}

function groupMessagesByRound(
  messages: ReadonlyArray<GroupChatMessage>,
): ReadonlyArray<MessageRound> {
  const order: Array<string> = [];
  const buckets = new Map<
    string,
    {
      userMessage: GroupChatMessage | null;
      replies: Array<GroupChatMessage>;
      passed: Array<GroupChatMessage>;
    }
  >();

  for (const message of messages) {
    let bucket = buckets.get(message.roundId);
    if (!bucket) {
      bucket = { userMessage: null, replies: [], passed: [] };
      buckets.set(message.roundId, bucket);
      order.push(message.roundId);
    }
    if (message.role === "user") {
      bucket.userMessage = message;
    } else if (message.status === "passed") {
      bucket.passed.push(message);
    } else {
      bucket.replies.push(message);
    }
  }

  return order.map((roundId) => ({
    roundId,
    ...buckets.get(roundId)!,
  }));
}

function extractInlineMentionIds(
  text: string,
  participants: ReadonlyArray<GroupChatParticipant>,
): ReadonlyArray<GroupChatParticipantId> {
  const lower = text.toLowerCase();
  const matched: Array<GroupChatParticipantId> = [];
  for (const participant of participants) {
    const escaped = participant.handle.toLowerCase().replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`(?:^|[\\s(\\[{"'.,;!?])@${escaped}(?=$|[\\s)\\]}"'.,;:!?])`, "i");
    if (pattern.test(lower)) matched.push(participant.id);
  }
  return matched;
}

function activeMentionQuery(text: string): string | null {
  const match = /(?:^|\s)@([a-z0-9-]*)$/i.exec(text);
  return match ? match[1]!.toLowerCase() : null;
}

function isLongReply(text: string): boolean {
  const lines = text.split("\n");
  return lines.length > 10 || text.length > 720;
}

// The view remounts per room, so unsent drafts live here to survive leaving and coming back.
const unsentRoomDrafts = new Map<string, string>();

export function GroupChatView(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: GroupChatRoomId;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const providersMap = useEnvironmentProviders();
  const providers = providersMap.get(props.environmentId) ?? [];
  const roomQuery = useAtomValue(
    groupChatRoom({ environmentId: props.environmentId, input: { roomId: props.roomId } }),
  );
  const room = AsyncResult.getOrElse(roomQuery, () => null as GroupChatRoomDetail | null);

  const projectRef = room ? scopeProjectRef(props.environmentId, room.projectId) : null;
  const project = useProject(projectRef);

  const canSend = useAtomValue(groupChatSend.permissionAtom(props.environmentId));
  const canUpdate = useAtomValue(groupChatUpdate.permissionAtom(props.environmentId));
  const updateRoom = useAtomCommand(groupChatUpdate, { reportFailure: false });
  const sendMessage = useAtomCommand(groupChatSend, { reportFailure: false });
  const askAnyway = useAtomCommand(groupChatAskAnyway, { reportFailure: false });
  const stopRound = useAtomCommand(groupChatStop, { reportFailure: false });

  const draftKey = `${props.environmentId}:${props.roomId}`;
  const [draft, setDraftState] = useState(() => unsentRoomDrafts.get(draftKey) ?? "");
  const setDraft = (next: string | ((current: string) => string)) =>
    setDraftState((current) => {
      const value = typeof next === "function" ? next(current) : next;
      if (value) unsentRoomDrafts.set(draftKey, value);
      else unsentRoomDrafts.delete(draftKey);
      return value;
    });
  const [replyTo, setReplyTo] = useState<GroupChatMessage | null>(null);
  const roomAttachments = useRoomAttachments(props.environmentId);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [expandedReplyIds, setExpandedReplyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [uncheckedIds, setUncheckedIds] = useState<ReadonlySet<GroupChatParticipantId>>(
    () => new Set(),
  );
  const [mentionActiveIndex, setMentionActiveIndex] = useState(0);
  const [mentionDismissedQuery, setMentionDismissedQuery] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const cancelTitleCommitRef = useRef(false);
  const attachInputRef = useRef<HTMLInputElement>(null);

  const lastMessageSignature = room
    ? `${room.messages.length}:${room.messages.reduce((sum, m) => sum + m.text.length, 0)}:${room.activeRoundId ?? ""}`
    : "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Syncs the timeline scroll container's scrollTop to bottom when new room messages stream in.
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || !stickToBottomRef.current || lastMessageSignature.length === 0) return;
    el.scrollTop = el.scrollHeight;
  }, [lastMessageSignature]);

  if (AsyncResult.isInitial(roomQuery)) {
    return (
      <SidebarInset className="flex h-dvh items-center justify-center">
        <span className="text-xs text-muted-foreground">
          <T>Loading group chat…</T>
        </span>
      </SidebarInset>
    );
  }

  if (room === null) {
    return (
      <SidebarInset className="flex h-dvh flex-col items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <p className="text-sm text-muted-foreground">
            <T>This group chat was not found.</T>
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void navigate({ to: "/" })}
          >
            <T>Back to threads</T>
          </Button>
        </div>
      </SidebarInset>
    );
  }

  const providerById = new Map(providers.map((provider) => [provider.instanceId, provider]));
  const turnMode = room.turnMode;
  const isReadOnly = room.runtimeMode === "approval-required";
  const permissionMode = runtimeModeConfig[isReadOnly ? "approval-required" : "full-access"];
  const isRunning = room.activeRoundId !== null;
  const mentionedIds = extractInlineMentionIds(draft, room.participants);
  const selectedIds = new Set(
    room.participants
      .filter((participant) => !uncheckedIds.has(participant.id))
      .map((participant) => participant.id),
  );

  const effectiveTargetIds: ReadonlyArray<GroupChatParticipantId> =
    replyTo?.participantId != null
      ? [replyTo.participantId]
      : mentionedIds.length > 0
        ? mentionedIds
        : room.participants.filter((p) => selectedIds.has(p.id)).map((p) => p.id);

  const effectiveTargetSet = new Set(effectiveTargetIds);
  const excludedIds = new Set(
    room.participants.filter((p) => !effectiveTargetSet.has(p.id)).map((p) => p.id),
  );
  const targetedParticipants = room.participants.filter((p) => effectiveTargetSet.has(p.id));
  const participantsTriggerLabel =
    targetedParticipants.length === 0
      ? gt`No models`
      : targetedParticipants.length === 1
        ? gt`To ${{ name: targetedParticipants[0]!.label }}`
        : gt`${{ count: targetedParticipants.length }} models`;

  const mentionQuery = activeMentionQuery(draft);
  const mentionSuggestions =
    mentionQuery === null || mentionDismissedQuery === mentionQuery
      ? []
      : room.participants.filter(
          (p) =>
            p.handle.toLowerCase().includes(mentionQuery) ||
            p.label.toLowerCase().includes(mentionQuery),
        );
  const clampedMentionIndex =
    mentionSuggestions.length === 0 ? 0 : mentionActiveIndex % mentionSuggestions.length;

  const rounds = groupMessagesByRound(room.messages);

  function reportCommandFailure(title: string, result: AsyncResult.AsyncResult<unknown, unknown>) {
    if (!AsyncResult.isFailure(result)) return;
    toastManager.add({
      type: "error",
      title,
      description: String(result.cause),
    });
  }

  async function handleParticipantsChange(next: ReadonlyArray<GroupChatParticipantDraft>) {
    if (!canUpdate) return;
    saveLastRoomLineup(next);
    const result = await updateRoom({
      environmentId: props.environmentId,
      input: { roomId: room!.id, participants: [...next] },
    });
    reportCommandFailure(gt`Could not update participants`, result);
  }

  function handleToggleSelected(participantId: GroupChatParticipantId, selected: boolean) {
    setUncheckedIds((current) => {
      const next = new Set(current);
      if (selected) next.delete(participantId);
      else next.add(participantId);
      return next;
    });
  }

  async function handleToggleTurnMode() {
    if (!canUpdate) return;
    const next: GroupChatTurnMode = turnMode === "parallel" ? "sequential" : "parallel";
    const result = await updateRoom({
      environmentId: props.environmentId,
      input: { roomId: room!.id, turnMode: next },
    });
    reportCommandFailure(gt`Could not change turn mode`, result);
  }

  async function handleTogglePermissions() {
    if (!canUpdate) return;
    const nextReadOnly = !isReadOnly;
    const nextRuntimeMode = nextReadOnly ? "approval-required" : "full-access";

    if (!nextReadOnly) {
      const incompatible = room!.participants
        .map((p) => providerById.get(p.modelSelection.instanceId))
        .filter((p): p is NonNullable<typeof p> => p !== undefined)
        .filter((p) => !providerSupportsRuntimeMode(p, nextRuntimeMode));
      if (incompatible.length > 0) {
        const names = Array.from(new Set(incompatible.map((p) => p.displayName ?? p.driver))).join(
          ", ",
        );
        toastManager.add({
          type: "error",
          title: gt`Cannot switch to full access`,
          description: gt`${{ providers: names }} does not support full access.`,
        });
        return;
      }
    }

    const result = await updateRoom({
      environmentId: props.environmentId,
      input: {
        roomId: room!.id,
        runtimeMode: nextRuntimeMode,
        interactionMode: "default",
      },
    });
    reportCommandFailure(gt`Could not change permissions`, result);
  }

  function startTitleEdit() {
    if (!canUpdate) return;
    cancelTitleCommitRef.current = false;
    setTitleDraft(room!.title);
    setEditingTitle(true);
  }

  async function handleCommitTitle() {
    if (cancelTitleCommitRef.current) {
      cancelTitleCommitRef.current = false;
      setEditingTitle(false);
      return;
    }
    setEditingTitle(false);
    const trimmed = titleDraft.trim();
    if (!trimmed || trimmed === room!.title) return;
    const result = await updateRoom({
      environmentId: props.environmentId,
      input: { roomId: room!.id, title: trimmed },
    });
    reportCommandFailure(gt`Could not rename group chat`, result);
  }

  async function handleSend() {
    const trimmed = draft.trim();
    const attachments = roomAttachments.uploaded;
    if (!trimmed || isRunning || !canSend || attachments === null) return;
    if (effectiveTargetIds.length === 0) {
      toastManager.add({
        type: "error",
        title: gt`No participants selected`,
        description: gt`Select at least one participant or @mention a model.`,
      });
      return;
    }

    const previousReply = replyTo;
    const explicitTargets =
      previousReply?.participantId != null || mentionedIds.length > 0
        ? undefined
        : [...effectiveTargetIds];

    stickToBottomRef.current = true;
    setDraft("");
    setReplyTo(null);
    setMentionDismissedQuery(null);
    const takenAttachments = roomAttachments.takeForSend();

    const result = await sendMessage({
      environmentId: props.environmentId,
      input: {
        roomId: room!.id,
        text: trimmed,
        turnMode,
        ...(explicitTargets !== undefined ? { targetParticipantIds: explicitTargets } : {}),
        ...(previousReply ? { replyToMessageId: previousReply.id } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      },
    });
    if (!AsyncResult.isSuccess(result)) {
      reportCommandFailure(gt`Could not send message`, result);
      setDraft(trimmed);
      setReplyTo(previousReply);
      takenAttachments.failed();
    } else {
      takenAttachments.sent();
    }
  }

  async function handleAskAnyway(messageId: GroupChatMessage["id"]) {
    if (!canSend || isRunning) return;
    stickToBottomRef.current = true;
    const result = await askAnyway({
      environmentId: props.environmentId,
      input: { roomId: room!.id, messageId },
    });
    reportCommandFailure(gt`Could not ask participant`, result);
  }

  async function handleStop() {
    if (!canSend) return;
    const result = await stopRound({
      environmentId: props.environmentId,
      input: { roomId: room!.id },
    });
    reportCommandFailure(gt`Could not stop round`, result);
  }

  function insertMention(handle: string) {
    setDraft((current) => current.replace(/(^|\s)@[a-z0-9-]*$/i, `$1@${handle} `));
    setMentionActiveIndex(0);
    setMentionDismissedQuery(null);
    textareaRef.current?.focus();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (mentionSuggestions.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setMentionActiveIndex((current) => (current + 1) % mentionSuggestions.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setMentionActiveIndex(
          (current) => (current - 1 + mentionSuggestions.length) % mentionSuggestions.length,
        );
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const picked = mentionSuggestions[clampedMentionIndex];
        if (picked) insertMention(picked.handle);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setMentionDismissedQuery(mentionQuery);
        return;
      }
    }

    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void handleSend();
    }
  }

  function toggleExpandReply(messageId: string) {
    setExpandedReplyIds((current) => {
      const next = new Set(current);
      if (next.has(messageId)) next.delete(messageId);
      else next.add(messageId);
      return next;
    });
  }

  function handleTimelineScroll() {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distanceFromBottom < 48;
  }

  function renderProviderIconForSelection(
    selection: GroupChatMessage["modelSelection"],
    size: "sm" | "xs",
    grayscale = false,
  ) {
    if (!selection) return null;
    const provider = providerById.get(selection.instanceId);
    if (!provider) return null;
    const showBadge = hasDuplicateDriver(provider, providers);
    return (
      <ProviderInstanceIcon
        driverKind={provider.driver}
        displayName={provider.displayName ?? provider.driver}
        accentColor={provider.accentColor}
        acpRegistryIconUrl={provider.iconUrl}
        showBadge={showBadge}
        size="compact"
        iconClassName={cn(
          size === "xs" ? "size-3" : "size-3.5",
          grayscale && "opacity-60 grayscale",
        )}
      />
    );
  }

  return (
    <SidebarInset className="flex h-dvh flex-col">
      {/* Clean ChatHeader: Project / Title only */}
      <header className="flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 border-b border-border/60 px-(--workspace-gutter)">
        <SidebarTrigger />
        <WorkspaceBreadcrumb ariaLabel={gt`Group chat navigation`} className="min-w-0 flex-1">
          {project ? (
            <>
              <WorkspaceBreadcrumbItem>
                <WorkspaceBreadcrumbText className="text-muted-foreground">
                  {project.isScratch ? gt`No project` : project.title}
                </WorkspaceBreadcrumbText>
              </WorkspaceBreadcrumbItem>
              <WorkspaceBreadcrumbSeparator />
            </>
          ) : null}
          <WorkspaceBreadcrumbItem className="group/title flex min-w-0 items-center gap-1">
            {editingTitle ? (
              <input
                type="text"
                aria-label={gt`Group chat title`}
                value={titleDraft}
                onChange={(event) => setTitleDraft(event.target.value)}
                onBlur={() => void handleCommitTitle()}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void handleCommitTitle();
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    cancelTitleCommitRef.current = true;
                    setEditingTitle(false);
                  }
                }}
                className="w-64 rounded bg-muted px-1.5 py-0.5 text-sm font-medium text-foreground outline-none"
                autoFocus
              />
            ) : (
              <>
                <span
                  onDoubleClick={startTitleEdit}
                  className="truncate text-left text-sm font-medium text-foreground"
                >
                  {room.title}
                </span>
                <span className="flex items-center opacity-0 transition-opacity group-hover/title:opacity-100 group-focus-within/title:opacity-100">
                  {canUpdate ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            type="button"
                            size="icon-micro"
                            variant="ghost-muted"
                            aria-label={gt`Rename group chat`}
                            onClick={startTitleEdit}
                          />
                        }
                      >
                        <PencilIcon className="size-3" />
                      </TooltipTrigger>
                      <TooltipPopup>
                        <T>Rename</T>
                      </TooltipPopup>
                    </Tooltip>
                  ) : null}
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          size="icon-micro"
                          variant="ghost-muted"
                          aria-label={gt`Copy group chat ID`}
                          onClick={() => {
                            void navigator.clipboard.writeText(room.id);
                            toastManager.add({
                              type: "success",
                              title: gt`Group chat ID copied`,
                              description: room.id,
                            });
                          }}
                        />
                      }
                    >
                      <CopyIcon className="size-3" />
                    </TooltipTrigger>
                    <TooltipPopup>
                      <T>Copy group chat ID</T>
                    </TooltipPopup>
                  </Tooltip>
                </span>
              </>
            )}
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
      </header>

      {/* Main Timeline or Empty New-Room State */}
      <div
        ref={scrollContainerRef}
        onScroll={handleTimelineScroll}
        className="min-h-0 flex-1 overflow-y-auto px-(--workspace-gutter) scrollbar-gutter-both"
      >
        <div className="mx-auto flex w-full max-w-(--chat-content-max-width) flex-col py-6">
          {room.messages.length === 0 ? (
            <div className="mx-auto flex w-full max-w-md flex-col items-center gap-4 py-14">
              <h1 className="text-sm font-medium text-foreground">
                <T>New group chat</T>
              </h1>
              <div className="w-full rounded-xl border border-border/70 bg-card/40 p-2">
                <GroupChatParticipantsList
                  participants={room.participants}
                  providers={providers}
                  runtimeMode={room.runtimeMode}
                  disabled={isRunning || !canUpdate}
                  onChange={(next) => void handleParticipantsChange(next)}
                />
              </div>
              <p className="text-center text-xs text-muted-foreground">
                <T>
                  Every participant sees the full room history. Type{" "}
                  <span className="font-mono text-foreground/80">@handle</span> or reply to a
                  message to address one model directly.
                </T>
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-6">
              {rounds.map((round) => {
                const clampRound = round.replies.length >= 2;
                return (
                  <section key={round.roundId} className="flex flex-col gap-3">
                    {round.userMessage ? (
                      <div className="group/user flex flex-col items-end gap-1">
                        <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-secondary px-3.5 py-2.5 text-sm text-foreground">
                          {round.userMessage.replyTo ? (
                            <div className="mb-1.5 flex items-center gap-1.5 rounded-md border border-border/70 bg-background/60 px-2 py-1 text-xs text-muted-foreground">
                              <CornerUpLeftIcon className="size-3 shrink-0" />
                              <span className="truncate">
                                <T>
                                  <Var>{round.userMessage.replyTo.authorLabel}</Var>: &ldquo;
                                  <Var>{round.userMessage.replyTo.excerpt}</Var>&rdquo;
                                </T>
                              </span>
                            </div>
                          ) : null}
                          <div className="whitespace-pre-wrap break-words leading-relaxed">
                            {round.userMessage.text}
                          </div>
                          {round.userMessage.attachments?.length ? (
                            <div className="mt-1.5 flex flex-wrap gap-1">
                              {round.userMessage.attachments.map((attachment) => (
                                <span
                                  key={`${attachment.name}:${attachment.sizeBytes}`}
                                  className="flex max-w-56 items-center gap-1 rounded-md bg-background/60 px-1.5 py-0.5 text-xs text-muted-foreground"
                                >
                                  <PaperclipIcon className="size-3 shrink-0" />
                                  <span className="truncate">{attachment.name}</span>
                                </span>
                              ))}
                            </div>
                          ) : null}
                        </div>
                        <div className="flex items-center gap-1 px-1 text-2xs text-muted-foreground opacity-0 transition-opacity group-hover/user:opacity-100">
                          {round.userMessage.turnMode === "parallel" ? (
                            <SplitIcon className="size-3" />
                          ) : (
                            <ListOrderedIcon className="size-3" />
                          )}
                          <span>
                            {round.userMessage.direct
                              ? gt`Direct`
                              : round.userMessage.turnMode === "parallel"
                                ? gt`Parallel`
                                : gt`Sequential`}
                          </span>
                        </div>
                      </div>
                    ) : null}

                    <div className="flex flex-col">
                      {round.replies.map((reply, replyIndex) => {
                        const provider = reply.modelSelection
                          ? providerById.get(reply.modelSelection.instanceId)
                          : undefined;
                        const model = reply.modelSelection
                          ? provider?.models.find((m) => m.slug === reply.modelSelection!.model)
                          : undefined;
                        const effort = reply.modelSelection
                          ? getEffortLabel(reply.modelSelection, model)
                          : null;
                        const isExpanded = expandedReplyIds.has(reply.id);
                        const shouldClamp =
                          clampRound &&
                          reply.status === "completed" &&
                          !isExpanded &&
                          isLongReply(reply.text);
                        const canRetry =
                          canSend &&
                          !isRunning &&
                          (reply.status === "failed" || reply.status === "interrupted");

                        return (
                          <div
                            key={reply.id}
                            className={cn(
                              "group/assistant px-1 py-2.5",
                              replyIndex > 0 && "border-t border-border/50",
                            )}
                          >
                            <div className="mb-1 flex items-center gap-1.5 text-xs">
                              {renderProviderIconForSelection(reply.modelSelection, "sm")}
                              <span className="font-medium text-foreground/85">
                                {reply.authorLabel}
                              </span>
                              {effort ? (
                                <span className="text-muted-foreground">{effort}</span>
                              ) : null}
                              {reply.status === "waiting" ? (
                                <span className="text-muted-foreground/60">
                                  <T>Waiting</T>
                                </span>
                              ) : reply.status === "streaming" &&
                                reply.pendingInteraction != null ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (!reply.backingThreadId) return;
                                    void navigate({
                                      to: "/$environmentId/$threadId",
                                      params: {
                                        environmentId: props.environmentId,
                                        threadId: reply.backingThreadId,
                                      },
                                    });
                                  }}
                                  className="inline-flex items-center gap-1 rounded-md bg-warning/15 px-1.5 py-0.5 text-2xs font-medium text-warning hover:bg-warning/25"
                                >
                                  <AlertCircleIcon className="size-3" />
                                  <span>
                                    {reply.pendingInteraction === "approval"
                                      ? gt`Needs approval: Open thread`
                                      : gt`Needs input: Open thread`}
                                  </span>
                                </button>
                              ) : reply.status === "streaming" && reply.text.length === 0 ? (
                                <span className="text-muted-foreground/60">
                                  <T>Working…</T>
                                </span>
                              ) : reply.status === "interrupted" ? (
                                <span className="text-muted-foreground/70">
                                  <T>Stopped</T>
                                </span>
                              ) : null}
                            </div>

                            {reply.htmlRenders && reply.htmlRenders.length > 0 ? (
                              <div className="mb-2 flex min-w-0 flex-col gap-2">
                                {reply.htmlRenders.map((htmlRender) => (
                                  <HtmlRenderFrame
                                    key={htmlRender.attachmentId}
                                    environmentId={props.environmentId}
                                    htmlRender={htmlRender}
                                    threadRef={
                                      reply.backingThreadId
                                        ? scopeThreadRef(props.environmentId, reply.backingThreadId)
                                        : undefined
                                    }
                                  />
                                ))}
                              </div>
                            ) : null}

                            {reply.status === "failed" ? (
                              <div className="flex items-center gap-2">
                                <p className="text-xs text-destructive">
                                  {reply.error ?? gt`Participant turn failed.`}
                                </p>
                                {canRetry ? (
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="ghost-muted"
                                    onClick={() => void handleAskAnyway(reply.id)}
                                  >
                                    <RotateCcwIcon className="size-3" />
                                    <T>Retry</T>
                                  </Button>
                                ) : null}
                              </div>
                            ) : reply.text.length > 0 ? (
                              <>
                                <div
                                  className={cn(
                                    "relative text-sm leading-relaxed text-foreground",
                                    shouldClamp && "max-h-56 overflow-hidden",
                                  )}
                                >
                                  <ChatMarkdown
                                    text={reply.text}
                                    cwd={project?.workspaceRoot}
                                    environmentId={props.environmentId}
                                    isStreaming={reply.status === "streaming"}
                                    streamingId={reply.id}
                                  />
                                  {shouldClamp ? (
                                    <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-background to-transparent" />
                                  ) : null}
                                </div>
                                {clampRound &&
                                reply.status === "completed" &&
                                isLongReply(reply.text) ? (
                                  <button
                                    type="button"
                                    onClick={() => toggleExpandReply(reply.id)}
                                    className="mt-1 text-xs text-muted-foreground hover:text-foreground"
                                  >
                                    {isExpanded ? gt`Show less` : gt`Show more`}
                                  </button>
                                ) : null}
                              </>
                            ) : null}

                            {reply.status === "completed" ||
                            reply.status === "interrupted" ||
                            reply.backingThreadId !== null ? (
                              <div className="mt-1 flex items-center gap-0.5 opacity-0 transition-opacity group-hover/assistant:opacity-100 group-focus-within/assistant:opacity-100">
                                {reply.status === "completed" || reply.status === "interrupted" ? (
                                  <>
                                    <Tooltip>
                                      <TooltipTrigger
                                        render={
                                          <Button
                                            type="button"
                                            size="icon-micro"
                                            variant="ghost-muted"
                                            aria-label={gt`Reply to ${{ author: reply.authorLabel }}`}
                                            onClick={() => {
                                              setReplyTo(reply);
                                              textareaRef.current?.focus();
                                            }}
                                          />
                                        }
                                      >
                                        <CornerUpLeftIcon className="size-3.5" />
                                      </TooltipTrigger>
                                      <TooltipPopup>
                                        <T>
                                          Reply to <Var>{reply.authorLabel}</Var>
                                        </T>
                                      </TooltipPopup>
                                    </Tooltip>

                                    {reply.text.length > 0 ? (
                                      <Tooltip>
                                        <TooltipTrigger
                                          render={
                                            <Button
                                              type="button"
                                              size="icon-micro"
                                              variant="ghost-muted"
                                              aria-label={gt`Copy response`}
                                              onClick={() => {
                                                void navigator.clipboard.writeText(reply.text);
                                                toastManager.add({
                                                  type: "success",
                                                  title: gt`Copied to clipboard`,
                                                });
                                              }}
                                            />
                                          }
                                        >
                                          <CopyIcon className="size-3.5" />
                                        </TooltipTrigger>
                                        <TooltipPopup>
                                          <T>Copy</T>
                                        </TooltipPopup>
                                      </Tooltip>
                                    ) : null}

                                    {canRetry ? (
                                      <Tooltip>
                                        <TooltipTrigger
                                          render={
                                            <Button
                                              type="button"
                                              size="icon-micro"
                                              variant="ghost-muted"
                                              aria-label={gt`Retry ${{ author: reply.authorLabel }}`}
                                              onClick={() => void handleAskAnyway(reply.id)}
                                            />
                                          }
                                        >
                                          <RotateCcwIcon className="size-3.5" />
                                        </TooltipTrigger>
                                        <TooltipPopup>
                                          <T>Retry</T>
                                        </TooltipPopup>
                                      </Tooltip>
                                    ) : null}
                                  </>
                                ) : null}

                                {reply.backingThreadId ? (
                                  <Tooltip>
                                    <TooltipTrigger
                                      render={
                                        <Button
                                          type="button"
                                          size="icon-micro"
                                          variant="ghost-muted"
                                          aria-label={gt`Inspect ${{ author: reply.authorLabel }} thread`}
                                          onClick={() =>
                                            void navigate({
                                              to: "/$environmentId/$threadId",
                                              params: {
                                                environmentId: props.environmentId,
                                                threadId: reply.backingThreadId!,
                                              },
                                            })
                                          }
                                        />
                                      }
                                    >
                                      <ExternalLinkIcon className="size-3.5" />
                                    </TooltipTrigger>
                                    <TooltipPopup>
                                      <T>Open backing thread</T>
                                    </TooltipPopup>
                                  </Tooltip>
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                        );
                      })}

                      {/* Merged, quiet unboxed [PASS] line */}
                      {round.passed.length > 0 ? (
                        <div className="group/pass flex flex-wrap items-center gap-1.5 border-t border-border/50 px-1 py-2 text-xs text-muted-foreground">
                          <span className="inline-flex items-center gap-1">
                            {round.passed.map((msg) => (
                              <span key={msg.id} className="inline-flex items-center">
                                {renderProviderIconForSelection(msg.modelSelection, "xs", true)}
                              </span>
                            ))}
                          </span>
                          <Tooltip>
                            <TooltipTrigger render={<span className="cursor-default" />}>
                              <T>
                                <Var>{round.passed.map((msg) => msg.authorLabel).join(", ")}</Var>{" "}
                                passed
                              </T>
                            </TooltipTrigger>
                            <TooltipPopup>
                              {round.passed
                                .map((msg) =>
                                  msg.passReason
                                    ? `${msg.authorLabel}: ${msg.passReason}`
                                    : gt`${{ author: msg.authorLabel }}: Nothing new to add`,
                                )
                                .join(" · ")}
                            </TooltipPopup>
                          </Tooltip>
                          {canSend ? (
                            <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover/pass:opacity-100 group-focus-within/pass:opacity-100 pointer-coarse:opacity-100">
                              {round.passed.map((msg) => (
                                <Button
                                  key={msg.id}
                                  type="button"
                                  size="xs"
                                  variant="ghost-muted"
                                  disabled={isRunning}
                                  onClick={() => void handleAskAnyway(msg.id)}
                                >
                                  {round.passed.length === 1
                                    ? gt`Ask anyway`
                                    : gt`Ask ${{ author: msg.authorLabel }}`}
                                </Button>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </section>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Composer (authentic S3 Code rounded-2xl shell & footer order) */}
      <div className="shrink-0 px-(--workspace-gutter) pb-4 pt-1">
        <div className="relative mx-auto w-full max-w-(--chat-content-max-width)">
          {mentionSuggestions.length > 0 ? (
            <div
              role="listbox"
              aria-label={gt`Mention participant`}
              className="mb-1.5 flex flex-col gap-0.5 rounded-xl border border-border bg-popover p-1 shadow-md"
            >
              {mentionSuggestions.map((participant, index) => {
                const provider = providerById.get(participant.modelSelection.instanceId);
                const isSelected = index === clampedMentionIndex;
                return (
                  <button
                    key={participant.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onMouseEnter={() => setMentionActiveIndex(index)}
                    onClick={() => insertMention(participant.handle)}
                    className={cn(
                      "flex items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-foreground",
                      isSelected ? "bg-muted" : "hover:bg-muted/60",
                    )}
                  >
                    {provider ? (
                      <ProviderInstanceIcon
                        driverKind={provider.driver}
                        displayName={provider.displayName ?? provider.driver}
                        accentColor={provider.accentColor}
                        acpRegistryIconUrl={provider.iconUrl}
                        size="compact"
                        iconClassName="size-3.5"
                      />
                    ) : null}
                    <span className="font-medium">{participant.label}</span>
                    <span className="text-muted-foreground">@{participant.handle}</span>
                  </button>
                );
              })}
            </div>
          ) : null}

          <div
            data-slot="composer-shell"
            onDragOver={(event) => {
              if (event.dataTransfer.types.includes("Files")) event.preventDefault();
            }}
            onDrop={(event) => {
              if (event.dataTransfer.files.length === 0) return;
              event.preventDefault();
              roomAttachments.addFiles(Array.from(event.dataTransfer.files));
            }}
            className="flex flex-col rounded-2xl border border-border bg-card shadow-xs"
          >
            {replyTo ? (
              <div className="mx-3 mt-2.5 flex items-center justify-between gap-2 rounded-lg bg-muted/70 px-2.5 py-1.5 text-xs text-muted-foreground">
                <div className="flex min-w-0 items-center gap-1.5">
                  <CornerUpLeftIcon className="size-3.5 shrink-0" />
                  <span className="truncate">
                    <T>
                      Replying to{" "}
                      <strong className="font-medium text-foreground">
                        <Var>{replyTo.authorLabel}</Var>
                      </strong>
                      : &ldquo;<Var>{replyTo.text.slice(0, 90)}</Var>&rdquo;
                    </T>
                  </span>
                </div>
                <Button
                  type="button"
                  size="icon-micro"
                  variant="ghost-muted"
                  aria-label={gt`Clear reply`}
                  onClick={() => setReplyTo(null)}
                >
                  <XIcon className="size-3" />
                </Button>
              </div>
            ) : null}

            <RoomAttachmentChips room={roomAttachments} />
            <div className="px-4 pb-2 pt-3.5">
              <textarea
                ref={textareaRef}
                value={draft}
                disabled={!canSend}
                onChange={(event) => {
                  setDraft(event.target.value);
                  setMentionDismissedQuery(null);
                  setMentionActiveIndex(0);
                }}
                onKeyDown={handleKeyDown}
                onPaste={(event) => {
                  const files = Array.from(event.clipboardData.files);
                  if (files.length === 0 || event.clipboardData.getData("text/plain")) return;
                  event.preventDefault();
                  roomAttachments.addFiles(files);
                }}
                rows={2}
                placeholder={
                  targetedParticipants.length === 1
                    ? gt`Message ${{ name: targetedParticipants[0]!.label }}…`
                    : gt`Message room… (@ to address one participant)`
                }
                className="field-sizing-content block max-h-52 min-h-[round(up,calc(2lh+--spacing(2)),1px)] w-full resize-none overflow-y-auto bg-transparent text-sm leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/75 disabled:opacity-50"
              />
            </div>

            <div className="flex min-w-0 items-center justify-end gap-1 px-2 pb-2">
              <div className="mr-auto">
                <ComposerAttachInput ref={attachInputRef} onPickFiles={roomAttachments.addFiles} />
                <ComposerAttachButton onOpenPicker={() => attachInputRef.current?.click()} />
              </div>
              {/* Permissions ComposerControl */}
              <Tooltip>
                <TooltipTrigger
                  render={
                    <ComposerControl
                      size="sm"
                      disabled={isRunning || !canUpdate}
                      onClick={() => void handleTogglePermissions()}
                    />
                  }
                >
                  <ComposerControlIcon icon={permissionMode.icon} />
                  <span data-composer-control-label="">{m(permissionMode.label)}</span>
                </TooltipTrigger>
                <TooltipPopup side="top">{m(permissionMode.description)}</TooltipPopup>
              </Tooltip>

              {/* Parallel / Sequential ComposerControl */}
              <Tooltip>
                <TooltipTrigger
                  render={
                    <ComposerControl
                      size="sm"
                      disabled={targetedParticipants.length <= 1 || !canUpdate}
                      onClick={() => void handleToggleTurnMode()}
                    />
                  }
                >
                  <ComposerControlIcon
                    icon={turnMode === "parallel" ? SplitIcon : ListOrderedIcon}
                  />
                  <span data-composer-control-label="">
                    {turnMode === "parallel" ? gt`Parallel` : gt`Sequential`}
                  </span>
                </TooltipTrigger>
                <TooltipPopup side="top">
                  {turnMode === "parallel"
                    ? gt`Parallel: every targeted model responds at once. Click for Sequential.`
                    : gt`Sequential: each model sees earlier replies in the same round. Click for Parallel.`}
                </TooltipPopup>
              </Tooltip>

              {/* Participants ComposerControl (replaces single model picker) */}
              <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
                <PopoverTrigger
                  render={
                    <ComposerControl size="sm" aria-label={gt`Room participants`}>
                      <GroupChatProviderStack
                        participants={room.participants}
                        providers={providers}
                        excludedIds={excludedIds}
                        variant="composer"
                      />
                      <span data-composer-control-label="">{participantsTriggerLabel}</span>
                      <ChevronDownIcon className="size-3 opacity-60" />
                    </ComposerControl>
                  }
                />
                <PopoverPopup align="end" side="top" className="w-80">
                  <div className="mb-1.5 flex items-center justify-between px-1 text-2xs font-medium text-muted-foreground">
                    <span>
                      <T>Participants</T>
                    </span>
                    <span>
                      {targetedParticipants.length === 1 ? (
                        <T>1 selected for next turn</T>
                      ) : (
                        <T>
                          <Var>{targetedParticipants.length}</Var> selected for next turn
                        </T>
                      )}
                    </span>
                  </div>
                  <GroupChatParticipantsList
                    participants={room.participants}
                    providers={providers}
                    runtimeMode={room.runtimeMode}
                    selectedIds={selectedIds}
                    onToggleSelected={handleToggleSelected}
                    disabled={isRunning || !canUpdate}
                    onChange={(next) => void handleParticipantsChange(next)}
                  />
                </PopoverPopup>
              </Popover>

              {/* Send / Stop button */}
              {isRunning ? (
                <Button
                  type="button"
                  size="icon-sm"
                  variant="destructive"
                  disabled={!canSend}
                  aria-label={gt`Stop round`}
                  onClick={() => void handleStop()}
                >
                  <SquareIcon className="size-3.5 fill-current" />
                </Button>
              ) : (
                <Button
                  type="button"
                  size="icon-sm"
                  variant="default"
                  disabled={
                    !canSend ||
                    draft.trim().length === 0 ||
                    effectiveTargetIds.length === 0 ||
                    roomAttachments.uploaded === null
                  }
                  aria-label={gt`Send message`}
                  onClick={() => void handleSend()}
                >
                  <ArrowUpIcon className="size-4" />
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}
