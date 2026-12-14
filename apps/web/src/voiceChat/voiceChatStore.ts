import { useSyncExternalStore } from "react";

import type { LiveCallState, TranscriptSpeaker } from "./liveCall";

export type VoiceTranscriptTurn = {
  readonly id: string;
  readonly speaker: TranscriptSpeaker;
  readonly text: string;
  readonly createdAt: string;
};

/** The one live call, reachable from the shortcut, the timeline and the desktop overlay. */
export type ActiveVoiceCall = {
  readonly threadKey: string;
  readonly state: LiveCallState;
  readonly pushToTalk: boolean;
  readonly setMuted: (muted: boolean) => void;
  readonly hangUp: () => void;
};

const STORAGE_PREFIX = "t3code:voice-chat:transcript:";
const MAX_TURNS = 200;
const MAX_TURN_CHARS = 8_000;
// A pause this long from the same speaker starts a new row; GPT-Live sends no turn boundaries.
const TURN_GAP_MS = 2_500;
const NOTIFY_INTERVAL_MS = 300;

let activeCall: ActiveVoiceCall | null = null;
const callListeners = new Set<() => void>();

const transcripts = new Map<string, ReadonlyArray<VoiceTranscriptTurn>>();
const transcriptListeners = new Map<string, Set<() => void>>();
const lastDeltaAt = new Map<string, number>();
const pendingNotify = new Set<string>();
let notifyTimer: ReturnType<typeof setTimeout> | null = null;
let turnCounter = 0;

const EMPTY: ReadonlyArray<VoiceTranscriptTurn> = [];

export function setActiveVoiceCall(next: ActiveVoiceCall | null) {
  activeCall = next;
  for (const listener of callListeners) listener();
}

export const readActiveVoiceCall = () => activeCall;

function subscribeActiveCall(listener: () => void) {
  callListeners.add(listener);
  return () => callListeners.delete(listener);
}

export function useActiveVoiceCall(): ActiveVoiceCall | null {
  return useSyncExternalStore(subscribeActiveCall, readActiveVoiceCall, () => null);
}

function loadTranscript(threadKey: string): ReadonlyArray<VoiceTranscriptTurn> {
  const cached = transcripts.get(threadKey);
  if (cached) return cached;
  let loaded: ReadonlyArray<VoiceTranscriptTurn> = EMPTY;
  try {
    const raw = window.localStorage.getItem(STORAGE_PREFIX + threadKey);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (Array.isArray(parsed)) loaded = parsed.filter(isTurn);
  } catch {
    // Unreadable storage only loses earlier calls' transcript.
  }
  transcripts.set(threadKey, loaded);
  return loaded;
}

function isTurn(value: unknown): value is VoiceTranscriptTurn {
  if (typeof value !== "object" || value === null) return false;
  const turn = value as Record<string, unknown>;
  return (
    typeof turn.id === "string" &&
    (turn.speaker === "user" || turn.speaker === "assistant") &&
    typeof turn.text === "string" &&
    typeof turn.createdAt === "string"
  );
}

function notifyLater(threadKey: string) {
  pendingNotify.add(threadKey);
  if (notifyTimer) return;
  // Deltas arrive many times a second; the timeline re-derives at most this often.
  notifyTimer = setTimeout(flushNotify, NOTIFY_INTERVAL_MS);
}

function flushNotify() {
  notifyTimer = null;
  const keys = [...pendingNotify];
  pendingNotify.clear();
  for (const key of keys) for (const listener of transcriptListeners.get(key) ?? []) listener();
}

export function appendTranscriptDelta(
  threadKey: string,
  speaker: TranscriptSpeaker,
  delta: string,
  now = Date.now(),
) {
  if (!delta) return;
  const turns = loadTranscript(threadKey);
  const last = turns.at(-1);
  const previousAt = lastDeltaAt.get(threadKey) ?? 0;
  lastDeltaAt.set(threadKey, now);
  let next: VoiceTranscriptTurn[];
  if (last && last.speaker === speaker && now - previousAt < TURN_GAP_MS) {
    const text = (last.text + delta).slice(0, MAX_TURN_CHARS);
    next = [...turns.slice(0, -1), { ...last, text }];
  } else {
    turnCounter += 1;
    const turn: VoiceTranscriptTurn = {
      id: `voice-${now.toString(36)}-${turnCounter}`,
      speaker,
      text: delta.trimStart(),
      createdAt: new Date(now).toISOString(),
    };
    next = [...turns, turn].slice(-MAX_TURNS);
  }
  transcripts.set(threadKey, next);
  notifyLater(threadKey);
}

/** Writes the thread's transcript to storage; called when a call ends, not on every delta. */
export function persistTranscript(threadKey: string) {
  lastDeltaAt.delete(threadKey);
  const turns = transcripts.get(threadKey);
  if (!turns) return;
  try {
    const kept = turns.filter((turn) => turn.text.trim() !== "");
    if (kept.length === 0) window.localStorage.removeItem(STORAGE_PREFIX + threadKey);
    else window.localStorage.setItem(STORAGE_PREFIX + threadKey, JSON.stringify(kept));
  } catch {
    // Storage full or unavailable: the transcript stays for this session only.
  }
}

export function readTranscript(threadKey: string | null): ReadonlyArray<VoiceTranscriptTurn> {
  return threadKey === null ? EMPTY : loadTranscript(threadKey);
}

export function useVoiceTranscript(threadKey: string | null): ReadonlyArray<VoiceTranscriptTurn> {
  return useSyncExternalStore(
    (listener) => {
      if (threadKey === null) return () => undefined;
      const set = transcriptListeners.get(threadKey) ?? new Set();
      transcriptListeners.set(threadKey, set);
      set.add(listener);
      return () => set.delete(listener);
    },
    () => readTranscript(threadKey),
    () => EMPTY,
  );
}
