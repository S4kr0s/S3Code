import { useGT } from "gt-react";
import { useEffect } from "react";

import { useVoiceChatPreferences } from "./preferences";
import { readActiveVoiceCall, useActiveVoiceCall, type ActiveVoiceCall } from "./voiceChatStore";

type OverlayBridge = {
  update(state: unknown): void;
  onCommand(listener: (action: string) => void): () => void;
};

declare global {
  interface Window {
    /** S3 Code's desktop preload; absent in browsers. */
    s3VoiceCallOverlay?: OverlayBridge;
  }
}

export const desktopOverlayAvailable = () =>
  typeof window !== "undefined" && window.s3VoiceCallOverlay !== undefined;

type Labels = { status: string; mute: string; unmute: string; hangUp: string };

/** What the overlay window receives: phase, mute, a caption and display labels; never error causes. */
function overlayStateFor(call: ActiveVoiceCall | null, labels: Labels) {
  if (!call) return null;
  const { state } = call;
  if (state.phase === "ended" || state.phase === "error") return null;
  return {
    phase: state.phase,
    muted: state.muted,
    pushToTalk: call.pushToTalk,
    working: state.working,
    caption: state.phase === "speaking" ? state.assistantCaption : state.userCaption,
    labels,
  };
}

/**
 * Mirrors the active call into the desktop overlay window and runs its buttons.
 * Mount once per window; the overlay shows only while the app is in the background.
 */
export function DesktopCallOverlaySync() {
  useDesktopCallOverlay();
  return null;
}

function useDesktopCallOverlay() {
  const gt = useGT();
  const call = useActiveVoiceCall();
  const { overlay } = useVoiceChatPreferences();
  const bridge = typeof window === "undefined" ? undefined : window.s3VoiceCallOverlay;
  const statusLabel = (() => {
    const state = call?.state;
    if (!state) return "";
    if (state.phase === "connecting") return gt({ context: "voice chat status" })`Connecting…`;
    if (state.phase === "ending") return gt({ context: "voice chat status" })`Hanging up…`;
    if (state.working || state.phase === "working")
      return gt({ context: "voice chat status" })`Agent is working…`;
    if (state.phase === "speaking") return gt({ context: "voice chat status" })`Speaking`;
    if (state.muted && call.pushToTalk) return gt`Voice chat · push to talk`;
    if (state.muted) return gt({ context: "voice chat" })`Muted`;
    return gt({ context: "voice chat status" })`Listening`;
  })();
  const payload = overlay
    ? overlayStateFor(call, {
        status: statusLabel,
        mute: gt`Mute microphone`,
        unmute: gt`Unmute microphone`,
        hangUp: gt`End voice chat`,
      })
    : null;
  const serialized = payload ? JSON.stringify(payload) : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes call state to the desktop overlay window over IPC
  useEffect(() => {
    bridge?.update(serialized === null ? null : JSON.parse(serialized));
  }, [bridge, serialized]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs the overlay window's buttons against the active call, and closes the overlay on unmount
  useEffect(() => {
    if (!bridge) return;
    const unsubscribe = bridge.onCommand((action) => {
      const active = readActiveVoiceCall();
      if (!active) return;
      if (action === "hang-up") active.hangUp();
      else if (action === "mute") active.setMuted(true);
      else if (action === "unmute") active.setMuted(false);
    });
    return () => {
      unsubscribe();
      bridge.update(null);
    };
  }, [bridge]);
}
