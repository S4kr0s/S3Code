import type { TimelineEntry } from "../session-logic";
import type { VoiceTranscriptTurn } from "./voiceChatStore";

/** Places each spoken turn before the first timeline entry that is newer than it. */
export function mergeVoiceTurns(
  entries: ReadonlyArray<TimelineEntry>,
  turns: ReadonlyArray<VoiceTranscriptTurn>,
): ReadonlyArray<TimelineEntry> {
  if (turns.length === 0) return entries;
  const merged: TimelineEntry[] = [];
  let next = 0;
  const pushTurnsBefore = (createdAt: string | null) => {
    while (next < turns.length && (createdAt === null || turns[next]!.createdAt < createdAt)) {
      const turn = turns[next]!;
      merged.push({
        id: turn.id,
        kind: "voice-turn",
        createdAt: turn.createdAt,
        speaker: turn.speaker,
        text: turn.text,
      });
      next += 1;
    }
  };
  for (const entry of entries) {
    pushTurnsBefore(entry.createdAt);
    merged.push(entry);
  }
  pushTurnsBefore(null);
  return merged;
}
