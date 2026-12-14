import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ChatAttachment } from "./chatAttachment.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

export const GroupChatRoomId = TrimmedNonEmptyString.pipe(Schema.brand("GroupChatRoomId"));
export type GroupChatRoomId = typeof GroupChatRoomId.Type;

export const GroupChatParticipantId = TrimmedNonEmptyString.pipe(
  Schema.brand("GroupChatParticipantId"),
);
export type GroupChatParticipantId = typeof GroupChatParticipantId.Type;

export const GroupChatMessageId = TrimmedNonEmptyString.pipe(Schema.brand("GroupChatMessageId"));
export type GroupChatMessageId = typeof GroupChatMessageId.Type;

export const GroupChatRoundId = TrimmedNonEmptyString.pipe(Schema.brand("GroupChatRoundId"));
export type GroupChatRoundId = typeof GroupChatRoundId.Type;

export const GroupChatTurnMode = Schema.Literals(["parallel", "sequential"]);
export type GroupChatTurnMode = typeof GroupChatTurnMode.Type;

export const GroupChatMessageStatus = Schema.Literals([
  "waiting",
  "streaming",
  "completed",
  "passed",
  "failed",
  "interrupted",
]);
export type GroupChatMessageStatus = typeof GroupChatMessageStatus.Type;

export const GroupChatParticipant = Schema.Struct({
  id: GroupChatParticipantId,
  label: TrimmedNonEmptyString,
  handle: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  active: Schema.Boolean,
  backingThreadId: Schema.NullOr(ThreadId),
  lastSeenSeq: NonNegativeInt,
});
export type GroupChatParticipant = typeof GroupChatParticipant.Type;

export const GroupChatParticipantDraft = Schema.Struct({
  id: Schema.optional(GroupChatParticipantId),
  label: Schema.optional(TrimmedNonEmptyString),
  handle: Schema.optional(TrimmedNonEmptyString),
  modelSelection: ModelSelection,
  active: Schema.optional(Schema.Boolean),
});
export type GroupChatParticipantDraft = typeof GroupChatParticipantDraft.Type;

export const GroupChatReplyQuote = Schema.Struct({
  messageId: GroupChatMessageId,
  participantId: Schema.NullOr(GroupChatParticipantId),
  authorLabel: TrimmedNonEmptyString,
  excerpt: TrimmedNonEmptyString,
});
export type GroupChatReplyQuote = typeof GroupChatReplyQuote.Type;

export const GroupChatPendingInteraction = Schema.Literals(["approval", "user-input"]);
export type GroupChatPendingInteraction = typeof GroupChatPendingInteraction.Type;

/** A page a participant showed with `html_render`, rendered above its reply. */
export const GroupChatHtmlRender = Schema.Struct({
  attachmentId: TrimmedNonEmptyString,
  title: Schema.String,
  height: Schema.Number,
  heights: Schema.optionalKey(Schema.Array(Schema.Tuple([Schema.Int, Schema.Number]))),
});
export type GroupChatHtmlRender = typeof GroupChatHtmlRender.Type;

/** A file the user sent with a room message; only its description is kept on the room. */
export const GroupChatAttachmentSummary = Schema.Struct({
  type: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  mimeType: TrimmedNonEmptyString,
  sizeBytes: NonNegativeInt,
});
export type GroupChatAttachmentSummary = typeof GroupChatAttachmentSummary.Type;

export const GroupChatMessage = Schema.Struct({
  id: GroupChatMessageId,
  roomId: GroupChatRoomId,
  seq: PositiveInt,
  deliverySeq: Schema.optional(PositiveInt),
  roundId: GroupChatRoundId,
  role: Schema.Literals(["user", "participant"]),
  participantId: Schema.NullOr(GroupChatParticipantId),
  authorLabel: TrimmedNonEmptyString,
  modelSelection: Schema.NullOr(ModelSelection),
  replyTo: Schema.NullOr(GroupChatReplyQuote),
  turnMode: GroupChatTurnMode,
  direct: Schema.Boolean,
  targetParticipantIds: Schema.Array(GroupChatParticipantId),
  status: GroupChatMessageStatus,
  text: Schema.String,
  passReason: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  pendingInteraction: Schema.optional(Schema.NullOr(GroupChatPendingInteraction)),
  htmlRenders: Schema.optional(Schema.Array(GroupChatHtmlRender)),
  attachments: Schema.optional(Schema.Array(GroupChatAttachmentSummary)),
  backingThreadId: Schema.NullOr(ThreadId),
  backingRunId: Schema.NullOr(RunId),
  createdAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
});
export type GroupChatMessage = typeof GroupChatMessage.Type;

export const GroupChatRoomSummary = Schema.Struct({
  id: GroupChatRoomId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  participants: Schema.Array(GroupChatParticipant),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  turnMode: GroupChatTurnMode,
  activeRoundId: Schema.NullOr(GroupChatRoundId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime),
});
export type GroupChatRoomSummary = typeof GroupChatRoomSummary.Type;

export const GroupChatRoomDetail = Schema.Struct({
  ...GroupChatRoomSummary.fields,
  messages: Schema.Array(GroupChatMessage),
});
export type GroupChatRoomDetail = typeof GroupChatRoomDetail.Type;

export const GroupChatListInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  includeArchived: Schema.optional(Schema.Boolean),
});
export type GroupChatListInput = typeof GroupChatListInput.Type;

export const GroupChatListResult = Schema.Struct({
  rooms: Schema.Array(GroupChatRoomSummary),
});
export type GroupChatListResult = typeof GroupChatListResult.Type;

export const GroupChatGetInput = Schema.Struct({
  roomId: GroupChatRoomId,
});
export type GroupChatGetInput = typeof GroupChatGetInput.Type;

export const GroupChatGetResult = Schema.Struct({
  room: GroupChatRoomDetail,
});
export type GroupChatGetResult = typeof GroupChatGetResult.Type;

export const GroupChatCreateInput = Schema.Struct({
  projectId: ProjectId,
  title: Schema.optional(TrimmedNonEmptyString),
  participants: Schema.Array(GroupChatParticipantDraft),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  turnMode: Schema.optional(GroupChatTurnMode),
});
export type GroupChatCreateInput = typeof GroupChatCreateInput.Type;

export const GroupChatUpdateInput = Schema.Struct({
  roomId: GroupChatRoomId,
  title: Schema.optional(TrimmedNonEmptyString),
  participants: Schema.optional(Schema.Array(GroupChatParticipantDraft)),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  turnMode: Schema.optional(GroupChatTurnMode),
  archived: Schema.optional(Schema.Boolean),
});
export type GroupChatUpdateInput = typeof GroupChatUpdateInput.Type;

export const GroupChatDeleteInput = Schema.Struct({
  roomId: GroupChatRoomId,
});
export type GroupChatDeleteInput = typeof GroupChatDeleteInput.Type;

export const GroupChatSendInput = Schema.Struct({
  roomId: GroupChatRoomId,
  text: TrimmedNonEmptyString,
  turnMode: Schema.optional(GroupChatTurnMode),
  targetParticipantIds: Schema.optional(Schema.Array(GroupChatParticipantId)),
  replyToMessageId: Schema.optional(GroupChatMessageId),
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
});
export type GroupChatSendInput = typeof GroupChatSendInput.Type;

export const GroupChatSendResult = Schema.Struct({
  roundId: GroupChatRoundId,
  userMessage: GroupChatMessage,
});
export type GroupChatSendResult = typeof GroupChatSendResult.Type;

export const GroupChatAskAnywayInput = Schema.Struct({
  roomId: GroupChatRoomId,
  messageId: GroupChatMessageId,
});
export type GroupChatAskAnywayInput = typeof GroupChatAskAnywayInput.Type;

export const GroupChatAskAnywayResult = Schema.Struct({
  message: GroupChatMessage,
});
export type GroupChatAskAnywayResult = typeof GroupChatAskAnywayResult.Type;

export const GroupChatStopInput = Schema.Struct({
  roomId: GroupChatRoomId,
});
export type GroupChatStopInput = typeof GroupChatStopInput.Type;

export const GroupChatStopResult = Schema.Struct({
  stopped: NonNegativeInt,
});
export type GroupChatStopResult = typeof GroupChatStopResult.Type;

export const GroupChatRoomStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    room: GroupChatRoomDetail,
  }),
  Schema.Struct({
    type: Schema.Literal("room.updated"),
    room: GroupChatRoomSummary,
  }),
  Schema.Struct({
    type: Schema.Literal("message.upserted"),
    message: GroupChatMessage,
  }),
  Schema.Struct({
    type: Schema.Literal("message.delta"),
    roomId: GroupChatRoomId,
    messageId: GroupChatMessageId,
    delta: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("room.deleted"),
    roomId: GroupChatRoomId,
  }),
]);
export type GroupChatRoomStreamEvent = typeof GroupChatRoomStreamEvent.Type;

export const GroupChatListStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    rooms: Schema.Array(GroupChatRoomSummary),
  }),
  Schema.Struct({
    type: Schema.Literal("room.upserted"),
    room: GroupChatRoomSummary,
  }),
  Schema.Struct({
    type: Schema.Literal("room.deleted"),
    roomId: GroupChatRoomId,
  }),
]);
export type GroupChatListStreamEvent = typeof GroupChatListStreamEvent.Type;

export class GroupChatError extends Schema.TaggedError<GroupChatError>()("GroupChatError", {
  code: Schema.Literals(["not_found", "invalid_request", "conflict", "internal"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
