import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

// The cause can carry credential details. It stays on the server and is never encoded.
const VoiceChatErrorCause = Schema.optionalKey(Schema.Never).pipe(
  Schema.decodeTo(
    Schema.optionalKey(Schema.Unknown),
    SchemaTransformation.transformOptional<unknown, never>({
      decode: Option.none,
      encode: Option.none,
    }),
  ),
);

/**
 * Functions the voice chat's backend model may call. The client runs them with the user's own
 * session, so a call can do nothing the user's connection could not.
 */
export const VoiceChatToolName = Schema.Literals([
  "list_projects",
  "list_threads",
  "read_thread",
  "create_thread",
  "send_to_agent",
  "interrupt_agent",
  "respond_to_pending",
  "open_thread",
]);
export type VoiceChatToolName = typeof VoiceChatToolName.Type;

/** GPT-Live output voices. The voice is fixed for a session, so a change applies to the next call. */
export const VoiceChatVoice = Schema.Literals([
  "marin",
  "pearl",
  "quartz",
  "ripple",
  "halo",
  "vesper",
  "willow",
  "stone",
  "gleam",
  "meridian",
  "bossa",
  "tempo",
  "beacon",
  "delta",
  "cinder",
  "calandria",
  "compas",
  "hornero",
  "luciernaga",
  "destello",
  "nuri",
  "juni",
  "flitz",
  "brise",
  "sillage",
  "nira",
  "harema",
  "shida",
  "noeul",
]);
export type VoiceChatVoice = typeof VoiceChatVoice.Type;
export const DEFAULT_VOICE_CHAT_VOICE: VoiceChatVoice = "marin";

export const VoiceChatSessionRequest = Schema.Struct({
  /** The browser's WebRTC SDP offer. */
  sdp: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64_000)),
  thread: Schema.Struct({
    /** The id the call's tools use for this thread. */
    id: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
    title: Schema.String.check(Schema.isMaxLength(300)),
    /** A short, plain-text digest of the thread the call is bound to. */
    context: Schema.String.check(Schema.isMaxLength(16_000)),
  }),
  /** Which of several matching Keychain items to use, by the id the server offered. */
  keychainChoice: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  voice: Schema.optionalKey(VoiceChatVoice),
});
export type VoiceChatSessionRequest = typeof VoiceChatSessionRequest.Type;

export const VoiceChatSessionResult = Schema.Struct({
  sdp: Schema.String,
  sessionId: Schema.String,
});
export type VoiceChatSessionResult = typeof VoiceChatSessionResult.Type;

/** A Keychain item offered for selection; never carries the secret or the full account. */
export const VoiceChatKeychainCandidate = Schema.Struct({
  id: Schema.String,
  hint: Schema.String,
});
export type VoiceChatKeychainCandidate = typeof VoiceChatKeychainCandidate.Type;

export class VoiceChatError extends Schema.TaggedError<VoiceChatError>()(
  "VoiceChatError",
  {
    cause: VoiceChatErrorCause,
    candidates: Schema.optionalKey(Schema.Array(VoiceChatKeychainCandidate)),
    reason: Schema.Literals([
      "missing-key",
      "ambiguous-key",
      "unreadable-key",
      "rejected-key",
      "rate-limit",
      "invalid-offer",
      "unavailable",
    ]),
  },
  { httpApiStatus: 422 },
) {
  override get message() {
    switch (this.reason) {
      case "missing-key":
        return "Add an OpenAI API key for voice chat (macOS Keychain item “T3 Voice” or Settings → Voice).";
      case "ambiguous-key":
        return "Several Keychain items match “T3 Voice”. Choose which one voice chat uses.";
      case "unreadable-key":
        return "Couldn’t read the OpenAI API key for voice chat.";
      case "rejected-key":
        return "OpenAI rejected the voice chat key. Check its permissions and billing.";
      case "rate-limit":
        return "OpenAI reached a usage limit. Check the account's quota or try again later.";
      case "invalid-offer":
        return "OpenAI couldn’t accept this call's audio connection. Try again.";
      case "unavailable":
        return "Couldn’t reach OpenAI for voice chat. Try again.";
    }
  }
}
