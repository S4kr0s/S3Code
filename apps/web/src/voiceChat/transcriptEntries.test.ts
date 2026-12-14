import { describe, expect, it } from "vite-plus/test";

import type { TimelineEntry } from "../session-logic";
import { mergeVoiceTurns } from "./transcriptEntries";

const sent = (id: string, createdAt: string): TimelineEntry => ({
  id,
  kind: "sent-message",
  createdAt,
  runId: null,
  text: id,
});

describe("mergeVoiceTurns", () => {
  it("interleaves spoken turns by time and keeps later ones at the end", () => {
    const merged = mergeVoiceTurns(
      [sent("a", "2026-12-12T10:00:00.000Z"), sent("b", "2026-12-12T10:05:00.000Z")],
      [
        { id: "v1", speaker: "user", text: "Hi", createdAt: "2026-12-12T10:01:00.000Z" },
        { id: "v2", speaker: "assistant", text: "Ok", createdAt: "2026-12-12T10:06:00.000Z" },
      ],
    );
    expect(merged.map((entry) => entry.id)).toEqual(["a", "v1", "b", "v2"]);
  });
});
