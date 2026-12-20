import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, describe, it } from "vite-plus/test";

import { makeToolSnapshotHold } from "./toolSnapshotHold.ts";

type Event = ProviderAdapter.ProviderAdapterEvent;
// The hold reads only these fields.
const command = (id: string, status: string) =>
  ({ type: "turn_item.updated", turnItem: { id, type: "command_execution", status } }) as Event;
const reasoning = (id: string) =>
  ({ type: "turn_item.updated", turnItem: { id, type: "reasoning", status: "running" } }) as Event;
const tool = (id: string, status: string) =>
  ({ type: "node.updated", node: { id, kind: "tool_call", status } }) as Event;
const terminal = { type: "turn.terminal" } as Event;

describe("makeToolSnapshotHold", () => {
  it("writes only the completion of a tool that finishes within the hold", () => {
    const hold = makeToolSnapshotHold(1000);
    const steps = [
      tool("n", "running"),
      command("c", "running"),
      command("c", "completed"),
      tool("n", "completed"),
    ].map((event, at) => hold.offer(event, at, true));
    assert.deepEqual(
      steps.map((step) => step.held),
      [true, true, false, false],
    );
    assert.deepEqual(
      steps.flatMap((step) => step.flush),
      [],
    );
    assert.equal(hold.nextDueAt(), null);
  });

  it("writes a long-running tool at most once per hold", () => {
    const hold = makeToolSnapshotHold(1000);
    const first = command("c", "running");
    const latest = command("c", "running");
    hold.offer(first, 0, true);
    hold.offer(latest, 400, true);
    assert.equal(hold.nextDueAt(), 1000);
    assert.deepEqual(hold.takeDue(999), []);
    assert.deepEqual(hold.takeDue(1000), [latest]);
    hold.offer(command("c", "running"), 1200, true);
    assert.equal(hold.nextDueAt(), 2200);
  });

  it("writes held items before another item first appears and before other events", () => {
    const hold = makeToolSnapshotHold(1000);
    const started = command("a", "running");
    hold.offer(started, 0, true);
    assert.deepEqual(hold.offer(reasoning("r"), 1, true), { flush: [started], held: false });
    const node = tool("n", "running");
    hold.offer(node, 2, true);
    assert.isTrue(hold.affects(terminal, true));
    assert.deepEqual(hold.offer(terminal, 3, true), { flush: [node], held: false });
    assert.isFalse(hold.affects(terminal, true));
  });

  it("holds nothing and writes held snapshots once the thread may not hold", () => {
    const hold = makeToolSnapshotHold(1000);
    const started = command("a", "running");
    hold.offer(started, 0, true);
    assert.deepEqual(hold.offer(command("b", "running"), 1, false), {
      flush: [started],
      held: false,
    });
    assert.equal(hold.nextDueAt(), null);
  });
});
