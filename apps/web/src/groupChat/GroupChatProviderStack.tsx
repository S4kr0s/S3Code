import type {
  GroupChatParticipant,
  GroupChatParticipantId,
  ServerProvider,
} from "@t3tools/contracts";

import { ProviderInstanceIcon } from "../components/chat/ProviderInstanceIcon";
import { cn } from "~/lib/utils";

const OVERLAP_MASK_CLASS =
  "-mr-1.5 [mask-image:radial-gradient(circle_at_0.78125rem_50%,transparent_0.5625rem,black_0.59375rem)]";

export function hasDuplicateDriver(
  provider: ServerProvider,
  allProviders: ReadonlyArray<ServerProvider>,
): boolean {
  let count = 0;
  for (const candidate of allProviders) {
    if (candidate.driver === provider.driver) {
      count += 1;
      if (count > 1) return true;
    }
  }
  return false;
}

export function GroupChatProviderStack(props: {
  readonly participants: ReadonlyArray<GroupChatParticipant>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly excludedIds?: ReadonlySet<GroupChatParticipantId>;
  readonly variant?: "sidebar" | "composer";
  readonly maxVisible?: number;
}) {
  const maxVisible = props.maxVisible ?? 3;
  const providerById = new Map(props.providers.map((provider) => [provider.instanceId, provider]));
  const resolved = props.participants
    .map((participant) => {
      const provider = providerById.get(participant.modelSelection.instanceId);
      return provider ? { participant, provider } : null;
    })
    .filter(
      (
        entry,
      ): entry is {
        readonly participant: GroupChatParticipant;
        readonly provider: ServerProvider;
      } => entry !== null,
    );
  const visible = resolved.slice(0, maxVisible);
  const overflow = Math.max(0, props.participants.length - visible.length);
  const isSidebar = props.variant !== "composer";

  return (
    <span className="inline-flex shrink-0 items-center">
      {visible.map(({ participant, provider }, index) => {
        const isLast = index === visible.length - 1;
        const isExcluded = props.excludedIds?.has(participant.id) ?? false;
        const showBadge = hasDuplicateDriver(provider, props.providers);
        return (
          <ProviderInstanceIcon
            key={participant.id}
            {...(isLast ? {} : { className: OVERLAP_MASK_CLASS })}
            driverKind={provider.driver}
            displayName={provider.displayName ?? provider.driver}
            accentColor={provider.accentColor}
            acpRegistryIconUrl={provider.iconUrl}
            showBadge={showBadge}
            size={isSidebar ? "compact" : "default"}
            iconClassName={cn(
              isSidebar ? "opacity-60" : "size-4",
              isExcluded && "opacity-35 grayscale",
            )}
          />
        );
      })}
      {overflow > 0 ? (
        <span className="ml-1 text-3xs font-medium text-muted-foreground tabular-nums">
          +{overflow}
        </span>
      ) : null}
    </span>
  );
}
