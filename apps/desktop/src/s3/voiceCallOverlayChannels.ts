/** IPC between the web app, the main process and the voice call overlay window. */
export const VOICE_CALL_OVERLAY_UPDATE_CHANNEL = "s3:voice-call-overlay:update";
export const VOICE_CALL_OVERLAY_COMMAND_CHANNEL = "s3:voice-call-overlay:command";
export const VOICE_CALL_OVERLAY_STATE_CHANNEL = "s3:voice-call-overlay:state";
export const VOICE_CALL_OVERLAY_ACTION_CHANNEL = "s3:voice-call-overlay:action";

export type VoiceCallOverlayAction = "mute" | "unmute" | "hang-up";

/** What the overlay shows; never carries error causes, keys or thread content beyond the caption. */
export type VoiceCallOverlayState = {
  readonly phase: "connecting" | "listening" | "speaking" | "working" | "ending";
  readonly muted: boolean;
  readonly pushToTalk: boolean;
  readonly working: boolean;
  readonly caption: string;
  readonly labels: {
    readonly status: string;
    readonly mute: string;
    readonly unmute: string;
    readonly hangUp: string;
  };
};

const PHASES = new Set(["connecting", "listening", "speaking", "working", "ending"]);
const ACTIONS = new Set(["mute", "unmute", "hang-up"]);

const text = (value: unknown, max: number) =>
  typeof value === "string" ? value.slice(0, max) : "";

/** IPC input is untrusted: keep only the known fields, bounded. */
export function parseVoiceCallOverlayState(raw: unknown): VoiceCallOverlayState | null {
  if (typeof raw !== "object" || raw === null) return null;
  const input = raw as Record<string, unknown>;
  if (typeof input.phase !== "string" || !PHASES.has(input.phase)) return null;
  const labels =
    typeof input.labels === "object" && input.labels !== null
      ? (input.labels as Record<string, unknown>)
      : {};
  return {
    phase: input.phase as VoiceCallOverlayState["phase"],
    muted: input.muted === true,
    pushToTalk: input.pushToTalk === true,
    working: input.working === true,
    caption: text(input.caption, 300),
    labels: {
      status: text(labels.status, 80),
      mute: text(labels.mute, 80),
      unmute: text(labels.unmute, 80),
      hangUp: text(labels.hangUp, 80),
    },
  };
}

export const isVoiceCallOverlayAction = (value: unknown): value is VoiceCallOverlayAction =>
  typeof value === "string" && ACTIONS.has(value);
