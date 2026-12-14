import { EnvironmentId, GroupChatRoomId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { GroupChatView } from "../groupChat/GroupChatView";

function GroupChatRouteComponent() {
  const params = Route.useParams();
  return (
    <GroupChatView
      key={`${params.environmentId}:${params.roomId}`}
      environmentId={EnvironmentId.make(params.environmentId)}
      roomId={GroupChatRoomId.make(params.roomId)}
    />
  );
}

export const Route = createFileRoute("/_chat/rooms/$environmentId/$roomId")({
  component: GroupChatRouteComponent,
});
