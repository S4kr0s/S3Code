import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

type Event = ProviderAdapter.ProviderAdapterEvent;

// Each committed snapshot rewrites its row, every index on it and the event log. Most tools
// finish within a second of starting, so a held start is usually replaced by its completion.
const TOOL_SNAPSHOT_HOLD_MS = 1000;

const heldTurnItemTypes: ReadonlySet<string> = new Set([
  "command_execution",
  "dynamic_tool",
  "file_change",
]);
const isHoldableStatus = (status: string) => status === "pending" || status === "running";

const snapshotKey = (event: Event): string | undefined => {
  if (event.type === "node.updated") return `node:${event.node.id}`;
  if (event.type === "turn_item.updated") return `turn_item:${event.turnItem.id}`;
  return undefined;
};

const isHoldable = (event: Event): boolean =>
  (event.type === "node.updated" &&
    event.node.kind === "tool_call" &&
    isHoldableStatus(event.node.status)) ||
  (event.type === "turn_item.updated" &&
    heldTurnItemTypes.has(event.turnItem.type) &&
    isHoldableStatus(event.turnItem.status));

export interface ToolSnapshotOffer {
  /** Held snapshots to write now, in arrival order, before `event`. */
  readonly flush: ReadonlyArray<Event>;
  /** Whether `event` itself is held and must write nothing now. */
  readonly held: boolean;
}

/**
 * Holds a stream's running tool snapshots up to `holdMs`, latest per entity; completions write
 * through. Held snapshots write first before anything they could be ordered against: another
 * turn item's first appearance (positions follow first writes) and any non-snapshot event.
 */
export function makeToolSnapshotHold(holdMs = TOOL_SNAPSHOT_HOLD_MS) {
  const held = new Map<string, { readonly event: Event; readonly dueAt: number }>();
  const seenTurnItems = new Set<string>();

  // Which held snapshots must write before `event`. Nodes have no position, so a turn item's
  // first appearance only orders it against held turn items.
  const mustPrecede = (event: Event, canHold: boolean): ((key: string) => boolean) | null => {
    if (!canHold) return () => true;
    if (event.type === "node.updated") return null;
    if (event.type === "turn_item.updated")
      return seenTurnItems.has(event.turnItem.id) ? null : (key) => key.startsWith("turn_item:");
    if (event.type === "provider_turn.updated" && isHoldableStatus(event.providerTurn.status))
      return null;
    return () => true;
  };
  const take = (predicate: (key: string, dueAt: number) => boolean) => {
    const due: Array<Event> = [];
    for (const [key, entry] of held) {
      if (!predicate(key, entry.dueAt)) continue;
      due.push(entry.event);
      held.delete(key);
    }
    return due;
  };
  const wouldHold = (event: Event, canHold: boolean) => canHold && isHoldable(event);

  return {
    /** `canHold` is false for viewed threads and snapshots the stream must write as they come. */
    offer(event: Event, now: number, canHold: boolean): ToolSnapshotOffer {
      const key = snapshotKey(event);
      const hold = wouldHold(event, canHold);
      const precedes = mustPrecede(event, canHold);
      const flush = precedes === null ? [] : take(precedes);
      if (key !== undefined) {
        const previous = held.get(key);
        if (hold) held.set(key, { event, dueAt: previous?.dueAt ?? now + holdMs });
        else held.delete(key);
      }
      if (event.type === "turn_item.updated") seenTurnItems.add(event.turnItem.id);
      return { flush, held: hold };
    },
    /** Whether `offer` would hold `event` or write held snapshots before it. Records nothing. */
    affects: (event: Event, canHold: boolean): boolean =>
      wouldHold(event, canHold) ||
      [...held.keys()].some(mustPrecede(event, canHold) ?? (() => false)),
    nextDueAt(): number | null {
      let next: number | null = null;
      for (const { dueAt } of held.values()) if (next === null || dueAt < next) next = dueAt;
      return next;
    },
    /** Returns the held snapshots due by `now` and forgets them. */
    takeDue: (now: number): ReadonlyArray<Event> => take((_, dueAt) => dueAt <= now),
  };
}
