import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";

import * as VoiceChat from "./VoiceChat.ts";

/** Voice chat for tests that never start one: no Keychain lookup and no request may leave the process. */
export const layerUnused = VoiceChat.layer.pipe(
  Layer.provide(
    Layer.succeed(
      VoiceChat.VoiceChatKeychain,
      VoiceChat.VoiceChatKeychain.of({
        lookup: Effect.fn("VoiceChatTestkit.lookup")(function* (choice) {
          return yield* Effect.die(`unexpected Keychain lookup (${choice ?? "default"})`);
        }),
      }),
    ),
  ),
  Layer.provide(SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) })),
  Layer.provide(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => Effect.die(`unexpected request to ${request.url}`)),
    ),
  ),
);
