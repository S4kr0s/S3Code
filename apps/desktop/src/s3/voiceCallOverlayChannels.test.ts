import { describe, expect, it } from "vite-plus/test";

import {
  isVoiceCallOverlayAction,
  parseVoiceCallOverlayState,
} from "./voiceCallOverlayChannels.ts";

describe("voice call overlay IPC", () => {
  it("keeps only known, bounded fields", () => {
    const state = parseVoiceCallOverlayState({
      phase: "speaking",
      muted: true,
      pushToTalk: false,
      working: false,
      caption: "x".repeat(1_000),
      labels: { status: "Speaking", mute: "Mute", unmute: "Unmute", hangUp: "End" },
      error: { cause: "sk-secret" },
    });
    expect(state?.caption).toHaveLength(300);
    expect(JSON.stringify(state)).not.toContain("sk-secret");
  });

  it("rejects unknown phases and actions", () => {
    expect(parseVoiceCallOverlayState({ phase: "error" })).toBeNull();
    expect(parseVoiceCallOverlayState("listening")).toBeNull();
    expect(isVoiceCallOverlayAction("hang-up")).toBe(true);
    expect(isVoiceCallOverlayAction("eval")).toBe(false);
  });
});
