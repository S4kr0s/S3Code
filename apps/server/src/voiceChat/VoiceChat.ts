import {
  CloudSpeechApiKey,
  VoiceChatError,
  VoiceChatSessionResult,
  isSecretReference,
  type VoiceChatSessionRequest,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Keychain from "./keychain.ts";
import { LIVE_SESSIONS_URL, liveSessionBody } from "./liveSession.ts";

const isApiKey = Schema.is(CloudSpeechApiKey);

const LiveSessionResponse = Schema.Struct({
  session: Schema.Struct({ id: Schema.String }),
  transport: Schema.Struct({ sdp: Schema.String }),
});

/** This machine's secure store for the voice chat key (the macOS Keychain). */
export class VoiceChatKeychain extends Context.Service<
  VoiceChatKeychain,
  { readonly lookup: (choice: string | undefined) => Effect.Effect<Keychain.KeychainLookup> }
>()("t3/voiceChat/VoiceChat/VoiceChatKeychain") {}

const runSecurity = Effect.fn("VoiceChatKeychain.runSecurity")(
  function* (args: ReadonlyArray<string>) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make("/usr/bin/security", [...args], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        forceKillAfter: "1 second",
      }),
    );
    const [stdout, exitCode] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode],
      { concurrency: 2 },
    );
    return { stdout, exitCode: Number(exitCode) };
  },
  Effect.scoped,
  // The first read may wait on the user's "Allow" in a Keychain prompt.
  Effect.timeoutOption("60 seconds"),
  Effect.map(Option.getOrElse(() => ({ stdout: "", exitCode: 1 }))),
  Effect.orElseSucceed(() => ({ stdout: "", exitCode: 1 })),
);

export const keychainLayer = Layer.effect(
  VoiceChatKeychain,
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const run: Keychain.SecurityRunner = (args) =>
      runSecurity(args).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
    return VoiceChatKeychain.of({
      lookup: Effect.fn("VoiceChatKeychain.lookup")(function* (choice) {
        if (platform !== "darwin") return { _tag: "none" } as const;
        return yield* Keychain.lookupKeychain(run, choice);
      }),
    });
  }),
);

export class VoiceChat extends Context.Service<
  VoiceChat,
  {
    /** Exchanges the browser's SDP offer for OpenAI's answer; the API key never leaves this server. */
    readonly startSession: (
      request: VoiceChatSessionRequest,
    ) => Effect.Effect<VoiceChatSessionResult, VoiceChatError>;
  }
>()("t3/voiceChat/VoiceChat") {}

export const layer = Layer.effect(
  VoiceChat,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const resolver = yield* SecretResolver.SecretResolver;
    const keychain = yield* VoiceChatKeychain;
    const http = yield* HttpClient.HttpClient;

    const resolveKey = Effect.fn("VoiceChat.resolveKey")(function* (choice: string | undefined) {
      const fromKeychain = yield* keychain.lookup(choice);
      if (fromKeychain._tag === "ambiguous")
        return yield* new VoiceChatError({
          reason: "ambiguous-key",
          candidates: fromKeychain.candidates,
        });
      if (fromKeychain._tag === "found") {
        if (!isApiKey(Redacted.value(fromKeychain.key)))
          return yield* new VoiceChatError({ reason: "unreadable-key" });
        return fromKeychain.key;
      }
      const source = (yield* settings.getSettings.pipe(
        Effect.mapError((cause) => new VoiceChatError({ reason: "unreadable-key", cause })),
      )).cloudSpeechCredentials.openai;
      if (!source) return yield* new VoiceChatError({ reason: "missing-key" });
      if (isSecretReference(source)) yield* resolver.invalidate([source]);
      const key = yield* requireSettingsSecret(resolver, source).pipe(
        Effect.mapError((cause) => new VoiceChatError({ reason: "unreadable-key", cause })),
      );
      if (!isApiKey(key)) return yield* new VoiceChatError({ reason: "unreadable-key" });
      return Redacted.make(key);
    });

    const startSession = Effect.fn("VoiceChat.startSession")(
      function* (request: VoiceChatSessionRequest) {
        const key = yield* resolveKey(request.keychainChoice);
        const unavailable = (cause: unknown) =>
          new VoiceChatError({ reason: "unavailable", cause });
        const response = yield* http
          .execute(
            HttpClientRequest.post(LIVE_SESSIONS_URL).pipe(
              HttpClientRequest.bearerToken(Redacted.value(key)),
              HttpClientRequest.bodyJsonUnsafe(liveSessionBody(request)),
            ),
          )
          .pipe(
            Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
            Effect.provideService(HttpClient.TracerPropagationEnabled, false),
            Effect.mapError(unavailable),
          );
        if (response.status < 200 || response.status >= 300) {
          // Status only: OpenAI's error body is not needed to tell the user what to do.
          yield* Effect.logWarning(`OpenAI voice chat session failed with HTTP ${response.status}`);
          return yield* new VoiceChatError({
            reason:
              response.status === 429
                ? "rate-limit"
                : [401, 402, 403].includes(response.status)
                  ? "rejected-key"
                  : response.status === 400
                    ? "invalid-offer"
                    : "unavailable",
          });
        }
        const body = yield* HttpClientResponse.schemaBodyJson(LiveSessionResponse)(response).pipe(
          Effect.mapError(unavailable),
        );
        return { sdp: body.transport.sdp, sessionId: body.session.id };
      },
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () => Effect.fail(new VoiceChatError({ reason: "unavailable" })),
      }),
    );

    return VoiceChat.of({ startSession });
  }),
);
