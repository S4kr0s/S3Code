import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { useProjects } from "../state/entities";
import { useEnvironmentProviders } from "../state/environments";
import { useAtomCommand } from "../state/use-atom-command";
import { groupChatCreate, loadLastRoomLineup, saveLastRoomLineup } from "./state";

export interface GroupChatTargetProject {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

export function useCreateGroupChat(options: {
  readonly preferredProject: GroupChatTargetProject | null;
  readonly onBeforeCreate?: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const projects = useProjects();
  const providersByEnvironment = useEnvironmentProviders();
  const createRoom = useAtomCommand(groupChatCreate, { reportFailure: false });

  const resolvedProject =
    (options.preferredProject !== null
      ? projects.find(
          (project) =>
            project.environmentId === options.preferredProject!.environmentId &&
            project.id === options.preferredProject!.projectId,
        )
      : undefined) ??
    projects[0] ??
    null;

  const canCreate = useAtomValue(
    groupChatCreate.permissionAtom(resolvedProject?.environmentId ?? null),
  );

  const disabled = resolvedProject === null || !canCreate;

  async function createGroupChat() {
    if (!resolvedProject || !canCreate) return;
    const providers = providersByEnvironment.get(resolvedProject.environmentId) ?? [];
    const participants = loadLastRoomLineup(providers);
    if (participants.length === 0) {
      toastManager.add({
        type: "error",
        title: gt`No available models`,
        description: gt`Enable at least one provider before starting a group chat.`,
      });
      return;
    }

    saveLastRoomLineup(participants);
    options.onBeforeCreate?.();

    const result = await createRoom({
      environmentId: resolvedProject.environmentId,
      input: {
        projectId: resolvedProject.id,
        participants: [...participants],
      },
    });
    if (!AsyncResult.isSuccess(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not create group chat`,
        description: AsyncResult.isFailure(result) ? String(result.cause) : gt`Please try again.`,
      });
      return;
    }

    await navigate({
      to: "/rooms/$environmentId/$roomId",
      params: {
        environmentId: resolvedProject.environmentId,
        roomId: result.value.room.id,
      },
    });
  }

  return {
    canCreate,
    disabled,
    createGroupChat,
  };
}
