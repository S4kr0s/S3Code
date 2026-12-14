import { BrowserWindow, ipcMain, screen, type WebContents } from "electron";

import {
  isVoiceCallOverlayAction,
  parseVoiceCallOverlayState,
  VOICE_CALL_OVERLAY_ACTION_CHANNEL,
  VOICE_CALL_OVERLAY_COMMAND_CHANNEL,
  VOICE_CALL_OVERLAY_STATE_CHANNEL,
  VOICE_CALL_OVERLAY_UPDATE_CHANNEL,
  type VoiceCallOverlayState,
} from "./voiceCallOverlayChannels.ts";

const WIDTH = 360;
const HEIGHT = 56;

type Session = {
  readonly owner: WebContents;
  readonly window: BrowserWindow;
  state: VoiceCallOverlayState;
  readonly detach: () => void;
};

let session: Session | null = null;

function close() {
  const current = session;
  if (!current) return;
  session = null;
  current.detach();
  if (!current.window.isDestroyed()) current.window.destroy();
}

function ownerFocused(owner: WebContents) {
  const window = BrowserWindow.fromWebContents(owner);
  return window !== null && !window.isDestroyed() && window.isFocused();
}

// Shown only while S3 Code is in the background, like a phone call's status pill.
function syncVisibility(current: Session) {
  if (current.window.isDestroyed()) return;
  if (ownerFocused(current.owner)) {
    current.window.hide();
    return;
  }
  const ownerWindow = BrowserWindow.fromWebContents(current.owner);
  const display = ownerWindow
    ? screen.getDisplayMatching(ownerWindow.getBounds())
    : screen.getPrimaryDisplay();
  const area = display.workArea;
  current.window.setBounds({
    x: Math.round(area.x + (area.width - WIDTH) / 2),
    y: area.y + 6,
    width: WIDTH,
    height: HEIGHT,
  });
  if (!current.window.isVisible()) current.window.showInactive();
}

function open(owner: WebContents, state: VoiceCallOverlayState, preloadPath: string): Session {
  const window = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    // oxlint-disable-next-line t3code/no-global-process-runtime -- a plain Electron module outside the Effect runtime
    ...(process.platform === "darwin" ? { type: "panel" as const } : {}),
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.setAlwaysOnTop(true, "floating");
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  const ownerWindow = BrowserWindow.fromWebContents(owner);
  const onOwnerFocusChange = () => {
    if (session) syncVisibility(session);
  };
  const onOwnerNavigation = (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
    if (details.isMainFrame && !details.isSameDocument) close();
  };
  ownerWindow?.on("focus", onOwnerFocusChange);
  ownerWindow?.on("blur", onOwnerFocusChange);
  owner.on("did-start-navigation", onOwnerNavigation);
  owner.once("destroyed", close);
  owner.once("render-process-gone", close);
  window.once("closed", () => {
    if (session?.window === window) close();
  });
  const detach = () => {
    if (ownerWindow && !ownerWindow.isDestroyed()) {
      ownerWindow.off("focus", onOwnerFocusChange);
      ownerWindow.off("blur", onOwnerFocusChange);
    }
    if (!owner.isDestroyed()) {
      owner.off("did-start-navigation", onOwnerNavigation);
      owner.off("destroyed", close);
      owner.off("render-process-gone", close);
    }
  };
  window.webContents.once("did-finish-load", () => {
    if (session?.window === window) {
      window.webContents.send(VOICE_CALL_OVERLAY_STATE_CHANNEL, session.state);
      syncVisibility(session);
    }
  });
  void window.loadURL(overlayDataUrl());
  return { owner, window, state, detach };
}

/** Registers the overlay's IPC. The window exists only while a call reports its state. */
export function installVoiceCallOverlay(dirname: string) {
  const preloadPath = `${dirname}/voice-call-overlay-preload.cjs`;
  ipcMain.on(VOICE_CALL_OVERLAY_UPDATE_CHANNEL, (event, raw: unknown) => {
    const state = raw === null ? null : parseVoiceCallOverlayState(raw);
    if (!state) {
      if (session?.owner === event.sender) close();
      return;
    }
    if (session && session.owner !== event.sender) close();
    if (!session) {
      session = open(event.sender, state, preloadPath);
      return;
    }
    session.state = state;
    if (!session.window.webContents.isLoading()) {
      session.window.webContents.send(VOICE_CALL_OVERLAY_STATE_CHANNEL, state);
    }
  });
  ipcMain.on(VOICE_CALL_OVERLAY_ACTION_CHANNEL, (event, action: unknown) => {
    const current = session;
    if (!current || event.sender !== current.window.webContents) return;
    if (!isVoiceCallOverlayAction(action) || current.owner.isDestroyed()) return;
    current.owner.send(VOICE_CALL_OVERLAY_COMMAND_CHANNEL, action);
  });
}

function overlayDataUrl() {
  const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
    <meta name="color-scheme" content="dark">
    <style>
      html, body { margin: 0; height: 100%; background: transparent; overflow: hidden;
        font: 13px/1.25 system-ui, sans-serif; color: #f5f5f5; user-select: none; }
      .pill { box-sizing: border-box; height: 100%; display: flex; align-items: center; gap: 10px;
        padding: 0 8px 0 16px; border-radius: 999px; background: rgba(12,12,12,0.94);
        -webkit-app-region: drag; }
      .dot { width: 9px; height: 9px; border-radius: 50%; flex: none; background: #8a8a8a; }
      .dot[data-tone="listening"] { background: #34c759; }
      .dot[data-tone="speaking"] { background: #0a84ff; box-shadow: 0 0 0 3px rgba(10,132,255,0.3); }
      .dot[data-tone="working"] { background: #ff9f0a; }
      .text { min-width: 0; flex: 1; display: flex; flex-direction: column; }
      .status { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .caption { color: #a3a3a3; font-size: 12px; white-space: nowrap; overflow: hidden;
        text-overflow: ellipsis; }
      button { -webkit-app-region: no-drag; flex: none; width: 36px; height: 36px; border: 0;
        border-radius: 50%; display: grid; place-items: center; cursor: default; color: #fff;
        background: rgba(255,255,255,0.12); }
      button:hover { background: rgba(255,255,255,0.2); }
      button.end { background: #ff3b30; }
      button.end:hover { background: #ff5147; }
      svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 2;
        stroke-linecap: round; stroke-linejoin: round; }
      .off { display: none; }
      [data-muted="true"] .on { display: none; }
      [data-muted="true"] .off { display: block; }
    </style>
  </head>
  <body>
    <div class="pill" id="pill">
      <span class="dot" id="dot"></span>
      <span class="text"><span class="status" id="status"></span><span class="caption" id="caption"></span></span>
      <button id="mute" type="button">
        <svg class="on" viewBox="0 0 24 24"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M19 10v1a7 7 0 0 1-14 0v-1M12 18v4"/></svg>
        <svg class="off" viewBox="0 0 24 24"><path d="M2 2l20 20M9 9v2a3 3 0 0 0 5.1 2.1M15 9.3V5a3 3 0 0 0-5.9-.7M19 10v1a7 7 0 0 1-.8 3.2M5 10v1a7 7 0 0 0 11.8 5.1M12 18v4"/></svg>
      </button>
      <button id="end" class="end" type="button">
        <svg viewBox="0 0 24 24"><path d="M10.7 13.3a16 16 0 0 0 3.4 2.6l1.3-1.3a2 2 0 0 1 2.1-.4c.8.3 1.7.5 2.6.6a2 2 0 0 1 1.7 2v3a2 2 0 0 1-2.2 2A19.8 19.8 0 0 1 3.1 4.2 2 2 0 0 1 5.1 2h3a2 2 0 0 1 2 1.7c.1.9.3 1.8.6 2.6a2 2 0 0 1-.4 2.1L9 9.7M22 2 2 22"/></svg>
      </button>
    </div>
    <script>
      const pill = document.getElementById("pill");
      const dot = document.getElementById("dot");
      const status = document.getElementById("status");
      const caption = document.getElementById("caption");
      const mute = document.getElementById("mute");
      const end = document.getElementById("end");
      let muted = false;
      window.s3VoiceCallOverlay.onState((state) => {
        muted = state.muted;
        pill.dataset.muted = String(state.muted);
        dot.dataset.tone = state.muted ? "muted" : state.working ? "working" : state.phase;
        status.textContent = state.labels.status;
        caption.textContent = state.caption;
        mute.title = state.muted ? state.labels.unmute : state.labels.mute;
        mute.setAttribute("aria-label", mute.title);
        mute.hidden = state.pushToTalk;
        end.title = state.labels.hangUp;
        end.setAttribute("aria-label", end.title);
      });
      mute.addEventListener("click", () => window.s3VoiceCallOverlay.act(muted ? "unmute" : "mute"));
      end.addEventListener("click", () => window.s3VoiceCallOverlay.act("hang-up"));
    </script>
  </body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
