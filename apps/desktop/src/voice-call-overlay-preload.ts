import { contextBridge, ipcRenderer } from "electron";

import {
  isVoiceCallOverlayAction,
  parseVoiceCallOverlayState,
  VOICE_CALL_OVERLAY_ACTION_CHANNEL,
  VOICE_CALL_OVERLAY_STATE_CHANNEL,
  type VoiceCallOverlayState,
} from "./s3/voiceCallOverlayChannels.ts";

contextBridge.exposeInMainWorld("s3VoiceCallOverlay", {
  onState: (listener: (state: VoiceCallOverlayState) => void) => {
    ipcRenderer.on(VOICE_CALL_OVERLAY_STATE_CHANNEL, (_event, raw: unknown) => {
      const state = parseVoiceCallOverlayState(raw);
      if (state) listener(state);
    });
  },
  act: (action: unknown) => {
    if (isVoiceCallOverlayAction(action))
      ipcRenderer.send(VOICE_CALL_OVERLAY_ACTION_CHANNEL, action);
  },
});
