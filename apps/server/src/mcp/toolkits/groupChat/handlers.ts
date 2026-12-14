import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as GroupChatService from "../../../groupChat/GroupChatService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller } from "../../threadAccess.ts";
import { GroupChatToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(GroupChatToolkit, {
  t3_group_chat_read: McpToolAccess.reads(({ roomId }) =>
    Effect.gen(function* () {
      yield* readCaller();
      const groupChats = yield* GroupChatService.GroupChatService;
      return yield* groupChats.get({ roomId }).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: error.code === "not_found" ? "invalid_request" : "orchestration_error",
              message: error.code === "not_found" ? "The group chat was not found." : error.message,
            }),
        ),
      );
    }),
  ),
});
