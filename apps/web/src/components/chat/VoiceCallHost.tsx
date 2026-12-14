import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";

import { hasActiveVoiceInputMatching } from "~/speech/voiceInputSession";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { readEnvironmentScope } from "~/state/session";
import { readShell } from "~/voiceChat/appBridge";
import { DesktopCallOverlaySync, desktopOverlayAvailable } from "~/voiceChat/desktopOverlay";
import { pushToTalkShortcutLabel, usePushToTalkShortcut } from "~/voiceChat/pushToTalk";
import { useVoiceCallHost, useVoiceChatView, voiceCall } from "~/voiceChat/useVoiceChat";
import { useActiveVoiceCall } from "~/voiceChat/voiceChatStore";
import { ComposerVoiceChatPanel } from "./ComposerVoiceChat";

/**
 * Runs the voice call for the whole window, so it keeps going in Settings, drafts and on any
 * thread. Where no composer is on screen, it shows the call's controls itself.
 */
export function VoiceCallHost(props: {
  /** The thread on screen, if any: the default for voice tools and the push-to-talk start. */
  readonly shownThread: ScopedThreadRef | null;
  readonly composerVisible: boolean;
}) {
  const start = useVoiceCallHost(props.shownThread);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const view = useVoiceChatView();
  const activeCall = useActiveVoiceCall();
  usePushToTalkShortcut({
    keybindings,
    enabled: true,
    startCall: () => {
      const ref = props.shownThread;
      if (
        !ref ||
        readShell(ref) === null ||
        !readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope) ||
        hasActiveVoiceInputMatching(() => true)
      )
        return;
      start(ref);
    },
  });

  return (
    <>
      {desktopOverlayAvailable() ? <DesktopCallOverlaySync /> : null}
      {view.state && !props.composerVisible ? (
        <div className="pointer-events-none fixed inset-x-0 bottom-4 z-100 flex justify-center px-4">
          <ComposerVoiceChatPanel
            view={view}
            onMute={voiceCall.setMuted}
            onHangUp={voiceCall.hangUp}
            onChooseKeychainItem={voiceCall.chooseKeychainItem}
            onDismiss={voiceCall.dismiss}
            pushToTalkLabel={activeCall?.pushToTalk ? pushToTalkShortcutLabel(keybindings) : null}
          />
        </div>
      ) : null}
    </>
  );
}
