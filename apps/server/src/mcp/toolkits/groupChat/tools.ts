import { GroupChatRoomDetail, GroupChatRoomId, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as GroupChatService from "../../../groupChat/GroupChatService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const GroupChatReadTool = Tool.make("t3_group_chat_read", {
  description:
    "Read a group chat room by its ID (`room:…`): title, participants with their backing thread IDs, and every message. Read a participant's backing thread with `t3_thread_read` for its tool calls.",
  parameters: Schema.Struct({ roomId: GroupChatRoomId }),
  success: Schema.Struct({ room: GroupChatRoomDetail }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    GroupChatService.GroupChatService,
  ],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const GroupChatToolkit = Toolkit.make(GroupChatReadTool);
