import { DEFAULT_VOICE_CHAT_VOICE, VoiceChatVoice } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";

/** Device-local voice chat choices; kept out of the upstream settings schema to keep merges small. */
export type VoiceChatPreferences = {
  readonly voice: VoiceChatVoice;
  /** The microphone opens only while the push-to-talk shortcut is held. */
  readonly pushToTalk: boolean;
  /** Show the floating call overlay at the top of the screen (desktop app only). */
  readonly overlay: boolean;
};

const STORAGE_KEY = "t3code:voice-chat:preferences";
const DEFAULTS: VoiceChatPreferences = {
  voice: DEFAULT_VOICE_CHAT_VOICE,
  pushToTalk: false,
  overlay: true,
};
const isVoice = Schema.is(VoiceChatVoice);

let current: VoiceChatPreferences | null = null;
const listeners = new Set<() => void>();

export function readVoiceChatPreferences(): VoiceChatPreferences {
  if (current) return current;
  let stored: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}");
    if (typeof parsed === "object" && parsed !== null) stored = parsed as Record<string, unknown>;
  } catch {
    // Unreadable preferences fall back to the defaults.
  }
  current = {
    voice: isVoice(stored.voice) ? stored.voice : DEFAULTS.voice,
    pushToTalk: typeof stored.pushToTalk === "boolean" ? stored.pushToTalk : DEFAULTS.pushToTalk,
    overlay: typeof stored.overlay === "boolean" ? stored.overlay : DEFAULTS.overlay,
  };
  return current;
}

export function updateVoiceChatPreferences(patch: Partial<VoiceChatPreferences>) {
  current = { ...readVoiceChatPreferences(), ...patch };
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
  } catch {
    // Without storage the choice lasts until reload.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useVoiceChatPreferences(): VoiceChatPreferences {
  return useSyncExternalStore(subscribe, readVoiceChatPreferences, () => DEFAULTS);
}
