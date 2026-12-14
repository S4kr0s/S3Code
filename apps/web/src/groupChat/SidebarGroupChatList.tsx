import type {
  EnvironmentId,
  GroupChatRoomSummary,
  ProjectId,
  ServerProvider,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, Trash2Icon, XIcon } from "lucide-react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useState, type MouseEvent } from "react";

import { Button } from "../components/ui/button";
import { toastManager } from "../components/ui/toast";
import { contextMenuSourceOf } from "../contextMenuSource";
import { readLocalApi } from "../localApi";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../components/ui/sidebar";
import { useProjects } from "../state/entities";
import { useAtomCommand } from "../state/use-atom-command";
import { GroupChatProviderStack } from "./GroupChatProviderStack";
import { groupChatDelete, groupChatList } from "./state";

const INITIAL_VISIBLE_LIMIT = 5;

function EnvironmentGroupChatSection(props: {
  readonly environmentId: EnvironmentId;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectTitleById: ReadonlyMap<string, string>;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly activeRoomKey: string | null;
  readonly onSelectRoom?: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const deleteRoom = useAtomCommand(groupChatDelete);
  const canDelete = useAtomValue(groupChatDelete.permissionAtom(props.environmentId));
  const query = useAtomValue(groupChatList({ environmentId: props.environmentId, input: {} }));
  const allRooms = AsyncResult.getOrElse(query, () => [] as ReadonlyArray<GroupChatRoomSummary>);
  const [collapsed, setCollapsed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const rooms =
    props.scopedProjectKeys === null
      ? allRooms
      : allRooms.filter((room) =>
          props.scopedProjectKeys!.has(`${props.environmentId}:${room.projectId}`),
        );

  if (rooms.length === 0) return null;

  const showRoomContextMenu = async (
    room: GroupChatRoomSummary,
    event: MouseEvent<HTMLElement>,
  ) => {
    event.preventDefault();
    const api = readLocalApi();
    if (!api) return;
    const action = await api.contextMenu.show(
      [
        { id: "copy-id", label: gt`Copy group chat ID`, icon: "copy" },
        ...(canDelete
          ? [
              {
                id: "delete" as const,
                label: gt({ context: "verb, delete the group chat" })`Delete`,
                destructive: true,
                separatorBefore: true,
              },
            ]
          : []),
      ],
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
    if (action === "copy-id") {
      void navigator.clipboard.writeText(room.id);
      toastManager.add({ type: "success", title: gt`Group chat ID copied`, description: room.id });
    } else if (action === "delete") {
      setConfirmDeleteId(room.id);
    }
  };

  const visibleRooms = expanded ? rooms : rooms.slice(0, INITIAL_VISIBLE_LIMIT);
  const hiddenCount = rooms.length - visibleRooms.length;

  return (
    <div className="mb-1.5">
      <button
        type="button"
        onClick={() => setCollapsed((current) => !current)}
        className="flex w-full items-center gap-1 px-2 py-1 text-2xs font-medium text-muted-foreground hover:text-foreground"
      >
        {collapsed ? (
          <ChevronRightIcon className="size-3 shrink-0" />
        ) : (
          <ChevronDownIcon className="size-3 shrink-0" />
        )}
        <span>
          <T>Group chats</T>
        </span>
        <span className="ml-auto tabular-nums text-muted-foreground/70">{rooms.length}</span>
      </button>

      {collapsed ? null : (
        <SidebarMenu>
          {visibleRooms.map((room) => {
            const roomKey = `${props.environmentId}:${room.id}`;
            const isActive = props.activeRoomKey === roomKey;
            const isConfirming = confirmDeleteId === room.id;
            const projectTitle = props.projectTitleById.get(room.projectId) ?? "";

            return (
              <SidebarMenuItem key={roomKey} className="group/room-row relative">
                <SidebarMenuButton
                  isActive={isActive}
                  onContextMenu={(event) => void showRoomContextMenu(room, event)}
                  onClick={() => {
                    setConfirmDeleteId(null);
                    props.onSelectRoom?.();
                    void navigate({
                      to: "/rooms/$environmentId/$roomId",
                      params: { environmentId: props.environmentId, roomId: room.id },
                    });
                  }}
                  className="h-auto"
                >
                  <div className="flex w-full min-w-0 items-center gap-2 py-0.5 pr-6">
                    <GroupChatProviderStack
                      participants={room.participants}
                      providers={props.providers}
                      variant="sidebar"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium leading-snug">{room.title}</div>
                      <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
                        <span className="truncate">{projectTitle}</span>
                        {room.activeRoundId ? (
                          <span className="shrink-0">
                            <T>Working</T>
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </div>
                </SidebarMenuButton>

                {canDelete ? (
                  isConfirming ? (
                    <div className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5 rounded-md bg-sidebar px-1 py-0.5 shadow-xs">
                      <Button
                        type="button"
                        size="icon-micro"
                        variant="destructive"
                        aria-label={gt`Confirm delete ${{ title: room.title }}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          setConfirmDeleteId(null);
                          void deleteRoom({
                            environmentId: props.environmentId,
                            input: { roomId: room.id },
                          });
                          if (isActive) {
                            void navigate({ to: "/" });
                          }
                        }}
                      >
                        <CheckIcon className="size-3" />
                      </Button>
                      <Button
                        type="button"
                        size="icon-micro"
                        variant="ghost-muted"
                        aria-label={gt`Cancel delete`}
                        onClick={(event) => {
                          event.stopPropagation();
                          setConfirmDeleteId(null);
                        }}
                      >
                        <XIcon className="size-3" />
                      </Button>
                    </div>
                  ) : (
                    <div className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 opacity-0 transition-opacity group-hover/room-row:pointer-events-auto group-hover/room-row:opacity-100 group-focus-within/room-row:pointer-events-auto group-focus-within/room-row:opacity-100">
                      <Button
                        type="button"
                        size="icon-micro"
                        variant="ghost-muted"
                        aria-label={gt`Delete ${{ title: room.title }}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          setConfirmDeleteId(room.id);
                        }}
                      >
                        <Trash2Icon className="size-3" />
                      </Button>
                    </div>
                  )
                ) : null}
              </SidebarMenuItem>
            );
          })}

          {hiddenCount > 0 ? (
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="px-2 py-1 text-left text-2xs text-muted-foreground hover:text-foreground"
            >
              <T>
                Show <Var>{hiddenCount}</Var> more
              </T>
            </button>
          ) : expanded && rooms.length > INITIAL_VISIBLE_LIMIT ? (
            <button
              type="button"
              onClick={() => setExpanded(false)}
              className="px-2 py-1 text-left text-2xs text-muted-foreground hover:text-foreground"
            >
              <T>Show fewer</T>
            </button>
          ) : null}
        </SidebarMenu>
      )}
    </div>
  );
}

export function SidebarGroupChatList(props: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly providersByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>;
  readonly scopedProjects?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }>;
  readonly onSelectRoom?: () => void;
}) {
  const gt = useGT();
  const projects = useProjects();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const match = /^\/rooms\/([^/]+)\/([^/]+)/.exec(pathname);
  const activeRoomKey = match
    ? `${decodeURIComponent(match[1]!)}:${decodeURIComponent(match[2]!)}`
    : null;

  const projectTitleById = new Map(
    projects.map((project) => [project.id, project.isScratch ? gt`No project` : project.title]),
  );

  const scopedProjectKeys =
    props.scopedProjects && props.scopedProjects.length > 0
      ? new Set(props.scopedProjects.map((ref) => `${ref.environmentId}:${ref.projectId}`))
      : null;

  if (props.environmentIds.length === 0) return null;

  return (
    <>
      {props.environmentIds.map((environmentId) => (
        <EnvironmentGroupChatSection
          key={environmentId}
          environmentId={environmentId}
          providers={props.providersByEnvironment.get(environmentId) ?? []}
          projectTitleById={projectTitleById}
          scopedProjectKeys={scopedProjectKeys}
          activeRoomKey={activeRoomKey}
          {...(props.onSelectRoom ? { onSelectRoom: props.onSelectRoom } : {})}
        />
      ))}
    </>
  );
}
