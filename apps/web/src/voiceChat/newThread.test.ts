import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { planVoiceThreadWorktree, resolveVoiceThreadModel } from "./newThread";

const provider = (instanceId: string, driver: string, models: string[], enabled = true) =>
  ({
    instanceId,
    driver,
    displayName: driver === "claudeAgent" ? "Claude" : undefined,
    enabled,
    installed: true,
    models: models.map((slug, index) => ({
      slug,
      name: slug.toUpperCase(),
      isCustom: false,
      isDefault: index === 0,
    })),
  }) as unknown as ServerProvider;

const providers = [
  provider("codex", "codex", ["gpt-5", "gpt-5-mini"]),
  provider("claudeAgent", "claudeAgent", ["claude-opus", "claude-haiku"]),
  provider("cursor", "cursor", ["auto"], false),
];
const project = { id: "p-web", defaultModelSelection: null } as unknown as EnvironmentProject;
const resolve = (spokenProvider: string | null, model: string | null) =>
  resolveVoiceThreadModel({
    project,
    providers,
    settings: undefined,
    provider: spokenProvider,
    model,
    now: 0,
  });

describe("resolveVoiceThreadModel", () => {
  it("matches a spoken provider and model loosely, defaulting the model", () => {
    expect(resolve("Claude", null)).toEqual({
      ok: true,
      selection: { instanceId: "claudeAgent", model: "claude-opus" },
    });
    expect(resolve("codex", "GPT 5 mini")).toEqual({
      ok: true,
      selection: { instanceId: "codex", model: "gpt-5-mini" },
    });
  });

  it("refuses an unknown or disabled provider and an unknown model, naming what exists", () => {
    const disabled = resolve("cursor", null);
    expect(disabled.ok).toBe(false);
    expect(!disabled.ok && disabled.reason).toContain("Available: codex, Claude");
    const model = resolve("codex", "o9");
    expect(!model.ok && model.reason).toContain("gpt-5, gpt-5-mini");
  });

  it("uses the project's default model when the user named none", () => {
    const withDefault = {
      ...project,
      defaultModelSelection: { instanceId: "codex", model: "gpt-5-mini" },
    } as unknown as EnvironmentProject;
    expect(
      resolveVoiceThreadModel({
        project: withDefault,
        providers,
        settings: undefined,
        provider: null,
        model: null,
        now: 0,
      }),
    ).toEqual({ ok: true, selection: { instanceId: "codex", model: "gpt-5-mini" } });
  });
});

describe("planVoiceThreadWorktree", () => {
  const plan = (overrides: Partial<Parameters<typeof planVoiceThreadWorktree>[0]> = {}) =>
    planVoiceThreadWorktree({
      envMode: "worktree",
      isScratchProject: false,
      workspaceRoot: "/repo",
      status: { isRepo: true, refName: "main" },
      plainProjectBaseBranch: "",
      newWorktreesStartFromOrigin: false,
      ...overrides,
    });

  it("follows the project's workspace default like a new draft", () => {
    expect(plan({ envMode: "local" })).toBeNull();
    expect(plan({ isScratchProject: true })).toBeNull();
    expect(plan()).toEqual({ projectCwd: "/repo", baseBranch: "main" });
    expect(plan({ newWorktreesStartFromOrigin: true })).toEqual({
      projectCwd: "/repo",
      baseBranch: "main",
      startFromOrigin: true,
    });
  });

  it("falls back to HEAD where the checkout names no branch", () => {
    expect(plan({ status: null })?.baseBranch).toBe("HEAD");
    expect(plan({ status: { isRepo: true, refName: null } })?.baseBranch).toBe("HEAD");
    expect(plan({ status: { isRepo: false, refName: null } })?.baseBranch).toBe("HEAD");
    expect(
      plan({ status: { isRepo: false, refName: null }, plainProjectBaseBranch: "develop" })
        ?.baseBranch,
    ).toBe("develop");
  });
});
