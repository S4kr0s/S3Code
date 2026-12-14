import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { ModelSelection, ServerProvider, ServerSettings } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";

import {
  getDefaultProviderInstanceModel,
  resolveProjectDefaultProviderModelSelection,
} from "../providerInstances";

export type VoiceModelChoice =
  | { readonly ok: true; readonly selection: ModelSelection }
  | { readonly ok: false; readonly reason: string };

const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

const usable = (provider: ServerProvider) => provider.enabled && provider.installed;

function findProvider(providers: ReadonlyArray<ServerProvider>, spoken: string) {
  const wanted = normalize(spoken);
  if (!wanted) return undefined;
  const names = (provider: ServerProvider) =>
    [provider.instanceId, provider.driver, provider.displayName ?? ""].map(normalize);
  const candidates = providers.filter(usable);
  return (
    candidates.find((provider) => names(provider).includes(wanted)) ??
    candidates.find((provider) => names(provider).some((name) => name.includes(wanted)))
  );
}

function findModel(provider: ServerProvider, spoken: string) {
  const wanted = normalize(spoken);
  return (
    provider.models.find((model) => normalize(model.slug) === wanted) ??
    provider.models.find((model) => normalize(model.name) === wanted)
  )?.slug;
}

/**
 * The model a voice-started thread uses: the one the user named, else what a new thread in the
 * project starts with in the composer (project default, then the first healthy provider, with the
 * usage-limit fallback applied).
 */
export function resolveVoiceThreadModel(input: {
  readonly project: EnvironmentProject;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: ServerSettings | undefined;
  readonly provider: string | null;
  readonly model: string | null;
  readonly now: number;
}): VoiceModelChoice {
  const { providers, settings, project } = input;
  if (input.provider) {
    const provider = findProvider(providers, input.provider);
    if (!provider) {
      const offered = providers
        .filter(usable)
        .map((entry) => entry.displayName ?? entry.instanceId)
        .slice(0, 6);
      return {
        ok: false,
        reason: `Refused: no usable provider matches "${input.provider}". Available: ${offered.join(", ") || "none"}. Nothing was started.`,
      };
    }
    const model = input.model
      ? findModel(provider, input.model)
      : getDefaultProviderInstanceModel(providers, provider.instanceId);
    if (!model) {
      const offered = provider.models.slice(0, 6).map((entry) => entry.slug);
      return {
        ok: false,
        reason: `Refused: ${provider.displayName ?? provider.instanceId} has no model "${input.model ?? ""}". Available: ${offered.join(", ") || "none"}. Nothing was started.`,
      };
    }
    return { ok: true, selection: { instanceId: provider.instanceId, model } };
  }
  const configured = settings
    ? resolveProjectSettings(settings, project.id, project).settings.defaultModelSelection
    : project.defaultModelSelection;
  const defaultSelection =
    configured ??
    (settings
      ? resolveProjectDefaultProviderModelSelection(providers, settings, project.id)
      : null);
  const { selection } = resolveNewThreadModelSelection({
    defaultSelection,
    fallbackSelection: settings?.fallbackModelSelection ?? null,
    providers,
    ...(settings ? { settings } : {}),
    projectId: project.id,
    now: input.now,
  });
  if (!selection)
    return {
      ok: false,
      reason: "Refused: no provider is set up for this project. Nothing was started.",
    };
  if (input.model) {
    const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
    const model = provider ? findModel(provider, input.model) : undefined;
    if (!model)
      return {
        ok: false,
        reason: `Refused: the default provider has no model "${input.model}". Name the provider too. Nothing was started.`,
      };
    return { ok: true, selection: { instanceId: selection.instanceId, model } };
  }
  return { ok: true, selection };
}

export type VoiceThreadWorktree = {
  readonly projectCwd: string;
  readonly baseBranch: string;
  readonly startFromOrigin?: true;
};

/**
 * The worktree a voice-started thread prepares, mirroring a composer send from a new draft: the
 * project's default workspace mode, based on the checkout's current branch. A plain folder (or a
 * read that failed) sends `HEAD`, which the server starts from each repository's own default
 * branch or turns into the project folder when there is nothing to check out.
 */
export function planVoiceThreadWorktree(input: {
  readonly envMode: "local" | "worktree";
  readonly isScratchProject: boolean;
  readonly workspaceRoot: string;
  readonly status: { readonly isRepo: boolean; readonly refName: string | null } | null;
  readonly plainProjectBaseBranch: string;
  readonly newWorktreesStartFromOrigin: boolean;
}): VoiceThreadWorktree | null {
  if (input.envMode !== "worktree" || input.isScratchProject) return null;
  const baseBranch =
    input.status?.isRepo === false
      ? input.plainProjectBaseBranch || "HEAD"
      : (input.status?.refName ?? "HEAD");
  return {
    projectCwd: input.workspaceRoot,
    baseBranch,
    ...(input.newWorktreesStartFromOrigin ? { startFromOrigin: true as const } : {}),
  };
}
