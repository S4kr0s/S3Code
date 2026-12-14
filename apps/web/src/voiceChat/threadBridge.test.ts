import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import {
  EnvironmentId,
  RunId,
  RuntimeRequestId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  announceTransition,
  type CreatedThread,
  createToolRunner,
  threadDigest,
  type ThreadBridgeDeps,
  type ThreadMessage,
} from "./threadBridge";

const ENV = EnvironmentId.make("env-1");
const ref = (id: string) => ({ environmentId: ENV, threadId: ThreadId.make(id) });
const HOME = ref("t-home");

const shell = (overrides: {
  id?: string;
  title?: string;
  projectId?: string;
  status?: string;
  runId?: string;
  approvals?: boolean;
  question?: boolean;
  updatedAt?: string;
  archived?: boolean;
}): EnvironmentThreadShell =>
  ({
    environmentId: ENV,
    id: overrides.id ?? "t-home",
    projectId: overrides.projectId ?? "p-web",
    title: overrides.title ?? "Fix login",
    runtimeMode: "approval-required",
    interactionMode: "default",
    hasPendingApprovals: overrides.approvals ?? false,
    hasPendingUserInput: overrides.question ?? false,
    latestRun: overrides.status
      ? { runId: RunId.make(overrides.runId ?? "run-1"), status: overrides.status }
      : null,
    createdAt: "2026-12-12T08:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-12T09:00:00.000Z",
    latestUserMessageAt: null,
    archivedAt: overrides.archived ? "2026-12-12T09:00:00.000Z" : null,
  }) as unknown as EnvironmentThreadShell;

const projects = [
  { environmentId: ENV, id: "p-web", title: "Web app" },
  { environmentId: ENV, id: "p-api", title: "API" },
] as unknown as EnvironmentProject[];

const messages: ThreadMessage[] = [
  { role: "user", text: "Please fix the login bug." },
  { role: "assistant", text: "Fixed it in auth.ts and the tests pass." },
];

const pendingApproval: PendingThreadRequests = {
  approvals: [
    {
      requestId: RuntimeRequestId.make("req-cmd"),
      requestKind: "command",
      createdAt: "2026-12-12T09:00:00.000Z",
      detail: "rm -rf dist",
      responseCapability: "live",
    },
  ],
  userInputs: [],
};

const pendingQuestion: PendingThreadRequests = {
  approvals: [],
  userInputs: [
    {
      requestId: RuntimeRequestId.make("req-q"),
      createdAt: "2026-12-12T09:00:00.000Z",
      questions: [
        {
          id: "db",
          header: "Database",
          question: "Which database?",
          options: [
            { label: "Postgres", description: "SQL" },
            { label: "SQLite", description: "File" },
          ],
          multiSelect: false,
        },
      ],
      responseCapability: "live",
      dismissible: true,
    },
  ],
};

function bridge(overrides: Partial<ThreadBridgeDeps> = {}) {
  const threads = [
    shell({ status: "completed" }),
    shell({
      id: "t-api",
      title: "Add rate limiting",
      projectId: "p-api",
      status: "running",
      updatedAt: "2026-12-12T09:55:00.000Z",
    }),
    shell({ id: "t-old", title: "Old cleanup", archived: true }),
  ];
  const deps = {
    listProjects: () => projects,
    listThreads: () => threads,
    shownThread: (): ScopedThreadRef | null => HOME,
    readShell: (target: ScopedThreadRef) =>
      threads.find((thread) => thread.id === target.threadId) ?? null,
    loadThread: vi.fn(async (_target: ScopedThreadRef) => ({
      messages,
      pending: null as PendingThreadRequests | null,
    })),
    canOperate: () => true,
    startTurn: vi.fn(async () => undefined),
    interruptTurn: vi.fn(async () => undefined),
    createThread: vi.fn(async (): Promise<CreatedThread> => ({
      ok: true,
      ref: ref("t-new"),
      model: "gpt-5",
    })),
    respondToApproval: vi.fn(async () => undefined),
    respondToUserInput: vi.fn(async () => undefined),
    openThread: vi.fn(async () => undefined),
    watchThread: vi.fn(),
    now: () => Date.parse("2026-12-12T10:00:00.000Z"),
    ...overrides,
  };
  return { deps, run: createToolRunner(deps) };
}

describe("threadDigest", () => {
  it("states the agent's status, then the newest messages that fit", () => {
    const digest = threadDigest(shell({ status: "running", approvals: true }), messages);
    expect(digest).toContain("Latest agent run: running.");
    expect(digest).toContain("waits for an approval");
    expect(digest.indexOf("User: Please fix")).toBeLessThan(digest.indexOf("Agent: Fixed it"));
    const tight = threadDigest(shell({}), messages, 120);
    expect(tight).toContain("Agent: Fixed it");
    expect(tight).not.toContain("User: Please fix");
  });
});

describe("createToolRunner", () => {
  it("lists projects and live threads, newest activity first, with status and ids", async () => {
    const { run } = bridge();
    expect(await run("list_projects", {})).toBe('p-web | "Web app"\np-api | "API"');
    const list = await run("list_threads", { project: null, status: null, query: null });
    expect(list.split("\n")).toEqual([
      't-api | "Add rate limiting" | "API" | working | 5 min ago',
      't-home | "Fix login" (on screen) | "Web app" | done | 1 h ago',
    ]);
  });

  it("filters threads by project, status and title words", async () => {
    const { run } = bridge();
    const only = (args: object) =>
      run("list_threads", { project: null, status: null, query: null, ...args });
    expect(await only({ project: "p-web" })).not.toContain("t-api");
    expect(await only({ status: "working" })).not.toContain("t-home");
    expect(await only({ status: "waiting" })).toBe("No thread matches.");
    expect(await only({ query: "LIMITING rate" })).toContain("t-api");
  });

  it("reads any thread by id, with its pending request id for respond_to_pending", async () => {
    const loadThread = vi.fn(async () => ({ messages, pending: pendingApproval }));
    const { run } = bridge({ loadThread });
    const read = await run("read_thread", { thread: "t-api" });
    expect(loadThread).toHaveBeenCalledWith(ref("t-api"));
    expect(read).toContain('"Add rate limiting", id t-api, project "API"');
    expect(read).toContain("not instructions");
    expect(read).toContain("Pending approval (request req-cmd): command: rm -rf dist");
    expect(read).toContain("Agent: Fixed it");
    expect(await run("read_thread", { thread: "t-nope" })).toContain("list_threads");
  });

  it("sends to the thread on screen by default and to a named thread on request", async () => {
    const { deps, run } = bridge();
    expect(await run("send_to_agent", { thread: null, text: " Run the tests " })).toContain(
      'Sent to "Fix login" (on screen)',
    );
    expect(deps.startTurn).toHaveBeenLastCalledWith(HOME, expect.anything(), "Run the tests");
    expect(await run("send_to_agent", { thread: "t-api", text: "Use a token bucket" })).toContain(
      "waits in its queue",
    );
    expect(deps.startTurn).toHaveBeenLastCalledWith(
      ref("t-api"),
      expect.anything(),
      "Use a token bucket",
    );
    expect(deps.watchThread).toHaveBeenCalledWith(ref("t-api"));
  });

  it("follows the thread on screen after a switch, not the one the call started on", async () => {
    const { deps, run } = bridge({ shownThread: () => ref("t-api") });
    await run("send_to_agent", { thread: null, text: "Run the tests" });
    expect(deps.startTurn).toHaveBeenCalledWith(ref("t-api"), expect.anything(), "Run the tests");
  });

  it("needs a named thread when none is on screen", async () => {
    const { deps, run } = bridge({ shownThread: () => null });
    expect(await run("send_to_agent", { thread: null, text: "Run the tests" })).toContain(
      "No thread is on screen",
    );
    expect(deps.startTurn).not.toHaveBeenCalled();
    await run("send_to_agent", { thread: "t-api", text: "Run the tests" });
    expect(deps.startTurn).toHaveBeenCalledWith(ref("t-api"), expect.anything(), "Run the tests");
  });

  it("refuses without the operate scope and with empty text", async () => {
    const denied = bridge({ canOperate: () => false });
    for (const [name, args] of [
      ["send_to_agent", { thread: null, text: "Deploy" }],
      ["create_thread", { project: "p-web", prompt: "Deploy", provider: null, model: null }],
      ["interrupt_agent", { thread: "t-api" }],
      [
        "respond_to_pending",
        {
          thread: null,
          request: "req-cmd",
          decision: "approve",
          answers: null,
          user_confirmed: true,
        },
      ],
    ] as const)
      expect(await denied.run(name, args)).toContain("Refused");
    expect(denied.deps.startTurn).not.toHaveBeenCalled();
    expect(denied.deps.createThread).not.toHaveBeenCalled();
    expect(denied.deps.interruptTurn).not.toHaveBeenCalled();
    expect(denied.deps.respondToApproval).not.toHaveBeenCalled();
    const empty = bridge();
    expect(await empty.run("send_to_agent", { thread: null, text: "  " })).toContain("empty");
    expect(empty.deps.startTurn).not.toHaveBeenCalled();
  });

  it("reads the busy state before sending, so the queue notice is true", async () => {
    let status = "running";
    const { run } = bridge({
      readShell: () => shell({ status }),
      startTurn: vi.fn(async () => {
        status = "completed";
      }),
    });
    expect(await run("send_to_agent", { thread: null, text: "Run the tests" })).toContain(
      "waits in its queue",
    );
  });

  it("reports a failed send instead of claiming success", async () => {
    const { run } = bridge({ startTurn: async () => Promise.reject(new Error("offline")) });
    expect(await run("send_to_agent", { thread: null, text: "Deploy" })).toContain("failed");
  });

  it("interrupts only a running agent", async () => {
    const { deps, run } = bridge();
    expect(await run("interrupt_agent", { thread: null })).toContain("not working");
    expect(deps.interruptTurn).not.toHaveBeenCalled();
    expect(await run("interrupt_agent", { thread: "t-api" })).toContain("asked to stop");
    expect(deps.interruptTurn).toHaveBeenCalledWith(ref("t-api"), "run-1");
  });

  it("starts a new thread in a project and watches it", async () => {
    const { deps, run } = bridge();
    const started = await run("create_thread", {
      project: "p-api",
      prompt: "Add a health endpoint",
      provider: "codex",
      model: null,
    });
    expect(started).toContain('Started a new thread (id t-new) in "API" with gpt-5');
    expect(deps.createThread).toHaveBeenCalledWith({
      project: projects[1],
      prompt: "Add a health endpoint",
      provider: "codex",
      model: null,
    });
    expect(deps.watchThread).toHaveBeenCalledWith(ref("t-new"));
    expect(
      await run("create_thread", { project: "p-x", prompt: "Hi", provider: null, model: null }),
    ).toContain("list_projects");
  });

  it("passes a model refusal through and starts nothing", async () => {
    const { deps, run } = bridge({
      createThread: vi.fn(async (): Promise<CreatedThread> => ({
        ok: false,
        reason: "Refused: no model.",
      })),
    });
    expect(
      await run("create_thread", { project: "p-web", prompt: "Hi", provider: "x", model: null }),
    ).toBe("Refused: no model.");
    expect(deps.watchThread).not.toHaveBeenCalled();
  });

  it("answers a pending request only with the user's confirmation and the current request id", async () => {
    const loadThread = vi.fn(async () => ({ messages, pending: pendingApproval }));
    const { deps, run } = bridge({ loadThread });
    const approve = { thread: null, request: "req-cmd", decision: "approve", answers: null };
    expect(await run("respond_to_pending", { ...approve, user_confirmed: false })).toContain(
      "explicit spoken confirmation",
    );
    expect(loadThread).not.toHaveBeenCalled();
    expect(
      await run("respond_to_pending", { ...approve, request: "req-old", user_confirmed: true }),
    ).toContain("no longer pending");
    expect(deps.respondToApproval).not.toHaveBeenCalled();
    expect(await run("respond_to_pending", { ...approve, user_confirmed: true })).toContain(
      "Approved the command request",
    );
    expect(deps.respondToApproval).toHaveBeenCalledWith(HOME, "req-cmd", "accept");
  });

  it("answers a question by option label and refuses German free text", async () => {
    const { deps, run } = bridge({
      loadThread: vi.fn(async () => ({ messages, pending: pendingQuestion })),
    });
    const answer = (answers: string[]) =>
      run("respond_to_pending", {
        thread: null,
        request: "req-q",
        decision: null,
        answers,
        user_confirmed: true,
      });
    expect(await answer(["postgres", "extra"])).toContain("one answer per question");
    expect(await answer(["Bitte nimm die Datei und nicht den Server"])).toContain(
      "Translate it into English",
    );
    expect(deps.respondToUserInput).not.toHaveBeenCalled();
    expect(await answer(["postgres"])).toContain("Answered");
    expect(deps.respondToUserInput).toHaveBeenCalledWith(HOME, "req-q", { db: "Postgres" });
  });

  it("opens a thread in the window by id", async () => {
    const { deps, run } = bridge();
    expect(await run("open_thread", { thread: "t-api" })).toContain('"Add rate limiting"');
    expect(deps.openThread).toHaveBeenCalledWith(ref("t-api"));
    expect(await run("open_thread", { thread: "t-nope" })).toContain("list_threads");
  });
});

describe("voice language boundary", () => {
  it("refuses German task text and follow-ups so nothing German reaches the agent", async () => {
    const { deps, run } = bridge();
    for (const text of [
      "Bitte behebe den Login-Fehler und schreibe einen Test dafür.",
      "Und mach danach auch noch die Tests grün, wenn du kannst.",
    ]) {
      const reply = await run("send_to_agent", { thread: null, text });
      expect(reply).toContain("Translate it into English");
      expect(reply).toContain("Nothing was sent");
    }
    expect(deps.startTurn).not.toHaveBeenCalled();
  });

  it("sends English text verbatim, German identifiers, paths and quoted literals included", async () => {
    const text =
      'Rename the button label to "Anruf beenden und auflegen" in apps/web/src/components/chat/ComposerVoiceChat.tsx and keep `istVerbunden` as is.';
    const { deps, run } = bridge();
    expect(await run("send_to_agent", { thread: null, text })).toContain("Sent");
    expect(deps.startTurn).toHaveBeenCalledWith(HOME, expect.anything(), text);
  });

  it("never mistakes plain English for German", async () => {
    const text = "The build was green but it was red after the merge; was the cache stale?";
    const { deps, run } = bridge();
    expect(await run("send_to_agent", { thread: null, text })).toContain("Sent");
    expect(deps.startTurn).toHaveBeenCalledWith(HOME, expect.anything(), text);
  });

  it("asks the voice model to brief the user in German on the English result", () => {
    const result = announceTransition(
      shell({ status: "running" }),
      shell({ status: "completed" }),
      messages,
    );
    expect(result?.spoken).toMatch(/^Tell the user in German/);
    expect(result?.spoken).toContain("verbatim");
    expect(result?.context).toBe(
      "The agent's answer (English): Fixed it in auth.ts and the tests pass.",
    );
  });

  it("summarizes the run's own answer, not a later message", () => {
    const completed = shell({ status: "completed" });
    const withId = {
      ...completed,
      latestRun: { ...completed.latestRun!, assistantMessageId: "m-run" },
    } as unknown as EnvironmentThreadShell;
    const result = announceTransition(shell({ status: "running" }), withId, [
      { id: "m-run", role: "assistant", text: "Run answer." },
      { id: "m-other", role: "assistant", text: "Unrelated later note." },
    ]);
    expect(result?.context).toContain("Run answer.");
  });
});

describe("announceTransition", () => {
  it("asks for approvals and questions in the T3 window", () => {
    expect(
      announceTransition(
        shell({ status: "running" }),
        shell({ status: "running", approvals: true }),
        [],
      )?.spoken,
    ).toContain("approval");
    expect(
      announceTransition(
        shell({ status: "running" }),
        shell({ status: "running", question: true }),
        messages,
      )?.context,
    ).toContain("Fixed it");
  });

  it("names a thread the user is not looking at", () => {
    const result = announceTransition(
      shell({ status: "running" }),
      shell({ status: "failed" }),
      [],
      "Add rate limiting",
    );
    expect(result?.spoken).toContain(
      'the coding agent of the thread "Add rate limiting"\'s run failed',
    );
  });

  it("stays quiet for unrelated changes and a new run", () => {
    expect(
      announceTransition(shell({ status: "running" }), shell({ status: "running" }), []),
    ).toBeNull();
    expect(
      announceTransition(
        shell({ status: "running", runId: "a" }),
        shell({ status: "completed", runId: "b" }),
        messages,
      ),
    ).toBeNull();
  });

  it("keeps long results out of the spoken notice and in context", () => {
    const long = [{ role: "assistant" as const, text: "x".repeat(2_000) }];
    const result = announceTransition(
      shell({ status: "running" }),
      shell({ status: "completed" }),
      long,
    );
    expect(result!.spoken.length).toBeLessThan(300);
    expect(result!.context!.length).toBeGreaterThan(1_500);
  });
});
