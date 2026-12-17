import {
  WS_METHODS,
  type GroupChatAskAnywayInput,
  type GroupChatCreateInput,
  type GroupChatDeleteInput,
  type GroupChatGetInput,
  type GroupChatListInput,
  type GroupChatSendInput,
  type GroupChatStopInput,
  type GroupChatUpdateInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as GroupChatService from "../groupChat/GroupChatService.ts";
import * as S3Update from "../s3update/S3Update.ts";

/** S3 Code's WebSocket handlers, spread into ws.ts so the fork touches it in one line. */
export const make = Effect.gen(function* () {
  const s3Update = yield* S3Update.S3Update;
  const groupChat = yield* GroupChatService.GroupChatService;
  return {
    [WS_METHODS.s3UpdateSubscribeStatus]: () => s3Update.status,
    [WS_METHODS.s3UpdateCheck]: () => s3Update.check,
    [WS_METHODS.s3UpdateRun]: () => s3Update.run,
    [WS_METHODS.groupChatList]: (input: GroupChatListInput) => groupChat.list(input),
    [WS_METHODS.groupChatSubscribeList]: () => groupChat.subscribeList,
    [WS_METHODS.groupChatGet]: (input: GroupChatGetInput) => groupChat.get(input),
    [WS_METHODS.groupChatSubscribeRoom]: (input: GroupChatGetInput) =>
      groupChat.subscribeRoom(input),
    [WS_METHODS.groupChatCreate]: (input: GroupChatCreateInput) => groupChat.create(input),
    [WS_METHODS.groupChatUpdate]: (input: GroupChatUpdateInput) => groupChat.update(input),
    [WS_METHODS.groupChatDelete]: (input: GroupChatDeleteInput) => groupChat.delete(input),
    [WS_METHODS.groupChatSend]: (input: GroupChatSendInput) => groupChat.send(input),
    [WS_METHODS.groupChatAskAnyway]: (input: GroupChatAskAnywayInput) => groupChat.askAnyway(input),
    [WS_METHODS.groupChatStop]: (input: GroupChatStopInput) => groupChat.stop(input),
  };
});
