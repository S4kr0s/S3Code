import { describe, expect, it, vi } from "vite-plus/test";

import { LiveCall, type LiveCallDeps, type LiveCallState } from "./liveCall";

type Listener = (event: { data?: unknown; streams?: ReadonlyArray<MediaStream> }) => void;

class FakeChannel {
  readyState = "connecting";
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  private listeners = new Map<string, Listener[]>();
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
    this.readyState = "closed";
  }
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  fire(type: string, event: { data?: unknown } = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  open() {
    this.readyState = "open";
    this.fire("open");
  }
  receive(event: Record<string, unknown>) {
    this.fire("message", { data: JSON.stringify(event) });
  }
  types() {
    return this.sent.map((event) => event.type);
  }
}

class FakePeer {
  connectionState = "new";
  iceGatheringState = "complete";
  localDescription: { sdp: string } | null = null;
  remoteSdp: string | null = null;
  closed = false;
  tracks: MediaStreamTrack[] = [];
  channel = new FakeChannel();
  private listeners = new Map<string, Listener[]>();
  addTrack(track: MediaStreamTrack) {
    this.tracks.push(track);
  }
  createDataChannel(label: string) {
    expect(label).toBe("oai-events");
    return this.channel;
  }
  async createOffer() {
    return { type: "offer" as const, sdp: "v=0 offer" };
  }
  async setLocalDescription(description: { sdp?: string }) {
    this.localDescription = { sdp: description.sdp ?? "" };
  }
  async setRemoteDescription(description: { sdp: string }) {
    this.remoteSdp = description.sdp;
  }
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  removeEventListener() {}
  fire(type: string, event: { streams?: ReadonlyArray<MediaStream> } = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  close() {
    this.closed = true;
  }
}

function fakeMicrophone() {
  const track = {
    enabled: true,
    stopped: false,
    stop() {
      this.stopped = true;
    },
  };
  const stream = {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;
  return { stream, track };
}

function setup(overrides: Partial<LiveCallDeps> = {}) {
  const peer = new FakePeer();
  const microphone = fakeMicrophone();
  const audio = {
    autoplay: false,
    srcObject: null as MediaProvider | null,
    paused: false,
    pause() {
      this.paused = true;
    },
  };
  const states: LiveCallState[] = [];
  const tools: Array<{ name: string; args: unknown }> = [];
  const exchangeOffer = vi.fn(async (sdp: string) => {
    expect(sdp).toBe("v=0 offer");
    return { sdp: "v=0 answer", sessionId: "sess_1" };
  });
  const call = new LiveCall({
    getMicrophone: async () => microphone.stream,
    createPeerConnection: () => peer,
    createAudioSink: () => audio,
    exchangeOffer,
    runTool: async (name, args) => {
      tools.push({ name, args });
      return `result of ${name}`;
    },
    onState: (state) => states.push(state),
    closeTimeoutMs: 20,
    ...overrides,
  });
  const last = () => states.at(-1)!;
  return { call, peer, microphone, audio, states, tools, exchangeOffer, last };
}

const expectReleased = (context: ReturnType<typeof setup>) => {
  expect(context.microphone.track.stopped).toBe(true);
  expect(context.peer.closed).toBe(true);
  expect(context.peer.channel.closed).toBe(true);
  expect(context.audio.paused).toBe(true);
  expect(context.audio.srcObject).toBeNull();
};

describe("LiveCall", () => {
  it("connects through the T3 server and plays the remote audio", async () => {
    const context = setup();
    await context.call.start();
    expect(context.exchangeOffer).toHaveBeenCalledTimes(1);
    expect(context.peer.remoteSdp).toBe("v=0 answer");
    expect(context.peer.tracks).toEqual([context.microphone.track]);
    const remote = {} as MediaStream;
    context.peer.fire("track", { streams: [remote] });
    expect(context.audio.srcObject).toBe(remote);
    context.peer.channel.open();
    expect(context.last().phase).toBe("listening");
  });

  it("answers a backend function call and resumes the response", async () => {
    const context = setup();
    await context.call.start();
    context.peer.channel.open();
    context.peer.channel.receive({
      type: "response.event",
      delegation_id: "del_1",
      event: {
        type: "response.output_item.done",
        item: {
          type: "function_call",
          call_id: "call_1",
          name: "send_to_agent",
          arguments: JSON.stringify({ text: "Run the tests" }),
        },
      },
    });
    expect(context.last().working).toBe(true);
    await vi.waitFor(() => expect(context.peer.channel.types()).toContain("response.create"));
    expect(context.tools).toEqual([{ name: "send_to_agent", args: { text: "Run the tests" } }]);
    const output = context.peer.channel.sent.find((event) => event.type === "response.item.create");
    expect(output?.item).toEqual({
      type: "function_call_output",
      call_id: "call_1",
      output: "result of send_to_agent",
    });
    expect(context.last().working).toBe(false);
  });

  it("refuses unknown functions without running a tool", async () => {
    const context = setup();
    await context.call.start();
    context.peer.channel.open();
    context.peer.channel.receive({
      type: "response.event",
      event: {
        type: "response.output_item.done",
        item: { type: "function_call", call_id: "call_x", name: "delete_repo", arguments: "{}" },
      },
    });
    await vi.waitFor(() => expect(context.peer.channel.types()).toContain("response.create"));
    expect(context.tools).toEqual([]);
  });

  it("mutes both the track and the session", async () => {
    const context = setup();
    await context.call.start();
    context.peer.channel.open();
    context.call.setMuted(true);
    expect(context.microphone.track.enabled).toBe(false);
    expect(context.peer.channel.types()).toContain("session.input_audio.mute");
    context.call.setMuted(false);
    expect(context.microphone.track.enabled).toBe(true);
    expect(context.peer.channel.types()).toContain("session.input_audio.unmute");
  });

  it("keeps a push-to-talk call muted until the key is held", async () => {
    const context = setup({ startMuted: true });
    await context.call.start();
    expect(context.microphone.track.enabled).toBe(false);
    expect(context.last().muted).toBe(true);
    context.peer.channel.open();
    expect(context.peer.channel.types()).toEqual(["session.input_audio.mute"]);
    context.call.setMuted(false);
    expect(context.microphone.track.enabled).toBe(true);
    expect(context.peer.channel.types()).toContain("session.input_audio.unmute");
  });

  it("reports every transcript delta with its speaker", async () => {
    const transcript: Array<[string, string]> = [];
    const context = setup({ onTranscript: (speaker, delta) => transcript.push([speaker, delta]) });
    await context.call.start();
    context.peer.channel.open();
    context.peer.channel.receive({ type: "session.input_transcript.delta", delta: "Hallo" });
    context.peer.channel.receive({ type: "session.output_transcript.delta", delta: "Hi" });
    expect(transcript).toEqual([
      ["user", "Hallo"],
      ["assistant", "Hi"],
    ]);
  });

  it("queues spoken notices until the channel opens", async () => {
    const context = setup();
    await context.call.start();
    context.call.announce("The coding agent finished.");
    expect(context.peer.channel.sent).toEqual([]);
    context.peer.channel.open();
    expect(context.peer.channel.sent).toMatchObject([
      {
        type: "session.commentary.append",
        delegation_id: null,
        content: "The coding agent finished.",
      },
    ]);
  });

  it("shows captions and returns to listening on barge-in", async () => {
    const context = setup();
    await context.call.start();
    context.peer.channel.open();
    context.peer.channel.receive({ type: "session.output_transcript.delta", delta: "Hallo" });
    expect(context.last()).toMatchObject({ phase: "speaking", assistantCaption: "Hallo" });
    context.peer.channel.receive({ type: "session.input_transcript.delta", delta: "Stopp" });
    expect(context.last()).toMatchObject({ phase: "listening", userCaption: "Stopp" });
    context.call.dispose();
  });

  it("hangs up politely and tears down even when OpenAI never confirms", async () => {
    const context = setup();
    await context.call.start();
    context.peer.channel.open();
    context.call.hangUp();
    expect(context.last().phase).toBe("ending");
    expect(context.peer.channel.types()).toContain("session.close");
    await vi.waitFor(() => expect(context.last().phase).toBe("ended"));
    expectReleased(context);
  });

  it("tears down on session.closed and ignores a second dispose", async () => {
    const context = setup();
    await context.call.start();
    context.peer.channel.open();
    context.peer.channel.receive({ type: "session.closed" });
    expectReleased(context);
    const count = context.states.length;
    context.call.dispose();
    context.call.hangUp();
    expect(context.states.length).toBe(count);
  });

  it("reports a denied microphone and opens nothing", async () => {
    const createPeerConnection = vi.fn();
    const context = setup({
      getMicrophone: async () => {
        throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
      },
      createPeerConnection,
    });
    await context.call.start();
    expect(context.last()).toMatchObject({ phase: "error", error: { code: "microphone-denied" } });
    expect(createPeerConnection).not.toHaveBeenCalled();
  });

  it("keeps the server's refusal and releases the microphone", async () => {
    const refusal = { _tag: "VoiceChatError", reason: "missing-key" };
    const context = setup({ exchangeOffer: async () => Promise.reject(refusal) });
    await context.call.start();
    expect(context.last()).toMatchObject({
      phase: "error",
      error: { code: "session-refused", cause: refusal },
    });
    expectReleased(context);
  });

  it("reports a lost connection and releases everything", async () => {
    const context = setup();
    await context.call.start();
    context.peer.channel.open();
    context.peer.connectionState = "failed";
    context.peer.fire("connectionstatechange");
    expect(context.last()).toMatchObject({ phase: "error", error: { code: "connection-lost" } });
    expectReleased(context);
  });

  it("stops the microphone when hung up while the offer is still pending", async () => {
    let release: (value: { sdp: string; sessionId: string }) => void = () => {};
    const context = setup({
      exchangeOffer: (_sdp, signal) =>
        new Promise((resolve, reject) => {
          release = resolve;
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    const started = context.call.start();
    await vi.waitFor(() => expect(context.peer.localDescription).not.toBeNull());
    context.call.hangUp();
    release({ sdp: "late", sessionId: "s" });
    await started;
    expect(context.peer.remoteSdp).toBeNull();
    expect(context.last().phase).toBe("ended");
    expectReleased(context);
  });
});
