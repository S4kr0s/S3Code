import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_RUNTIME_MODE,
  type ScopedThreadRef,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@t3tools/shared/projectSettings";

import { newMessageId, newThreadId } from "~/lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readT3ProjectFile } from "../lib/t3ProjectFileDefaults";
import { readProjects, readThreadShells } from "../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../state/environments";
import { readUnloadedThreadCount } from "../state/olderSettledShelf";
import { readEnvironmentScope } from "../state/session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { vcsEnvironment } from "../state/vcs";
import { waitForAtomValue } from "../state/waitForAtomValue";
import { readWorktreeBaseBranch } from "../worktreeRepositoryChoiceStore";
import { ensureWorktreeLayoutApproved } from "../worktreeLayoutApproval";
import { planVoiceThreadWorktree, resolveVoiceThreadModel } from "./newThread";
import type { ThreadBridgeDeps, ThreadMessage } from "./threadBridge";

// A thread not on screen streams its snapshot only while mounted; this bounds the wait for it.
const LOAD_TIMEOUT_MS = 8_000;
// Matches the bound a new draft waits for t3.json before keeping the settings default.
const PROJECT_FILE_TIMEOUT_MS = 5_000;

/** The window's own orchestration commands; each checks the operate grant before it sends. */
export function useVoiceCommands() {
  const options = { reportFailure: false };
  return {
    startTurn: useOrchestrationCommand(threadEnvironment.startTurn, options),
    interruptTurn: useOrchestrationCommand(threadEnvironment.interruptTurn, options),
    respondToApproval: useOrchestrationCommand(threadEnvironment.respondToApproval, options),
    respondToUserInput: useOrchestrationCommand(threadEnvironment.respondToUserInput, options),
  };
}

export type VoiceCommands = ReturnType<typeof useVoiceCommands>;

export function readMessages(ref: ScopedThreadRef): ReadonlyArray<ThreadMessage> {
  const rows = appAtomRegistry.get(environmentThreadDetails.visibleTurnItemsAtom(ref));
  const messages: ThreadMessage[] = [];
  for (const row of rows) {
    const item = row.item;
    if (item.type === "user_message") messages.push({ role: "user", text: item.text });
    else if (item.type === "assistant_message" && !item.streaming)
      messages.push({ id: item.messageId, role: "assistant", text: item.text });
  }
  return messages;
}

export const readShell = (ref: ScopedThreadRef) =>
  appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));

async function loadThread(ref: ScopedThreadRef) {
  const stateAtom = environmentThreadDetails.stateAtom(ref);
  const release = appAtomRegistry.mount(stateAtom);
  try {
    await waitForAtomValue({
      registry: appAtomRegistry,
      atom: stateAtom,
      predicate: (state) => state.status === "live" || state.status === "deleted",
      timeoutMs: LOAD_TIMEOUT_MS,
    });
    return {
      messages: readMessages(ref),
      pending: appAtomRegistry.get(environmentThreadDetails.pendingRequestsAtom(ref)),
    };
  } finally {
    release();
  }
}

const unwrap = async (pending: Promise<{ readonly _tag: string }>) => {
  const result = await pending;
  if (result._tag === "Failure") throw squashAtomCommandFailure(result as never);
};

/** The workspace a new thread in the project starts in, as the new-thread flow picks it. */
async function resolveVoiceThreadWorkspace(
  project: EnvironmentProject,
  settings: ServerSettings | undefined,
) {
  const { environmentId } = project;
  const serverConfig = readEnvironment(environmentId)?.serverConfig;
  const configured = settings
    ? resolveProjectSettings(settings, project.id, project).settings
    : null;
  const projectFile =
    configured && configured.defaultThreadEnvMode === null
      ? await readT3ProjectFile(
          environmentId,
          project.workspaceRoot,
          AbortSignal.timeout(PROJECT_FILE_TIMEOUT_MS),
        ).catch(() => null)
      : null;
  const envMode = settings
    ? resolveNewThreadEnvMode({
        projectSettings: resolveProjectSettings(settings, project.id, project, projectFile),
        workspaceRoot: project.workspaceRoot,
        newProjectsRoot: serverConfig?.newProjectsRoot,
        projectHasThreads:
          readThreadShells().some(
            (thread) => thread.environmentId === environmentId && thread.projectId === project.id,
          ) || readUnloadedThreadCount([{ environmentId, id: project.id }], []) > 0,
      })
    : "local";
  const isScratch = isScratchProject(project, serverConfig?.scratchWorkspaceRoot);
  if (envMode !== "worktree" || isScratch) return { worktree: null };
  const status = await runAtomCommand(
    appAtomRegistry,
    vcsEnvironment.refreshLocalStatusForPicker,
    { environmentId, input: { cwd: project.workspaceRoot, omitResult: false } },
    { reportFailure: false, reportDefect: false },
  );
  const worktree = planVoiceThreadWorktree({
    envMode,
    isScratchProject: isScratch,
    workspaceRoot: project.workspaceRoot,
    status:
      status._tag === "Success" && !("omitted" in status.value)
        ? { isRepo: status.value.isRepo === true, refName: status.value.refName ?? null }
        : null,
    plainProjectBaseBranch: readWorktreeBaseBranch(project),
    newWorktreesStartFromOrigin: configured?.newWorktreesStartFromOrigin ?? false,
  });
  return { worktree };
}

/** Wires the voice tools to the same commands, state and routes the T3 Code window uses. */
export function createAppBridgeDeps(input: {
  readonly shownThread: () => ScopedThreadRef | null;
  readonly commands: VoiceCommands;
  readonly openThread: (ref: ScopedThreadRef) => Promise<void>;
  readonly watchThread: (ref: ScopedThreadRef) => void;
}): ThreadBridgeDeps {
  const { commands } = input;
  return {
    shownThread: input.shownThread,
    listProjects: readProjects,
    listThreads: () => appAtomRegistry.get(environmentThreadShells.visibleThreadShellsAtom),
    readShell,
    loadThread,
    canOperate: (environmentId) =>
      readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
    startTurn: (ref, shell, text) =>
      unwrap(
        commands.startTurn({
          environmentId: ref.environmentId,
          input: {
            threadId: ref.threadId,
            message: { messageId: newMessageId(), role: "user", text, attachments: [] },
            runtimeMode: shell.runtimeMode,
            interactionMode: shell.interactionMode,
            dispatchMode: "queue",
          },
        }),
      ),
    interruptTurn: (ref, runId) =>
      unwrap(
        commands.interruptTurn({
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId, runId },
        }),
      ),
    createThread: async ({ project, prompt, provider, model }) => {
      const { environmentId } = project;
      const settings = readEnvironment(environmentId)?.serverConfig?.settings;
      const choice = resolveVoiceThreadModel({
        project,
        providers: readEnvironmentProviders(environmentId) ?? [],
        settings,
        provider,
        model,
        now: Date.now(),
      });
      if (!choice.ok) return choice;
      const runtimeMode = settings
        ? resolveProjectSettings(settings, project.id, project).settings.defaultRuntimeMode
        : DEFAULT_RUNTIME_MODE;
      const { worktree } = await resolveVoiceThreadWorkspace(project, settings);
      if (worktree) {
        const approval = await ensureWorktreeLayoutApproved({
          environmentId,
          projectId: project.id,
          projectTitle: project.title,
        });
        if (approval.status === "cancelled")
          return {
            ok: false,
            reason:
              "Refused: the user declined the project's worktree setup commands. Nothing was started.",
          };
        if (approval.status === "blocked")
          return { ok: false, reason: `Refused: ${approval.message} Nothing was started.` };
      }
      const threadId = newThreadId();
      const title = deriveThreadTitleSeed({ text: prompt, attachments: [] });
      const createdAt = new Date().toISOString();
      await unwrap(
        commands.startTurn({
          environmentId,
          input: {
            threadId,
            message: { messageId: newMessageId(), role: "user", text: prompt, attachments: [] },
            modelSelection: choice.selection,
            titleSeed: title,
            runtimeMode,
            interactionMode: "default",
            bootstrap: {
              createThread: {
                projectId: project.id,
                title,
                modelSelection: choice.selection,
                runtimeMode,
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                createdAt,
              },
              ...(worktree ? { prepareWorktree: worktree, runSetupScript: true } : {}),
            },
            createdAt,
          },
        }),
      );
      return {
        ok: true,
        ref: { environmentId, threadId },
        model: choice.selection.model,
        worktree: worktree !== null,
      };
    },
    respondToApproval: (ref, requestId, decision) =>
      unwrap(
        commands.respondToApproval({
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId, requestId, decision },
        }),
      ),
    respondToUserInput: (ref, requestId, answers) =>
      unwrap(
        commands.respondToUserInput({
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId, requestId, answers },
        }),
      ),
    openThread: input.openThread,
    watchThread: input.watchThread,
    now: Date.now,
  };
}
