import { VoiceChatError, type VoiceChatSessionRequest } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "../state/environmentHttpAuth.ts";

const isVoiceChatError = Schema.is(VoiceChatError);

/** Exchanges a WebRTC offer for OpenAI's answer through this environment, which holds the key. */
export const startVoiceChatSession = Effect.fn("clientRuntime.voiceChat.startSession")(function* (
  prepared: PreparedConnection,
  payload: VoiceChatSessionRequest,
) {
  return yield* executeAuthenticatedEnvironmentHttpRequest({
    group: "voice",
    prepared,
    signer: yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner),
    remoteAuthorization: yield* Effect.serviceOption(
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
    ),
    method: "POST",
    url: (urls) => urls.startVoiceChat(),
    timeoutMs: 45_000,
    // Credentials never follow a redirect to another host.
    requestInit: { redirect: "error" },
    request: ({ client, headers }) => client.startVoiceChat({ headers, payload }),
  }).pipe(
    Effect.mapError((error) =>
      error._tag === "RemoteEnvironmentAuthFetchError" && isVoiceChatError(error.cause)
        ? error.cause
        : error,
    ),
  );
});
