// oxlint-disable-next-line effecttsgo/node-builtin-import -- The run must outlive a server restart (the dev runner restarts on the merged files); Effect's scoped spawn would kill it.
import * as NodeChildProcess from "node:child_process";

import { S3UpdateError, type S3UpdateStatus } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  UPDATE_LOCK_FILE,
  UPDATE_LOG_FILE,
  UPDATE_SCRIPT_PATH,
  newestNightlyTag,
  runResultOf,
} from "./nightly.ts";

const OUTPUT_LINES = 300;

/** Updates an S3 Code source checkout to the newest upstream T3 Code nightly. */
export class S3Update extends Context.Service<
  S3Update,
  {
    readonly status: Stream.Stream<S3UpdateStatus>;
    readonly check: Effect.Effect<S3UpdateStatus, S3UpdateError>;
    readonly run: Effect.Effect<void, S3UpdateError>;
  }
>()("t3/s3update/S3Update") {}

const UNAVAILABLE: S3UpdateStatus = {
  available: false,
  currentBase: null,
  latestNightly: null,
  upToDate: null,
  checking: false,
  running: false,
  output: [],
  result: null,
};

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export const layer = Layer.effect(
  S3Update,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const git = Effect.fn("S3Update.git")(
      function* (cwd: string, args: ReadonlyArray<string>) {
        const child = yield* spawner.spawn(
          ChildProcess.make("git", [...args], {
            cwd,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            forceKillAfter: "1 second",
          }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(child.stdout)),
            Stream.mkString(Stream.decodeText(child.stderr)),
            child.exitCode,
          ],
          { concurrency: 3 },
        );
        return { ok: Number(exitCode) === 0, stdout: stdout.trim(), stderr: stderr.trim() };
      },
      Effect.scoped,
      Effect.timeoutOption("2 minutes"),
      Effect.map((result) =>
        result._tag === "Some" ? result.value : { ok: false, stdout: "", stderr: "timed out" },
      ),
      Effect.orElseSucceed(() => ({ ok: false, stdout: "", stderr: "git could not run" })),
    );

    // Only a server running from an S3 Code checkout with an `upstream` remote offers updates.
    const findCheckout = Effect.gen(function* () {
      let dir = import.meta.dirname;
      for (let depth = 0; depth < 8; depth += 1) {
        if (
          yield* fs
            .exists(path.join(dir, UPDATE_SCRIPT_PATH))
            .pipe(Effect.orElseSucceed(() => false))
        ) {
          const top = yield* git(dir, ["rev-parse", "--show-toplevel"]);
          const upstream = yield* git(dir, ["remote", "get-url", "upstream"]);
          const commonDir = yield* git(dir, ["rev-parse", "--git-common-dir"]);
          if (!top.ok || !upstream.ok || !commonDir.ok) return null;
          return { root: top.stdout, gitDir: path.resolve(top.stdout, commonDir.stdout) };
        }
        const parent = path.dirname(dir);
        if (parent === dir) return null;
        dir = parent;
      }
      return null;
    });
    const checkout = yield* findCheckout;
    if (checkout === null) {
      return S3Update.of({
        status: Stream.make(UNAVAILABLE),
        check: Effect.fail(new S3UpdateError({ reason: "unavailable" })),
        run: Effect.fail(new S3UpdateError({ reason: "unavailable" })),
      });
    }
    const { root, gitDir } = checkout;
    const lockPath = path.join(gitDir, UPDATE_LOCK_FILE);
    const logPath = path.join(gitDir, UPDATE_LOG_FILE);

    const state = yield* SubscriptionRef.make<S3UpdateStatus>({ ...UNAVAILABLE, available: true });
    // The process this server started, until it exits; the script writes its lock a moment later.
    let startedPid: number | null = null;
    const busy = yield* Ref.make(false);

    const readText = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));

    const readRun = Effect.gen(function* () {
      const lockPid = Number((yield* readText(lockPath)).trim());
      const running =
        (Number.isInteger(lockPid) && lockPid > 0 && isAlive(lockPid)) ||
        (startedPid !== null && isAlive(startedPid));
      const lines = (yield* readText(logPath)).split("\n").filter((line) => line !== "");
      return {
        running,
        output: lines.slice(-OUTPUT_LINES),
        result: running ? null : runResultOf(lines),
      };
    });

    const readRefs = Effect.gen(function* () {
      const describe = yield* git(root, [
        "describe",
        "--tags",
        "--match",
        "v*-nightly.*",
        "--abbrev=0",
        "HEAD",
      ]);
      const tags = yield* git(root, ["tag", "--list", "v*-nightly.*"]);
      const latestNightly = newestNightlyTag(tags.stdout.split("\n"));
      const upToDate =
        latestNightly === null
          ? null
          : (yield* git(root, ["merge-base", "--is-ancestor", latestNightly, "HEAD"])).ok;
      return { currentBase: describe.ok ? describe.stdout : null, latestNightly, upToDate };
    });

    const publish = (patch: Partial<S3UpdateStatus>) =>
      SubscriptionRef.update(state, (current) => {
        const next = { ...current, ...patch };
        return JSON.stringify(next) === JSON.stringify(current) ? current : next;
      });

    const refresh = Effect.fn("S3Update.refresh")(function* () {
      const wasRunning = (yield* SubscriptionRef.get(state)).running;
      const run = yield* readRun;
      yield* publish(run);
      if (wasRunning && !run.running) yield* publish(yield* readRefs);
      return run.running;
    });

    yield* publish({ ...(yield* readRun), ...(yield* readRefs) });
    // Follows a run's log, including one started by hand or by the server before a restart.
    yield* Effect.gen(function* () {
      while (true) {
        const running = yield* refresh();
        yield* Effect.sleep(running ? "1 second" : "15 seconds");
      }
    }).pipe(Effect.forkScoped);

    const exclusive = Effect.fn("S3Update.exclusive")(function* <A, E>(
      effect: Effect.Effect<A, E>,
    ) {
      const current = yield* SubscriptionRef.get(state);
      const claimed = yield* Ref.modify(busy, (taken) => [!taken, true] as const);
      if (!claimed || current.running) {
        if (claimed) yield* Ref.set(busy, false);
        return yield* new S3UpdateError({ reason: "busy" });
      }
      return yield* effect.pipe(Effect.ensuring(Ref.set(busy, false)));
    });

    const check = Effect.fn("S3Update.check")(function* () {
      yield* publish({ checking: true });
      const fetched = yield* git(root, ["fetch", "--quiet", "upstream", "--tags"]).pipe(
        Effect.ensuring(publish({ checking: false })),
      );
      if (!fetched.ok) {
        return yield* new S3UpdateError({
          reason: "fetch-failed",
          detail: fetched.stderr.split("\n").at(-1) ?? "",
        });
      }
      yield* publish(yield* readRefs);
      return yield* SubscriptionRef.get(state);
    });

    const start = Effect.fn("S3Update.run")(function* () {
      yield* fs.writeFileString(logPath, "").pipe(Effect.ignore);
      // Electron's bundled Node cannot run the TypeScript script; a source checkout has `node` on PATH.
      const node = process.versions.electron === undefined ? process.execPath : "node";
      const pid = yield* Effect.callback<number, S3UpdateError>((resume) => {
        const child = NodeChildProcess.spawn(node, [path.join(root, UPDATE_SCRIPT_PATH)], {
          cwd: root,
          detached: true,
          stdio: "ignore",
        });
        child.once("error", (error) =>
          resume(Effect.fail(new S3UpdateError({ reason: "start-failed", detail: error.message }))),
        );
        child.once("spawn", () => {
          child.unref();
          resume(Effect.succeed(child.pid ?? 0));
        });
        child.once("exit", () => {
          if (startedPid === child.pid) startedPid = null;
        });
      });
      startedPid = pid;
      yield* publish({ running: true, output: [], result: null });
    });

    return S3Update.of({
      status: SubscriptionRef.changes(state),
      check: exclusive(check()),
      run: exclusive(start()),
    });
  }),
);
