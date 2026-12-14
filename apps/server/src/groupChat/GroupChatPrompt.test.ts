import {
  GroupChatMessageId,
  GroupChatParticipantId,
  GroupChatRoomId,
  GroupChatRoundId,
  ProviderInstanceId,
  type GroupChatMessage,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import {
  buildParticipantPrompt,
  extractMentionedParticipantIds,
  isPossiblePassPrefix,
  normalizeParticipants,
  parsePassResponse,
} from "./GroupChatPrompt.ts";

describe("GroupChatPrompt", () => {
  it("disambiguates duplicate models/efforts with effort slugs and keeps existing handles stable", () => {
    let seq = 0;
    const allocateId = () => GroupChatParticipantId.make(`p-${++seq}`);
    const initial = normalizeParticipants({
      drafts: [
        {
          label: "Claude Opus 5.5",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "high" }],
          },
        },
        {
          label: "Claude Opus 5.5",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "high" }],
          },
        },
        {
          label: "Claude Opus 5.5",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "low" }],
          },
        },
      ],
      allocateId,
    });

    expect(initial.map((p) => [p.label, p.handle])).toEqual([
      ["Claude Opus 5.5", "claude-opus-5-5-high"],
      ["Claude Opus 5.5 2", "claude-opus-5-5-high-2"],
      ["Claude Opus 5.5", "claude-opus-5-5-low"],
    ]);

    // Inserting a new draft before an existing participant must not steal its handle.
    const reordered = normalizeParticipants({
      existing: initial,
      drafts: [
        {
          label: "Claude Opus 5.5",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "low" }],
          },
        },
        {
          id: initial[2]!.id,
          modelSelection: initial[2]!.modelSelection,
        },
      ],
      allocateId,
    });
    expect(reordered[1]!.handle).toBe("claude-opus-5-5-low");
    expect(reordered[0]!.handle).toBe("claude-opus-5-5-low-2");
  });

  it("does not append ' 2' to existing participants when updating effort or adding models via UI drafts", () => {
    let seq = 0;
    const allocateId = () => GroupChatParticipantId.make(`p-${++seq}`);
    const initial = normalizeParticipants({
      drafts: [
        {
          label: "GPT-6.3-Astra",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.3-astra",
            options: [{ id: "effort", value: "medium" }],
          },
        },
        {
          label: "Claude Opus 5.5",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "medium" }],
          },
        },
      ],
      allocateId,
    });

    const toUiDraft = (p: (typeof initial)[number]) => ({
      id: p.id,
      label: p.label,
      handle: p.handle,
      modelSelection: p.modelSelection,
      active: p.active,
    });

    // Changing one participant's effort and adding a third model must keep all labels clean.
    const afterEdit = normalizeParticipants({
      existing: initial,
      drafts: [
        {
          ...toUiDraft(initial[0]!),
          modelSelection: {
            ...initial[0]!.modelSelection,
            options: [{ id: "effort", value: "high" }],
          },
        },
        toUiDraft(initial[1]!),
        {
          label: "Gemini 4 Neon",
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            options: [{ id: "effort", value: "medium" }],
          },
        },
      ],
      allocateId,
    });

    expect(afterEdit.map((p) => [p.label, p.handle])).toEqual([
      ["GPT-6.3-Astra", "gpt-6-3-astra"],
      ["Claude Opus 5.5", "claude-opus-5-5"],
      ["Gemini 4 Neon", "gemini-4-neon"],
    ]);

    // Adding a duplicate of an existing model at the same effort should produce 2, then 3 cleanly.
    const withSecond = normalizeParticipants({
      existing: afterEdit,
      drafts: [
        ...afterEdit.map(toUiDraft),
        {
          label: "Claude Opus 5.5",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "medium" }],
          },
        },
      ],
      allocateId,
    });
    const withThird = normalizeParticipants({
      existing: withSecond,
      drafts: [
        ...withSecond.map(toUiDraft),
        {
          label: "Claude Opus 5.5",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "medium" }],
          },
        },
      ],
      allocateId,
    });
    expect(withThird.map((p) => p.label)).toEqual([
      "GPT-6.3-Astra",
      "Claude Opus 5.5",
      "Gemini 4 Neon",
      "Claude Opus 5.5 2",
      "Claude Opus 5.5 3",
    ]);
  });

  it("extracts @mentions without matching email addresses", () => {
    let seq = 0;
    const participants = normalizeParticipants({
      drafts: [
        {
          label: "Opus",
          handle: "opus",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
          },
        },
        {
          label: "Astra",
          handle: "astra",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.3-astra",
          },
        },
      ],
      allocateId: () => GroupChatParticipantId.make(`p-${++seq}`),
    });

    expect(extractMentionedParticipantIds("Hey @astra, thoughts?", participants)).toEqual([
      participants[1]!.id,
    ]);
    expect(extractMentionedParticipantIds("email me at foo@opus.com", participants)).toEqual([]);
  });

  it("parses [PASS] variants and detects pass prefixes during streaming", () => {
    expect(parsePassResponse("[PASS]")).toEqual({ passed: true, reason: null });
    expect(parsePassResponse("  [pass]: Nothing new to add  ")).toEqual({
      passed: true,
      reason: "Nothing new to add",
    });
    expect(parsePassResponse("**[PASS]**")).toEqual({ passed: true, reason: null });
    expect(parsePassResponse("[PASS] already covered by Opus")).toEqual({
      passed: true,
      reason: "already covered by Opus",
    });
    expect(parsePassResponse("**Takeaway:** [PASS] is a keyword")).toEqual({
      passed: false,
      reason: null,
    });
    expect(isPossiblePassPrefix("[PA")).toBe(true);
    expect(isPossiblePassPrefix("**[PA")).toBe(true);
    expect(isPossiblePassPrefix("[PASS]: ok")).toBe(true);
    expect(isPossiblePassPrefix("**Use")).toBe(false);
  });

  it("freezes parallel prompts to pre-round history and delivers sequential peer replies immediately", () => {
    const roomId = GroupChatRoomId.make("room-1");
    const round1 = GroupChatRoundId.make("round-1");
    const round2 = GroupChatRoundId.make("round-2");
    let seq = 0;
    const participants = normalizeParticipants({
      drafts: [
        {
          label: "Opus",
          handle: "opus",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "high" }],
          },
        },
        {
          label: "Astra",
          handle: "astra",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.3-astra",
            options: [{ id: "effort", value: "high" }],
          },
        },
        {
          label: "Neon",
          handle: "neon",
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            options: [{ id: "thought_level", value: "high" }],
          },
        },
      ],
      allocateId: () => GroupChatParticipantId.make(`p-${++seq}`),
    });

    const user1: GroupChatMessage = {
      id: GroupChatMessageId.make("m1"),
      roomId,
      seq: 1,
      roundId: round1,
      role: "user",
      participantId: null,
      authorLabel: "You",
      modelSelection: null,
      replyTo: null,
      turnMode: "parallel",
      direct: false,
      targetParticipantIds: participants.map((p) => p.id),
      status: "completed",
      text: "Offline sync options?",
      passReason: null,
      error: null,
      pendingInteraction: null,
      backingThreadId: null,
      backingRunId: null,
      createdAt: "2026-12-13T00:00:00.000Z",
      completedAt: "2026-12-13T00:00:00.000Z",
    };
    const fastThirdReply: GroupChatMessage = {
      ...user1,
      id: GroupChatMessageId.make("m4"),
      seq: 4,
      role: "participant",
      participantId: participants[2]!.id,
      authorLabel: "Neon",
      modelSelection: participants[2]!.modelSelection,
      text: "**Use CRDTs.**",
    };

    // Parallel #2 must NOT see fast same-round sibling #3 and must NOT advance maxDeliveredSeq past user1.
    const parallelPrompt = buildParticipantPrompt({
      participant: participants[1]!,
      allParticipants: participants,
      priorMessages: [user1, fastThirdReply],
      currentUserMessage: user1,
      currentMessageSeq: 3,
      turnMode: "parallel",
      isFirstTurn: true,
      allowPass: true,
    });
    expect(parallelPrompt.prompt).not.toContain("**Use CRDTs.**");
    expect(parallelPrompt.maxDeliveredSeq).toBe(1);

    // Sequential #2 DOES see #1's completed reply in the same round and advances maxDeliveredSeq to 2.
    const opusReply: GroupChatMessage = {
      ...user1,
      id: GroupChatMessageId.make("m2"),
      seq: 2,
      turnMode: "sequential",
      role: "participant",
      participantId: participants[0]!.id,
      authorLabel: "Opus",
      modelSelection: participants[0]!.modelSelection,
      text: "**Use an op-log.**",
    };
    const seqPrompt = buildParticipantPrompt({
      participant: participants[1]!,
      allParticipants: participants,
      priorMessages: [user1, opusReply],
      currentUserMessage: { ...user1, turnMode: "sequential" },
      currentMessageSeq: 3,
      turnMode: "sequential",
      isFirstTurn: true,
      allowPass: true,
    });
    expect(seqPrompt.prompt).toContain("Earlier replies to this message in the current round:");
    expect(seqPrompt.prompt).toContain("[Opus (high)]:\n**Use an op-log.**");
    expect(seqPrompt.maxDeliveredSeq).toBe(2);

    // On Round 2, Opus (lastSeenSeq = 1) sees Neon's reply (seq 4) and Astra's Ask Anyway reply (deliverySeq 6).
    const astraDelayedAskAnyway: GroupChatMessage = {
      ...opusReply,
      id: GroupChatMessageId.make("m3"),
      seq: 3,
      deliverySeq: 6,
      participantId: participants[1]!.id,
      authorLabel: "Astra",
      modelSelection: participants[1]!.modelSelection,
      text: "**Use an outbox queue.**",
    };
    const user2: GroupChatMessage = {
      ...user1,
      id: GroupChatMessageId.make("m7"),
      seq: 7,
      roundId: round2,
      text: "What about iOS storage?",
    };

    const round2Opus = buildParticipantPrompt({
      participant: { ...participants[0]!, lastSeenSeq: 5 },
      allParticipants: participants,
      priorMessages: [user1, opusReply, astraDelayedAskAnyway, fastThirdReply, user2],
      currentUserMessage: user2,
      currentMessageSeq: 8,
      turnMode: "parallel",
      isFirstTurn: false,
      allowPass: true,
    });
    expect(round2Opus.prompt).toContain("[Astra (high)]:\n**Use an outbox queue.**");
    expect(round2Opus.prompt).not.toContain("**Use CRDTs.**");
    expect(round2Opus.maxDeliveredSeq).toBe(7);
  });
});
