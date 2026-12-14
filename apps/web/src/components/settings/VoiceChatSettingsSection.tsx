import { VoiceChatVoice } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { updateVoiceChatPreferences, useVoiceChatPreferences } from "~/voiceChat/preferences";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const voiceName = (voice: string) => voice.charAt(0).toUpperCase() + voice.slice(1);

/** S3 Code's live voice chat: the spoken voice, push-to-talk and the desktop call overlay. */
export function VoiceChatSettingsSection(props: { overlayAvailable: boolean }) {
  const gt = useGT();
  const preferences = useVoiceChatPreferences();
  return (
    <SettingsSection id="voice-chat" title={gt`Voice chat`}>
      <SettingsRow
        title={gt({ context: "voice chat setting" })`Voice`}
        description={gt`The voice the agent speaks with. A change applies to the next call.`}
        control={
          <Select
            value={preferences.voice}
            onValueChange={(value) => {
              if (value) updateVoiceChatPreferences({ voice: value as VoiceChatVoice });
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Voice chat voice`}>
              <SelectValue>{voiceName(preferences.voice)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {VoiceChatVoice.literals.map((voice) => (
                <SelectItem key={voice} value={voice}>
                  {voiceName(voice)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        title={gt`Push to talk`}
        description={gt`The microphone stays closed until you hold the push-to-talk shortcut. Change the shortcut under Keybindings. A change applies to the next call.`}
        control={
          <Switch
            checked={preferences.pushToTalk}
            onCheckedChange={(checked) => updateVoiceChatPreferences({ pushToTalk: checked })}
            aria-label={gt`Push to talk`}
          />
        }
      />
      {props.overlayAvailable ? (
        <SettingsRow
          title={gt`Call overlay`}
          description={gt`Shows the call at the top of the screen, below the camera, while you work in other apps.`}
          control={
            <Switch
              checked={preferences.overlay}
              onCheckedChange={(checked) => updateVoiceChatPreferences({ overlay: checked })}
              aria-label={gt`Call overlay`}
            />
          }
        />
      ) : null}
    </SettingsSection>
  );
}
