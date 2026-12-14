import { type VoiceChatSessionResult, VoiceChatToolName } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export type LiveCallPhase =
  | "connecting"
  | "listening"
  | "speaking"
  | "working"
  | "ending"
  | "ended"
  | "error";

export type LiveCallErrorCode =
  | "microphone-denied"
  | "microphone-unavailable"
  | "session-refused"
  | "connection-failed"
  | "connection-lost";

export type TranscriptSpeaker = "user" | "assistant";

export interface LiveCallState {
  readonly phase: LiveCallPhase;
  readonly muted: boolean;
  /** A backend tool call or delegation is running. */
  readonly working: boolean;
  /** `cause` is what `exchangeOffer` threw, for `session-refused`. */
  readonly error: { readonly code: LiveCallErrorCode; readonly cause?: unknown } | null;
  readonly userCaption: string;
  readonly assistantCaption: string;
}

interface DataChannelLike {
  readyState: string;
  send(data: string): void;
  close(): void;
  addEventListener(
    type: "open" | "close" | "message",
    listener: (event: { data?: unknown }) => void,
  ): void;
}

interface PeerConnectionLike {
  connectionState: string;
  iceGatheringState: string;
  localDescription: { sdp: string } | null;
  addTrack(track: MediaStreamTrack, stream: MediaStream): unknown;
  createDataChannel(label: string): DataChannelLike;
  createOffer(): Promise<RTCSessionDescriptionInit>;
  setLocalDescription(description: RTCSessionDescriptionInit): Promise<void>;
  setRemoteDescription(description: { type: "answer"; sdp: string }): Promise<void>;
  addEventListener(
    type: string,
    listener: (event: { streams?: ReadonlyArray<MediaStream> }) => void,
  ): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
  close(): void;
}

interface AudioSinkLike {
  autoplay: boolean;
  srcObject: MediaProvider | null;
  pause(): void;
  play?(): Promise<void>;
}

export interface LiveCallDeps {
  readonly getMicrophone: () => Promise<MediaStream>;
  readonly createPeerConnection: () => PeerConnectionLike;
  readonly createAudioSink: () => AudioSinkLike;
  /** Sends the offer to this T3 environment, which talks to OpenAI with the key it holds. */
  readonly exchangeOffer: (sdp: string, signal: AbortSignal) => Promise<VoiceChatSessionResult>;
  /** Runs a backend function call against the bound thread; resolves to the text the model reads. */
  readonly runTool: (name: VoiceChatToolName, args: unknown) => Promise<string>;
  readonly onState: (state: LiveCallState) => void;
  /** Every transcript delta, for a transcript that outlives the call. */
  readonly onTranscript?: (speaker: TranscriptSpeaker, delta: string) => void;
  /** Push-to-talk: the microphone stays closed until the user holds the key. */
  readonly startMuted?: boolean;
  readonly iceGatheringTimeoutMs?: number;
  readonly closeTimeoutMs?: number;
  readonly speakingIdleMs?: number;
}

const isToolName = Schema.is(VoiceChatToolName);
// GPT-Live caps each context append at 500 tokens; stay well under it.
const MAX_APPEND_CHARS = 1_600;
const MAX_CAPTION_CHARS = 280;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const tail = (text: string) =>
  text.length <= MAX_CAPTION_CHARS ? text : `…${text.slice(-MAX_CAPTION_CHARS)}`;

export class LiveCall {
  private state: LiveCallState = {
    phase: "connecting",
    muted: false,
    working: false,
    error: null,
    userCaption: "",
    assistantCaption: "",
  };
  private microphone: MediaStream | null = null;
  private peer: PeerConnectionLike | null = null;
  private channel: DataChannelLike | null = null;
  private audio: AudioSinkLike | null = null;
  private readonly abort = new AbortController();
  private disposed = false;
  private eventCounter = 0;
  private speakingTimer: ReturnType<typeof setTimeout> | null = null;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pendingCalls = new Set<string>();
  private readonly activeDelegations = new Set<string>();
  private readonly queuedAppends: Array<Record<string, unknown>> = [];

  constructor(private readonly deps: LiveCallDeps) {}

  get current(): LiveCallState {
    return this.state;
  }

  get isOver(): boolean {
    return this.disposed;
  }

  async start(): Promise<void> {
    this.emit({});
    try {
      this.microphone = await this.deps.getMicrophone();
    } catch (cause) {
      const name = isRecord(cause) && typeof cause.name === "string" ? cause.name : "";
      this.fail(
        name === "NotAllowedError" || name === "SecurityError"
          ? "microphone-denied"
          : "microphone-unavailable",
      );
      return;
    }
    if (this.disposed) return this.dispose();
    if (this.deps.startMuted) {
      for (const track of this.microphone.getAudioTracks()) track.enabled = false;
      this.emit({ muted: true });
    }
    try {
      const peer = this.deps.createPeerConnection();
      this.peer = peer;
      const audio = this.deps.createAudioSink();
      audio.autoplay = true;
      this.audio = audio;
      peer.addEventListener("track", (event) => {
        const [stream] = event.streams ?? [];
        if (stream && this.audio) {
          this.audio.srcObject = stream;
          void this.audio.play?.().catch(() => undefined);
        }
      });
      peer.addEventListener("connectionstatechange", () => {
        if (peer.connectionState === "failed") this.fail("connection-lost");
      });
      for (const track of this.microphone.getAudioTracks()) peer.addTrack(track, this.microphone);
      // The channel must exist before the offer so the SDP negotiates it.
      const channel = peer.createDataChannel("oai-events");
      this.channel = channel;
      channel.addEventListener("open", () => this.onChannelOpen());
      channel.addEventListener("close", () => {
        if (!this.disposed && this.state.phase !== "ending") this.fail("connection-lost");
        else this.dispose();
      });
      channel.addEventListener("message", (event) => this.onMessage(event.data));
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      await this.waitForIceGathering(peer);
      const sdp = peer.localDescription?.sdp;
      if (!sdp) throw new Error("missing local SDP");
      if (this.disposed) return;
      let answer: VoiceChatSessionResult;
      try {
        answer = await this.deps.exchangeOffer(sdp, this.abort.signal);
      } catch (cause) {
        if (this.disposed) return;
        this.fail("session-refused", cause);
        return;
      }
      if (this.disposed) return;
      await peer.setRemoteDescription({ type: "answer", sdp: answer.sdp });
    } catch {
      if (!this.disposed) this.fail("connection-failed");
    }
  }

  setMuted(muted: boolean): void {
    if (this.disposed || this.state.muted === muted) return;
    for (const track of this.microphone?.getAudioTracks() ?? []) track.enabled = !muted;
    this.send({ type: muted ? "session.input_audio.mute" : "session.input_audio.unmute" });
    this.emit({ muted });
  }

  /** Something the user should hear, such as a finished run; the model says it in its own words. */
  announce(text: string): void {
    this.append("session.commentary.append", text);
  }

  /** Context the model may use later without saying it now. */
  note(text: string): void {
    this.append("session.thinking.append", text);
  }

  /** Asks OpenAI to end the session, then tears down; never waits longer than the close timeout. */
  hangUp(): void {
    if (this.disposed) return;
    if (this.channel?.readyState !== "open") return this.dispose();
    this.emit({ phase: "ending" });
    this.send({ type: "session.close" });
    this.closeTimer = setTimeout(() => this.dispose(), this.deps.closeTimeoutMs ?? 2_000);
  }

  /** Releases the microphone, the connection and the audio output. Safe to call any number of times. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abort.abort();
    if (this.speakingTimer) clearTimeout(this.speakingTimer);
    if (this.closeTimer) clearTimeout(this.closeTimer);
    for (const track of this.microphone?.getTracks() ?? []) track.stop();
    this.microphone = null;
    try {
      this.channel?.close();
    } catch {}
    this.channel = null;
    try {
      this.peer?.close();
    } catch {}
    this.peer = null;
    if (this.audio) {
      this.audio.pause();
      this.audio.srcObject = null;
      this.audio = null;
    }
    this.pendingCalls.clear();
    this.activeDelegations.clear();
    this.queuedAppends.length = 0;
    this.emit({ phase: this.state.phase === "error" ? "error" : "ended", working: false });
  }

  private fail(code: LiveCallErrorCode, cause?: unknown): void {
    if (this.disposed) return;
    this.emit({ phase: "error", error: cause === undefined ? { code } : { code, cause } });
    this.dispose();
  }

  private emit(patch: Partial<LiveCallState>): void {
    this.state = { ...this.state, ...patch };
    this.deps.onState(this.state);
  }

  private nextEventId(prefix: string): string {
    this.eventCounter += 1;
    return `t3_${prefix}_${this.eventCounter}`;
  }

  private send(event: Record<string, unknown>): void {
    if (this.channel?.readyState !== "open") return;
    this.channel.send(JSON.stringify({ event_id: this.nextEventId("evt"), ...event }));
  }

  private append(type: "session.commentary.append" | "session.thinking.append", text: string) {
    if (this.disposed) return;
    const content = text.length <= MAX_APPEND_CHARS ? text : `${text.slice(0, MAX_APPEND_CHARS)}…`;
    const event = { type, delegation_id: null, content };
    if (this.channel?.readyState === "open") this.send(event);
    else this.queuedAppends.push(event);
  }

  private waitForIceGathering(peer: PeerConnectionLike): Promise<void> {
    if (peer.iceGatheringState === "complete") return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        peer.removeEventListener("icegatheringstatechange", onChange);
        resolve();
      };
      const onChange = () => {
        if (peer.iceGatheringState === "complete") done();
      };
      // Sending what was gathered so far still connects on most networks.
      const timer = setTimeout(done, this.deps.iceGatheringTimeoutMs ?? 5_000);
      peer.addEventListener("icegatheringstatechange", onChange);
    });
  }

  private onChannelOpen(): void {
    if (this.disposed) return;
    this.emit({ phase: "listening" });
    // A mute set before the channel opened could not be sent yet.
    if (this.state.muted) this.send({ type: "session.input_audio.mute" });
    for (const event of this.queuedAppends.splice(0)) this.send(event);
  }

  private setWorking(): void {
    this.emit({ working: this.pendingCalls.size > 0 || this.activeDelegations.size > 0 });
  }

  private onMessage(data: unknown): void {
    if (this.disposed || typeof data !== "string") return;
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    if (!isRecord(event) || typeof event.type !== "string") return;
    switch (event.type) {
      case "session.input_transcript.delta": {
        const delta = typeof event.delta === "string" ? event.delta : "";
        this.deps.onTranscript?.("user", delta);
        // The user talking over the model is a barge-in: GPT-Live stops its own speech.
        this.emit({
          phase: this.state.phase === "ending" ? "ending" : "listening",
          userCaption: tail(
            this.state.phase === "speaking" ? delta : this.state.userCaption + delta,
          ),
        });
        return;
      }
      case "session.output_transcript.delta": {
        const delta = typeof event.delta === "string" ? event.delta : "";
        if (this.state.phase !== "ending") this.deps.onTranscript?.("assistant", delta);
        const fresh = this.state.phase !== "speaking";
        if (this.state.phase !== "ending")
          this.emit({
            phase: "speaking",
            assistantCaption: tail(fresh ? delta : this.state.assistantCaption + delta),
          });
        if (this.speakingTimer) clearTimeout(this.speakingTimer);
        this.speakingTimer = setTimeout(() => {
          if (this.state.phase === "speaking") this.emit({ phase: "listening" });
        }, this.deps.speakingIdleMs ?? 1_200);
        return;
      }
      case "session.delegation.created": {
        const id = isRecord(event.delegation) ? event.delegation.id : undefined;
        if (typeof id === "string") this.activeDelegations.add(id);
        this.setWorking();
        return;
      }
      case "response.event":
        this.onBackendEvent(event);
        return;
      case "session.closed":
        this.dispose();
        return;
      case "error":
        // Most Live errors are non-fatal (e.g. a rejected append); the connection reports fatal ones.
        return;
    }
  }

  private onBackendEvent(envelope: Record<string, unknown>): void {
    const inner = envelope.event;
    if (!isRecord(inner) || typeof inner.type !== "string") return;
    const delegationId =
      typeof envelope.delegation_id === "string" ? envelope.delegation_id : undefined;
    if (
      inner.type === "response.completed" ||
      inner.type === "response.failed" ||
      inner.type === "response.cancelled" ||
      inner.type === "response.incomplete"
    ) {
      if (delegationId && this.pendingCalls.size === 0) this.activeDelegations.delete(delegationId);
      this.setWorking();
      return;
    }
    if (inner.type !== "response.output_item.done" || !isRecord(inner.item)) return;
    const item = inner.item;
    if (item.type !== "function_call") return;
    const callId = typeof item.call_id === "string" ? item.call_id : null;
    const name = typeof item.name === "string" ? item.name : "";
    if (!callId || this.pendingCalls.has(callId)) return;
    this.pendingCalls.add(callId);
    this.setWorking();
    void this.runCall(callId, name, item.arguments);
  }

  private async runCall(callId: string, name: string, rawArguments: unknown): Promise<void> {
    let output: string;
    try {
      if (!isToolName(name)) throw new Error(`Unknown function ${name}`);
      const args =
        typeof rawArguments === "string" && rawArguments.trim() !== ""
          ? (JSON.parse(rawArguments) as unknown)
          : {};
      output = await this.deps.runTool(name, args);
    } catch (cause) {
      output = JSON.stringify({
        ok: false,
        // oxlint-disable-next-line t3code/no-untranslated-copy -- Read by the voice model, not shown in the UI.
        error: cause instanceof Error ? cause.message : "The action failed.",
      });
    }
    if (this.disposed) return;
    this.pendingCalls.delete(callId);
    this.send({
      type: "response.item.create",
      item: { type: "function_call_output", call_id: callId, output },
    });
    // GPT-Live resumes the backend only once every pending call has a result.
    if (this.pendingCalls.size === 0) this.send({ type: "response.create" });
    this.setWorking();
  }
}
