import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { appendTranscriptDelta, persistTranscript, readTranscript } from "./voiceChatStore";

describe("voice transcript", () => {
  const stored = new Map<string, string>();
  beforeEach(() => {
    stored.clear();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value),
        removeItem: (key: string) => stored.delete(key),
      },
    });
  });

  it("joins a speaker's deltas into one turn until the speaker changes or pauses", () => {
    const key = "env:thread-a";
    appendTranscriptDelta(key, "user", "Wie ", 1_000);
    appendTranscriptDelta(key, "user", "geht's?", 1_200);
    appendTranscriptDelta(key, "assistant", "Gut.", 1_500);
    appendTranscriptDelta(key, "assistant", "Noch was?", 9_000);
    expect(readTranscript(key).map((turn) => [turn.speaker, turn.text])).toEqual([
      ["user", "Wie geht's?"],
      ["assistant", "Gut."],
      ["assistant", "Noch was?"],
    ]);
  });

  it("keeps the transcript in storage once the call ends", () => {
    const key = "env:thread-b";
    appendTranscriptDelta(key, "user", "Status?", 1_000);
    persistTranscript(key);
    const saved = JSON.parse(stored.get(`t3code:voice-chat:transcript:${key}`)!);
    expect(saved).toMatchObject([{ speaker: "user", text: "Status?" }]);
  });
});
