import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { PrimaryConnectionTarget, type PreparedConnection } from "../connection/model.ts";
import * as RpcHttp from "../rpc/http.ts";
import { startVoiceChatSession } from "./voiceChat.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: "environment-voice-chat" as never,
  label: "Voice chat",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: TARGET,
};

describe("startVoiceChatSession", () => {
  it.effect("fails with the environment's voice chat error, Keychain candidates included", () =>
    Effect.gen(function* () {
      const candidates = [
        { id: "aaaaaaaaaaaa", hint: "T3 Voice · login · …1111" },
        { id: "bbbbbbbbbbbb", hint: "T3 Voice · login · …2222" },
      ];
      const error = yield* Effect.flip(
        startVoiceChatSession(PREPARED, {
          sdp: "v=0 offer",
          thread: { title: "Fix login", context: "Agent status: idle" },
        }).pipe(
          Effect.provide(
            RpcHttp.layerRemoteHttpClient(() =>
              Promise.resolve(
                Response.json(
                  { _tag: "VoiceChatError", reason: "ambiguous-key", candidates },
                  { status: 422 },
                ),
              ),
            ),
          ),
        ),
      );
      expect(error._tag).toBe("VoiceChatError");
      expect(error._tag === "VoiceChatError" && error.reason).toBe("ambiguous-key");
      expect(error._tag === "VoiceChatError" && error.candidates).toEqual(candidates);
    }),
  );
});
