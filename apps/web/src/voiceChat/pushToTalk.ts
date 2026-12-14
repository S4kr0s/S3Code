import type { ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { useEffect, useRef } from "react";

import { isCommandPaletteOpen } from "../commandPaletteBus";
import { resolveShortcutCommand, shortcutLabelForCommand } from "../keybindings";
import { getTerminalFocusOwner } from "../lib/terminalFocus";
import { readActiveVoiceCall } from "./voiceChatStore";

type Held = { code: string; modifiers: string[] };

// Module-level: a hold that began before a route change still ends on its keyup.
let held: Held | null = null;

function release(event: KeyboardEvent | null) {
  const press = held;
  if (!press) return;
  // macOS can omit the letter keyup while Command is held, so a released modifier ends it too.
  if (event && (event.code || event.key) !== press.code && !press.modifiers.includes(event.key))
    return;
  endHold();
  const call = readActiveVoiceCall();
  if (call?.pushToTalk) call.setMuted(true);
}
const releaseOnBlur = () => release(null);
const releaseOnHide = () => {
  if (document.visibilityState === "hidden") release(null);
};

function endHold() {
  held = null;
  window.removeEventListener("keyup", release, true);
  window.removeEventListener("blur", releaseOnBlur);
  document.removeEventListener("visibilitychange", releaseOnHide);
}

function beginHold(press: Held) {
  endHold();
  held = press;
  window.addEventListener("keyup", release, true);
  window.addEventListener("blur", releaseOnBlur);
  document.addEventListener("visibilitychange", releaseOnHide);
}

/**
 * The push-to-talk chord. In push-to-talk calls, holding it opens the microphone and releasing
 * closes it; in open-microphone calls a press toggles mute. With no call, a press starts one.
 * The window's call host owns it, so the chord works on every route, Settings included.
 */
export function usePushToTalkShortcut(input: {
  keybindings: ResolvedKeybindingsConfig;
  enabled: boolean;
  startCall: () => void;
}): void {
  const current = useRef(input);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed inputs to the window keyboard listener
  useEffect(() => {
    current.current = input;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the window keyboard listener for the push-to-talk chord
  useEffect(() => {
    if (!input.enabled || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented || isCommandPaletteOpen()) return;
      if (event.target instanceof Element && event.target.closest("[data-keybinding-capture]"))
        return;
      const command = resolveShortcutCommand(event, current.current.keybindings, {
        matchCommand: (candidate) => candidate === "voiceChat.pushToTalk",
        readContext: () => ({ terminalFocus: getTerminalFocusOwner() !== null }),
      });
      if (command !== "voiceChat.pushToTalk") return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      const call = readActiveVoiceCall();
      if (!call) {
        current.current.startCall();
        return;
      }
      if (!call.pushToTalk) {
        call.setMuted(!call.state.muted);
        return;
      }
      beginHold({
        code: event.code || event.key,
        modifiers: ["Alt", "Control", "Meta", "Shift"].filter((key) => event.getModifierState(key)),
      });
      call.setMuted(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      release(null);
    };
  }, [input.enabled]);
}

export const pushToTalkShortcutLabel = (keybindings: ResolvedKeybindingsConfig) =>
  shortcutLabelForCommand(keybindings, "voiceChat.pushToTalk", {
    context: { terminalFocus: false },
  });
