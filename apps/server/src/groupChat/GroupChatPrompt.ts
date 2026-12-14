import {
  type GroupChatMessage,
  type GroupChatParticipant,
  type GroupChatParticipantDraft,
  type GroupChatParticipantId,
  type GroupChatTurnMode,
  type ModelSelection,
} from "@t3tools/contracts";

const EFFORT_OPTION_KEYS = ["effort", "reasoningEffort", "thought_level", "variant"] as const;

export function deliverySeqOf(message: Pick<GroupChatMessage, "seq" | "deliverySeq">): number {
  return message.deliverySeq ?? message.seq;
}

function extractEffortLabel(selection: ModelSelection): string | null {
  const options = selection.options;
  if (!options) return null;
  for (const key of EFFORT_OPTION_KEYS) {
    const found = options.find((entry) => entry.id === key);
    if (
      found &&
      typeof found.value === "string" &&
      found.value.trim().length > 0 &&
      found.value !== "t3:default"
    ) {
      return found.value.trim();
    }
  }
  return null;
}

function defaultLabelForModel(selection: ModelSelection): string {
  const raw = selection.model.trim();
  const slashIndex = raw.lastIndexOf("/");
  const base = slashIndex >= 0 ? raw.slice(slashIndex + 1) : raw;
  return base.length > 0 ? base : raw;
}

function slugifyHandle(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned : "agent";
}

function uniqueString(base: string, used: Set<string>, separator: string): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let n = 2;
  while (used.has(`${base}${separator}${n}`)) {
    n += 1;
  }
  const candidate = `${base}${separator}${n}`;
  used.add(candidate);
  return candidate;
}

export function normalizeParticipants(input: {
  readonly drafts: ReadonlyArray<GroupChatParticipantDraft>;
  readonly existing?: ReadonlyArray<GroupChatParticipant>;
  readonly allocateId: () => GroupChatParticipantId;
}): ReadonlyArray<GroupChatParticipant> {
  const existingById = new Map((input.existing ?? []).map((p) => [p.id, p]));
  const baseLabelCounts = new Map<string, number>();

  for (const draft of input.drafts) {
    const existing = draft.id !== undefined ? existingById.get(draft.id) : undefined;
    const baseLabel = (
      draft.label?.trim() ||
      existing?.label ||
      defaultLabelForModel(draft.modelSelection)
    ).toLowerCase();
    baseLabelCounts.set(baseLabel, (baseLabelCounts.get(baseLabel) ?? 0) + 1);
  }

  // Reserve existing participants' handles and labels first so inserting a new draft before them
  // never steals an established participant's identity.
  const usedHandles = new Set<string>();
  const usedLabelEfforts = new Set<string>();
  const resolvedIds = new Set<GroupChatParticipantId>();

  const draftExisting = input.drafts.map((draft) =>
    draft.id !== undefined ? existingById.get(draft.id) : undefined,
  );
  const keptLabel = input.drafts.map((draft, index) => {
    const existing = draftExisting[index];
    if (!existing) return false;
    const requestedLabel = draft.label?.trim();
    if (requestedLabel !== undefined && requestedLabel !== existing.label) return false;
    const effort = (extractEffortLabel(draft.modelSelection) ?? "").toLowerCase();
    const existingEffort = (extractEffortLabel(existing.modelSelection) ?? "").toLowerCase();
    return effort === existingEffort;
  });
  const keptHandle = input.drafts.map((draft, index) => {
    const existing = draftExisting[index];
    if (!existing) return false;
    const requestedHandle = draft.handle?.trim();
    if (requestedHandle === undefined) return true;
    return slugifyHandle(requestedHandle) === existing.handle.toLowerCase();
  });

  for (let index = 0; index < input.drafts.length; index += 1) {
    const existing = draftExisting[index];
    if (!existing) continue;
    if (keptHandle[index]) {
      usedHandles.add(existing.handle.toLowerCase());
    }
    if (keptLabel[index]) {
      const existingEffort = extractEffortLabel(existing.modelSelection) ?? "";
      usedLabelEfforts.add(`${existing.label.toLowerCase()}::${existingEffort.toLowerCase()}`);
    }
  }

  return input.drafts.map((draft, index) => {
    const existing = draftExisting[index];
    const effort = extractEffortLabel(draft.modelSelection) ?? "";
    const effortKey = effort.toLowerCase();
    let label: string;
    let handle: string;

    if (existing && keptLabel[index]) {
      label = existing.label;
    } else {
      const baseLabel =
        draft.label?.trim() || existing?.label || defaultLabelForModel(draft.modelSelection);
      const baseKey = `${baseLabel.toLowerCase()}::${effortKey}`;
      if (!usedLabelEfforts.has(baseKey)) {
        usedLabelEfforts.add(baseKey);
        label = baseLabel;
      } else {
        let n = 2;
        while (usedLabelEfforts.has(`${baseLabel.toLowerCase()} ${n}::${effortKey}`)) {
          n += 1;
        }
        label = `${baseLabel} ${n}`;
        usedLabelEfforts.add(`${label.toLowerCase()}::${effortKey}`);
      }
    }

    if (existing && keptHandle[index]) {
      handle = existing.handle;
    } else {
      const baseLabel =
        draft.label?.trim() || existing?.label || defaultLabelForModel(draft.modelSelection);
      const hasDuplicateBaseLabel = (baseLabelCounts.get(baseLabel.toLowerCase()) ?? 0) > 1;
      const defaultHandleBase =
        hasDuplicateBaseLabel && effort.length > 0 ? `${baseLabel}-${effort}` : baseLabel;
      const handleSource = draft.handle?.trim() || defaultHandleBase;
      const handleSlug = slugifyHandle(handleSource);
      handle = uniqueString(handleSlug, usedHandles, "-");
    }

    let id = existing?.id ?? draft.id ?? input.allocateId();
    if (resolvedIds.has(id)) {
      id = input.allocateId();
    }
    resolvedIds.add(id);

    return {
      id,
      label,
      handle,
      modelSelection: draft.modelSelection,
      active: draft.active ?? existing?.active ?? true,
      backingThreadId: existing?.backingThreadId ?? null,
      lastSeenSeq: existing?.lastSeenSeq ?? 0,
    } satisfies GroupChatParticipant;
  });
}

export function extractMentionedParticipantIds(
  text: string,
  participants: ReadonlyArray<GroupChatParticipant>,
): ReadonlyArray<GroupChatParticipantId> {
  const mentioned: Array<GroupChatParticipantId> = [];
  const lower = text.toLowerCase();
  for (const participant of participants) {
    const handle = participant.handle.toLowerCase();
    const escaped = handle.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`(?:^|[\\s(\\[{"'.,;!?])@${escaped}(?=$|[\\s)\\]}"'.,;:!?])`, "i");
    if (pattern.test(lower)) {
      mentioned.push(participant.id);
    }
  }
  return mentioned;
}

const PASS_PATTERN =
  /^(?:\*\*|`|_)?\[PASS\](?:\*\*|`|_)?(?:\s*[:\-–—]\s*(.+)|\s*\((.+)\)|\s+([^\r\n]+))?$/is;

export function parsePassResponse(text: string): {
  readonly passed: boolean;
  readonly reason: string | null;
} {
  const trimmed = text.trim();
  const match = PASS_PATTERN.exec(trimmed);
  if (!match) return { passed: false, reason: null };
  const rawReason = (match[1] ?? match[2] ?? match[3] ?? "").trim();
  // Reject multi-sentence / multi-line real responses that merely begin with "[PASS] ".
  if (rawReason.includes("\n") || rawReason.length > 200) {
    return { passed: false, reason: null };
  }
  return {
    passed: true,
    reason: rawReason.length > 0 ? rawReason : null,
  };
}

/** Suppresses premature streaming deltas while the very start could still resolve to `[PASS]`. */
export function isPossiblePassPrefix(text: string): boolean {
  const trimmed = text.trimStart();
  if (trimmed.length === 0) return true;
  const unwrapped = trimmed.replace(/^(?:\*\*|`|_)/, "");
  if (unwrapped.length === 0) return true;
  if (unwrapped.length <= 6) {
    return "[PASS]".startsWith(unwrapped.toUpperCase());
  }
  return unwrapped.toUpperCase().startsWith("[PASS]") && !unwrapped.includes("\n");
}

function formatParticipantHeader(participant: {
  readonly label: string;
  readonly modelSelection: ModelSelection | null;
}): string {
  const effort = participant.modelSelection ? extractEffortLabel(participant.modelSelection) : null;
  return effort ? `${participant.label} (${effort})` : participant.label;
}

function withAttachmentNote(message: GroupChatMessage): string {
  const names = (message.attachments ?? []).map((attachment) => attachment.name);
  return names.length > 0 ? `${message.text}\n(Attached files: ${names.join(", ")})` : message.text;
}

function formatHistoryLine(message: GroupChatMessage): string | null {
  if (message.role === "user") {
    const quotePrefix = message.replyTo
      ? ` (replying to ${message.replyTo.authorLabel}: "${message.replyTo.excerpt}")`
      : "";
    return `[User${quotePrefix}]:\n${withAttachmentNote(message)}`;
  }
  const visuals = (message.htmlRenders ?? []).map(
    (htmlRender) => `(Showed the user an HTML visual titled "${htmlRender.title}".)`,
  );
  const body = [...visuals, message.text.trim()].filter((part) => part.length > 0).join("\n");
  if (message.status !== "completed" || body.length === 0) {
    return null;
  }
  const speaker = formatParticipantHeader({
    label: message.authorLabel,
    modelSelection: message.modelSelection,
  });
  return `[${speaker}]:\n${body}`;
}

export function buildParticipantPrompt(input: {
  readonly participant: GroupChatParticipant;
  readonly allParticipants: ReadonlyArray<GroupChatParticipant>;
  readonly priorMessages: ReadonlyArray<GroupChatMessage>;
  readonly currentUserMessage: GroupChatMessage;
  readonly currentMessageSeq: number;
  readonly turnMode: GroupChatTurnMode;
  readonly isFirstTurn: boolean;
  readonly allowPass: boolean;
  readonly isAskAnyway?: boolean;
}): { readonly prompt: string; readonly maxDeliveredSeq: number } {
  const sections: Array<string> = [];
  const selfName = formatParticipantHeader(input.participant);
  const others = input.allParticipants
    .filter((p) => p.id !== input.participant.id)
    .map((p) => `${formatParticipantHeader(p)} (@${p.handle})`);

  if (input.isFirstTurn) {
    const rosterLine =
      others.length > 0
        ? `Other AI participants in this room: ${others.join(", ")}.`
        : "You are currently the only AI participant in this room.";
    sections.push(
      [
        `You are participating in a multi-agent brainstorming group chat as "${selfName}" (@${input.participant.handle}).`,
        rosterLine,
        "Guidelines:",
        "- Speak directly as yourself. Do not prefix your message with your name and do not write replies on behalf of other participants.",
        "- Open with a single bold one-line takeaway (**...**), followed by concise, practical reasoning.",
        "- Engage directly with points made by other participants when helpful instead of repeating what they already covered.",
      ].join("\n"),
    );
  }

  const userDeliverySeq = deliverySeqOf(input.currentUserMessage);
  let maxDeliveredSeq = Math.max(input.participant.lastSeenSeq, userDeliverySeq);

  const unseenPrior = input.priorMessages
    .filter((message) => {
      if (message.id === input.currentUserMessage.id) return false;
      const dSeq = deliverySeqOf(message);
      if (input.isAskAnyway) {
        if (dSeq >= input.currentMessageSeq) return false;
      } else {
        if (message.roundId === input.currentUserMessage.roundId) return false;
        if (dSeq >= userDeliverySeq) return false;
      }
      if (!input.isFirstTurn) {
        if (dSeq <= input.participant.lastSeenSeq) return false;
        // The participant's backing provider thread already remembers its own completed turns.
        if (message.participantId === input.participant.id) return false;
      }
      return true;
    })
    .toSorted((a, b) => deliverySeqOf(a) - deliverySeqOf(b));

  for (const message of unseenPrior) {
    const dSeq = deliverySeqOf(message);
    if (dSeq > maxDeliveredSeq) maxDeliveredSeq = dSeq;
  }

  const renderedPrior = unseenPrior
    .map(formatHistoryLine)
    .filter((entry): entry is string => entry !== null);

  if (renderedPrior.length > 0) {
    const heading = input.isFirstTurn
      ? "Room history so far:"
      : "Room messages since your last turn:";
    sections.push(`${heading}\n\n${renderedPrior.join("\n\n")}`);
  }

  const userParts: Array<string> = [];
  if (input.currentUserMessage.replyTo) {
    userParts.push(
      `[Replying to ${input.currentUserMessage.replyTo.authorLabel}: "${input.currentUserMessage.replyTo.excerpt}"]`,
    );
  }
  userParts.push(
    input.isAskAnyway
      ? `[User (earlier message you previously passed on, please respond now)]:\n${withAttachmentNote(input.currentUserMessage)}`
      : `[User]:\n${withAttachmentNote(input.currentUserMessage)}`,
  );

  // Only Sequential mode exposes earlier same-round replies. Parallel prompts stay frozen to
  // pre-round history so fast siblings never leak into slower siblings or skip lastSeenSeq cursors.
  if (!input.isAskAnyway && input.turnMode === "sequential") {
    const sameRoundReplies = input.priorMessages
      .filter(
        (message) =>
          message.roundId === input.currentUserMessage.roundId &&
          message.role === "participant" &&
          message.participantId !== input.participant.id &&
          message.seq < input.currentMessageSeq &&
          message.status === "completed" &&
          message.text.trim().length > 0,
      )
      .toSorted((a, b) => a.seq - b.seq);
    if (sameRoundReplies.length > 0) {
      for (const reply of sameRoundReplies) {
        const dSeq = deliverySeqOf(reply);
        if (dSeq > maxDeliveredSeq) maxDeliveredSeq = dSeq;
      }
      const renderedSameRound = sameRoundReplies
        .map(formatHistoryLine)
        .filter((entry): entry is string => entry !== null);
      if (renderedSameRound.length > 0) {
        userParts.push(
          `Earlier replies to this message in the current round:\n\n${renderedSameRound.join("\n\n")}`,
        );
      }
    }
  }

  if (input.allowPass) {
    userParts.push(
      "[Room note: Multiple participants were addressed in this open message. If the message is clearly aimed at another participant or you have nothing genuinely new to add beyond the conversation so far, reply with exactly `[PASS]` (optionally followed by `: short reason`) and nothing else. Otherwise, give your concise response starting with a bold one-line takeaway.]",
    );
  } else {
    userParts.push(
      "[Room note: You were directly addressed. Give your concise response starting with a bold one-line takeaway.]",
    );
  }

  sections.push(userParts.join("\n\n"));
  return {
    prompt: sections.join("\n\n---\n\n"),
    maxDeliveredSeq,
  };
}
