import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as Layer from "effect/Layer";

import * as GroupChatService from "../groupChat/GroupChatService.ts";
import * as GroupChatStore from "../groupChat/GroupChatStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as S3Update from "../s3update/S3Update.ts";
import * as VoiceChat from "../voiceChat/VoiceChat.ts";

/** S3 Code's runtime services, merged into server.ts in one line. */
export const layerRuntime = Layer.mergeAll(
  S3Update.layer,
  GroupChatService.layer.pipe(
    Layer.provide(Layer.mergeAll(GroupChatStore.layer, RuntimeLayer.layerEventSink)),
  ),
);

/** Voice chat for the speech routes, with the Keychain-backed key lookup. */
export const layerVoiceChat = VoiceChat.layer.pipe(
  Layer.provide(VoiceChat.keychainLayer),
  Layer.provide(SecretResolver.layer),
);
