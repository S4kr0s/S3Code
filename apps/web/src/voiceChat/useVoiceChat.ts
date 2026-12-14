import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { startVoiceChatSession } from "@t3tools/client-runtime/voice-input";
import {
  type ScopedThreadRef,
  VoiceChatError,
  type VoiceChatKeychainCandidate,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { useEffect, useRef, useSyncExternalStore } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { chooseRecordingMicrophone } from "../speech/browserMicrophones";
import { requestMicrophone } from "../speech/requestMicrophone";
import { runEnvironmentSpeech } from "../speech/runEnvironmentSpeech";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readPreparedConnection } from "../state/session";
import { environmentThreadShells } from "../state/threads";
import { buildThreadRouteParams } from "../threadRoutes";
import { createAppBridgeDeps, readMessages, readShell, useVoiceCommands } from "./appBridge";
import { LiveCall, type LiveCallState } from "./liveCall";
import { readVoiceChatPreferences } from "./preferences";
import {
  appendTranscriptDelta,
  persistTranscript,
  readActiveVoiceCall,
  setActiveVoiceCall,
} from "./voiceChatStore";
import { announceTransition, createToolRunner, threadDigest } from "./threadBridge";

const KEYCHAIN_CHOICE_KEY = "t3code:voice-chat:keychain-choice";
const isVoiceChatError = Schema.is(VoiceChatError);

export type VoiceChatRefusal = VoiceChatError["reason"] | null;

/** The window's one voice call, as every control (composer, call indicator, overlay) shows it. */
export type VoiceChatView = {
  readonly state: LiveCallState | null;
  /** Several Keychain items match; the user picks one before the next try. */
  readonly keychainCandidates: ReadonlyArray<VoiceChatKeychainCandidate> | null;
  readonly refusal: VoiceChatRefusal;
  readonly active: boolean;
};

const sameRef = (a: ScopedThreadRef, b: ScopedThreadRef | null) =>
  b !== null && a.environmentId === b.environmentId && a.threadId === b.threadId;

function readStoredChoice(): string | undefined {
  try {
    return window.localStorage.getItem(KEYCHAIN_CHOICE_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

function storeChoice(id: string | null) {
  try {
    if (id) window.localStorage.setItem(KEYCHAIN_CHOICE_KEY, id);
    else window.localStorage.removeItem(KEYCHAIN_CHOICE_KEY);
  } catch {
    // Without storage the picker simply asks again next time.
  }
}

type Slot = { call: LiveCall; ref: ScopedThreadRef; stop: () => void };

const IDLE_VIEW: VoiceChatView = {
  state: null,
  keychainCandidates: null,
  refusal: null,
  active: false,
};

// Module scope: the call outlives every route, so its controls read it from here.
let view = IDLE_VIEW;
let slot: Slot | null = null;
let lastStartRef: ScopedThreadRef | null = null;
let starter: ((ref: ScopedThreadRef, keychainChoice?: string) => void) | null = null;
const viewListeners = new Set<() => void>();

function setView(patch: Partial<VoiceChatView>) {
  const next = { ...view, ...patch };
  view = {
    ...next,
    active: next.state !== null && next.state.phase !== "ended" && next.state.phase !== "error",
  };
  for (const listener of viewListeners) listener();
}

export function useVoiceChatView(): VoiceChatView {
  return useSyncExternalStore(
    (listener) => {
      viewListeners.add(listener);
      return () => viewListeners.delete(listener);
    },
    () => view,
    () => IDLE_VIEW,
  );
}

function endCall() {
  const current = slot;
  if (!current) return;
  slot = null;
  current.stop();
  current.call.hangUp();
}

/** The controls the composer and the call indicator bind to; the host runs the call itself. */
export const voiceCall = {
  /** Starts a call about `ref`; a no-op while the call host is not mounted or a call is up. */
  start: (ref: ScopedThreadRef) => starter?.(ref),
  chooseKeychainItem: (id: string) => {
    storeChoice(id);
    setView({ keychainCandidates: null });
    if (lastStartRef) starter?.(lastStartRef, id);
  },
  setMuted: (muted: boolean) => slot?.call.setMuted(muted),
  hangUp: endCall,
  dismiss: () => {
    if (slot) return;
    setView(IDLE_VIEW);
  },
};

/**
 * Runs the window's one live voice call. Mount once near the app root: the call survives route
 * changes (Settings, drafts, any thread) and hangs up only when the host goes away. Tools that
 * name no thread act on `shownThread`, the thread on screen; with none they need a thread id.
 */
export function useVoiceCallHost(shownThread: ScopedThreadRef | null) {
  const shownRef = useRef(shownThread);
  const commands = useVoiceCommands();
  const navigate = useNavigate();

  const start = useStableCallback((ref: ScopedThreadRef, keychainChoice?: string) => {
    if (slot) return;
    lastStartRef = ref;
    setView({ keychainCandidates: null, refusal: null });
    const choice = keychainChoice ?? readStoredChoice();
    const watchers = new Map<string, () => void>();
    const watchThread = (watched: ScopedThreadRef) => {
      const key = scopedThreadKey(watched);
      if (watchers.has(key)) return;
      let previous = readShell(watched);
      watchers.set(
        key,
        appAtomRegistry.subscribe(environmentThreadShells.threadShellAtom(watched), (next) => {
          const shown = sameRef(watched, shownRef.current);
          const announcement = announceTransition(
            previous,
            next,
            readMessages(watched),
            shown ? null : (next?.title ?? previous?.title ?? ""),
          );
          previous = next;
          if (!announcement) return;
          if (announcement.context) call.note(announcement.context);
          call.announce(announcement.spoken);
        }),
      );
    };
    const stopWatching = () => {
      for (const unsubscribe of watchers.values()) unsubscribe();
      watchers.clear();
    };
    const deps = createAppBridgeDeps({
      shownThread: () => shownRef.current,
      commands,
      watchThread,
      openThread: async (target) => {
        await navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(target),
        });
      },
    });
    const shell = readShell(ref);
    // The transcript belongs to the thread the call is about, wherever the user goes meanwhile.
    const threadKey = scopedThreadKey(ref);
    const preferences = readVoiceChatPreferences();
    const callControls = {
      setMuted: (muted: boolean) => call.setMuted(muted),
      hangUp: endCall,
    };
    const call = new LiveCall({
      startMuted: preferences.pushToTalk,
      onTranscript: (speaker, delta) => appendTranscriptDelta(threadKey, speaker, delta),
      getMicrophone: async () => requestMicrophone(await chooseRecordingMicrophone()),
      createPeerConnection: () => new RTCPeerConnection(),
      createAudioSink: () => new Audio(),
      exchangeOffer: (sdp, signal) => {
        const prepared = readPreparedConnection(ref.environmentId);
        if (!prepared) return Promise.reject(new Error("environment not connected"));
        return runEnvironmentSpeech(
          startVoiceChatSession(prepared, {
            sdp,
            thread: {
              id: ref.threadId,
              title: (shell?.title ?? "").slice(0, 300),
              context: threadDigest(readShell(ref), readMessages(ref)),
            },
            ...(choice ? { keychainChoice: choice } : {}),
            voice: preferences.voice,
          }),
          { signal },
        );
      },
      runTool: createToolRunner(deps),
      onState: (next) => {
        const over = next.phase === "ended" || next.phase === "error";
        const published = readActiveVoiceCall();
        if (!over) {
          setActiveVoiceCall({
            threadKey,
            state: next,
            pushToTalk: preferences.pushToTalk,
            ...callControls,
          });
        } else if (published?.setMuted === callControls.setMuted) {
          setActiveVoiceCall(null);
          persistTranscript(threadKey);
        }
        const cause = next.error?.code === "session-refused" ? next.error.cause : undefined;
        const refused = isVoiceChatError(cause) ? cause : null;
        if (refused?.reason === "ambiguous-key") storeChoice(null);
        setView({
          state: next,
          ...(refused ? { refusal: refused.reason } : {}),
          ...(refused?.reason === "ambiguous-key"
            ? { keychainCandidates: refused.candidates ?? [] }
            : {}),
        });
        if (over && slot?.call === call) {
          slot.stop();
          slot = null;
        }
      },
    });
    watchThread(ref);
    slot = { call, ref, stop: stopWatching };
    if (choice) storeChoice(choice);
    void call.start();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The running call's tools read the thread on screen outside React.
  useEffect(() => {
    shownRef.current = shownThread;
  }, [shownThread]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Hands the module-level controls a starter bound to this window's commands and router; hangs up and releases the microphone when the host goes away.
  useEffect(() => {
    starter = start;
    return () => {
      if (starter === start) starter = null;
      endCall();
    };
  }, [start]);

  return start;
}
