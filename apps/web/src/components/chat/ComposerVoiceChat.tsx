import type { ResolvedKeybindingsConfig, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { AudioLinesIcon, MicIcon, MicOffIcon, PhoneOffIcon, XIcon } from "lucide-react";
import type { PointerEvent } from "react";

import { cn } from "~/lib/utils";
import type { LiveCallState } from "~/voiceChat/liveCall";
import { pushToTalkShortcutLabel } from "~/voiceChat/pushToTalk";
import { useVoiceChatView, voiceCall, type VoiceChatView } from "~/voiceChat/useVoiceChat";
import { useActiveVoiceCall } from "~/voiceChat/voiceChatStore";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";

const keepFocus = (event: PointerEvent) => event.preventDefault();

/** Starts or ends a spoken conversation about the thread; separate from the dictation mic. */
function ComposerVoiceChatButton(props: {
  view: VoiceChatView;
  disabled: boolean;
  shortcutLabel?: string | null;
  onStart: () => void;
  onHangUp: () => void;
}) {
  const gt = useGT();
  const { active } = props.view;
  const connecting = props.view.state?.phase === "connecting";
  const label = active ? gt`End voice chat` : gt`Start voice chat with the agent`;
  const onClick = () => (active ? props.onHangUp() : props.disabled ? undefined : props.onStart());
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={label}
          aria-pressed={active}
          disabled={!active && props.disabled}
          onPointerDown={keepFocus}
          onClick={onClick}
          className="shrink-0"
          data-voice-chat-button="true"
        />
      }
      label={props.shortcutLabel ? `${label} (${props.shortcutLabel})` : label}
    >
      {connecting ? (
        <Spinner aria-hidden size="sm" />
      ) : active ? (
        <PhoneOffIcon />
      ) : (
        <AudioLinesIcon />
      )}
    </SharedTooltipTrigger>
  );
}

type Gt = ReturnType<typeof useGT>;

function phaseLabel(gt: Gt, state: LiveCallState) {
  switch (state.phase) {
    case "connecting":
      return gt({ context: "voice chat status" })`Connecting…`;
    case "listening":
      return state.working
        ? gt({ context: "voice chat status" })`Agent is working…`
        : gt({ context: "voice chat status" })`Listening`;
    case "speaking":
      return gt({ context: "voice chat status" })`Speaking`;
    case "working":
      return gt({ context: "voice chat status" })`Agent is working…`;
    case "ending":
      return gt({ context: "voice chat status" })`Hanging up…`;
    case "ended":
      return gt({ context: "voice chat status" })`Call ended`;
    case "error":
      return gt({ context: "voice chat status" })`Call failed`;
  }
}

function errorText(gt: Gt, view: VoiceChatView): string | null {
  const error = view.state?.error;
  if (!error) return null;
  switch (error.code) {
    case "microphone-denied":
      return gt`Microphone access was denied. Allow it in System Settings and try again.`;
    case "microphone-unavailable":
      return gt`No microphone is available.`;
    case "connection-failed":
      return gt`The voice connection could not be set up.`;
    case "connection-lost":
      return gt`The voice connection was lost.`;
    case "session-refused":
      switch (view.refusal) {
        case "missing-key":
          return gt`No OpenAI key found. Add a Keychain item named "T3 Voice" or set a key in Settings → Voice.`;
        case "ambiguous-key":
          return gt`Several Keychain items are named "T3 Voice". Choose which one to use.`;
        case "unreadable-key":
          return gt`The OpenAI key could not be read. Check the Keychain item or Settings → Voice.`;
        case "rejected-key":
          return gt`OpenAI rejected the key or the account has no credit.`;
        case "rate-limit":
          return gt`OpenAI is rate limiting voice chat. Try again shortly.`;
        case "invalid-offer":
          return gt`OpenAI could not accept this browser's audio setup.`;
        default:
          return gt`The voice chat could not start.`;
      }
  }
}

/** Floats above the composer during a call: status, captions, mute, hang up, and the key picker. */
export function ComposerVoiceChatPanel(props: {
  view: VoiceChatView;
  onMute: (muted: boolean) => void;
  onHangUp: () => void;
  onChooseKeychainItem: (id: string) => void;
  onDismiss: () => void;
  /** Set during a push-to-talk call: the chord that opens the microphone. */
  pushToTalkLabel?: string | null;
}) {
  const gt = useGT();
  const { state, keychainCandidates } = props.view;
  if (!state || state.phase === "ended") return null;
  const label = phaseLabel(gt, state);
  const failure = errorText(gt, props.view);
  const caption = state.assistantCaption || state.userCaption;
  return (
    <div
      data-voice-chat-panel="true"
      role="status"
      aria-live="polite"
      className="pointer-events-auto flex max-w-[min(32rem,100%)] flex-col gap-2 rounded-2xl border bg-popover px-3 py-2 text-popover-foreground text-sm shadow-lg"
    >
      <div className="flex items-center gap-2">
        <AudioLinesIcon
          aria-hidden
          className={cn(
            "size-4 shrink-0",
            state.phase === "error" ? "text-destructive" : "text-primary",
          )}
        />
        <span className="font-medium">{label}</span>
        {state.muted ? (
          <span className="text-muted-foreground">
            {props.pushToTalkLabel
              ? gt({ context: "voice chat" })`Hold ${{ shortcut: props.pushToTalkLabel }} to talk`
              : gt({ context: "voice chat" })`Muted`}
          </span>
        ) : null}
        <div className="ms-auto flex items-center gap-1">
          {props.view.active ? (
            <>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={state.muted ? gt`Unmute microphone` : gt`Mute microphone`}
                aria-pressed={state.muted}
                onPointerDown={keepFocus}
                onClick={() => props.onMute(!state.muted)}
              >
                {state.muted ? <MicOffIcon /> : <MicIcon />}
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="destructive"
                aria-label={gt`End voice chat`}
                onPointerDown={keepFocus}
                onClick={props.onHangUp}
              >
                <PhoneOffIcon />
              </Button>
            </>
          ) : (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Dismiss`}
              onClick={props.onDismiss}
            >
              <XIcon />
            </Button>
          )}
        </div>
      </div>
      {failure ? <p className="text-muted-foreground">{failure}</p> : null}
      {caption && !failure ? <p className="line-clamp-2 text-muted-foreground">{caption}</p> : null}
      {keychainCandidates && keychainCandidates.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {keychainCandidates.map((candidate) => (
            <li key={candidate.id}>
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="w-full justify-start"
                onClick={() => props.onChooseKeychainItem(candidate.id)}
              >
                {candidate.hint}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function useVoiceChatActive(): boolean {
  return useVoiceChatView().active;
}

/** Keeps ChatComposer's S3 voice-chat touch points to isolated one-liners so upstream merges stay conflict-free. */
export function ComposerVoiceChatSlot(props: {
  readonly routeThreadRef: ScopedThreadRef;
  readonly disabled: boolean;
  readonly keybindings: ResolvedKeybindingsConfig;
}) {
  const voiceChatView = useVoiceChatView();
  return (
    <ComposerVoiceChatButton
      view={voiceChatView}
      disabled={props.disabled}
      shortcutLabel={pushToTalkShortcutLabel(props.keybindings)}
      onStart={() => voiceCall.start(props.routeThreadRef)}
      onHangUp={voiceCall.hangUp}
    />
  );
}

export function ComposerVoiceChatPanelHost(props: {
  readonly keybindings: ResolvedKeybindingsConfig;
}) {
  const voiceChatView = useVoiceChatView();
  const activeVoiceCall = useActiveVoiceCall();
  if (!voiceChatView.state) return null;
  const pushToTalkLabel = pushToTalkShortcutLabel(props.keybindings);
  return (
    <div className="relative">
      <div className="pointer-events-none absolute inset-x-0 bottom-full z-20 mb-2 flex justify-center">
        <ComposerVoiceChatPanel
          view={voiceChatView}
          onMute={voiceCall.setMuted}
          onHangUp={voiceCall.hangUp}
          onChooseKeychainItem={voiceCall.chooseKeychainItem}
          onDismiss={voiceCall.dismiss}
          pushToTalkLabel={activeVoiceCall?.pushToTalk ? pushToTalkLabel : null}
        />
      </div>
    </div>
  );
}
