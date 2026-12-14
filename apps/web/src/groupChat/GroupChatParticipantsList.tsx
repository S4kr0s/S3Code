import type {
  GroupChatParticipant,
  GroupChatParticipantDraft,
  GroupChatParticipantId,
  RuntimeMode,
  ServerProvider,
  ServerProviderModel,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { AlertTriangleIcon, CheckIcon, PlusIcon, SearchIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { ProviderInstanceIcon } from "../components/chat/ProviderInstanceIcon";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "../components/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { hasDuplicateDriver } from "./GroupChatProviderStack";
import {
  findEffortDescriptor,
  getEffortLabel,
  getSelectionOptionValue,
  withSelectionOption,
} from "./state";

function toDraft(participant: GroupChatParticipant): GroupChatParticipantDraft {
  return {
    id: participant.id,
    label: participant.label,
    handle: participant.handle,
    modelSelection: participant.modelSelection,
    active: participant.active,
  };
}

export function providerSupportsRuntimeMode(
  provider: ServerProvider,
  runtimeMode: RuntimeMode,
): boolean {
  const supported = provider.supportedRuntimeModes;
  if (!supported || supported.length === 0) return true;
  return supported.includes(runtimeMode);
}

export function GroupChatParticipantsList(props: {
  readonly participants: ReadonlyArray<GroupChatParticipant>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly runtimeMode: RuntimeMode;
  readonly selectedIds?: ReadonlySet<GroupChatParticipantId>;
  readonly onToggleSelected?: (participantId: GroupChatParticipantId, selected: boolean) => void;
  readonly disabled?: boolean;
  readonly onChange: (next: ReadonlyArray<GroupChatParticipantDraft>) => void;
}) {
  const gt = useGT();
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const providerById = new Map(props.providers.map((provider) => [provider.instanceId, provider]));

  function updateParticipant(
    index: number,
    updater: (current: GroupChatParticipant) => GroupChatParticipantDraft,
  ) {
    const next = props.participants.map((participant, idx) =>
      idx === index ? updater(participant) : toDraft(participant),
    );
    props.onChange(next);
  }

  function removeParticipant(index: number) {
    if (props.participants.length <= 1) return;
    props.onChange(props.participants.filter((_, idx) => idx !== index).map(toDraft));
  }

  function addModel(provider: ServerProvider, model: ServerProviderModel) {
    const descriptor = findEffortDescriptor(model);
    const defaultEffort =
      descriptor?.currentValue ?? descriptor?.options.find((opt) => opt.isDefault)?.id;
    const draft: GroupChatParticipantDraft = {
      label: model.name,
      modelSelection: {
        instanceId: provider.instanceId,
        model: model.slug,
        ...(descriptor && defaultEffort
          ? { options: [{ id: descriptor.id, value: defaultEffort }] }
          : {}),
      },
      active: true,
    };
    props.onChange([...props.participants.map(toDraft), draft]);
    setAdding(false);
    setQuery("");
  }

  const normalizedQuery = query.trim().toLowerCase();
  const availableProviders = props.providers.filter(
    (provider) => provider.enabled && provider.models.length > 0,
  );
  const showSelectionCheckboxes =
    props.selectedIds !== undefined && props.onToggleSelected !== undefined;

  return (
    <div className="flex flex-col gap-1">
      {props.participants.map((participant, index) => {
        const provider = providerById.get(participant.modelSelection.instanceId) ?? null;
        const model =
          provider?.models.find((m) => m.slug === participant.modelSelection.model) ?? null;
        const effortDescriptor = findEffortDescriptor(model);
        const effortLabel = getEffortLabel(participant.modelSelection, model);
        const currentEffortId = effortDescriptor
          ? (getSelectionOptionValue(participant.modelSelection, effortDescriptor.id) ??
            effortDescriptor.currentValue ??
            effortDescriptor.options.find((opt) => opt.isDefault)?.id ??
            null)
          : null;
        const showBadge = provider ? hasDuplicateDriver(provider, props.providers) : false;
        const modeSupported = provider
          ? providerSupportsRuntimeMode(provider, props.runtimeMode)
          : true;

        return (
          <div
            key={participant.id}
            className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 hover:bg-muted/60"
          >
            <div className="flex min-w-0 items-center gap-2">
              {showSelectionCheckboxes ? (
                <Checkbox
                  checked={props.selectedIds!.has(participant.id)}
                  disabled={props.disabled}
                  aria-label={gt`Include ${{ label: participant.label }} in next message`}
                  onCheckedChange={(checked) =>
                    props.onToggleSelected!(participant.id, checked === true)
                  }
                />
              ) : null}
              {provider ? (
                <ProviderInstanceIcon
                  driverKind={provider.driver}
                  displayName={provider.displayName ?? provider.driver}
                  accentColor={provider.accentColor}
                  acpRegistryIconUrl={provider.iconUrl}
                  showBadge={showBadge}
                  size="compact"
                  iconClassName="size-3.5"
                />
              ) : null}
              <span className="truncate text-xs font-medium text-foreground">
                {participant.label}
              </span>
              <span className="shrink-0 text-2xs text-muted-foreground">@{participant.handle}</span>
              {!modeSupported ? (
                <Tooltip>
                  <TooltipTrigger render={<span className="inline-flex shrink-0 text-warning" />}>
                    <AlertTriangleIcon className="size-3" />
                  </TooltipTrigger>
                  <TooltipPopup>
                    <T>Unavailable in current permission mode</T>
                  </TooltipPopup>
                </Tooltip>
              ) : null}
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {effortDescriptor ? (
                <Menu>
                  <MenuTrigger
                    render={
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost-muted"
                        disabled={props.disabled}
                      />
                    }
                  >
                    <span>{effortLabel ?? effortDescriptor.label}</span>
                  </MenuTrigger>
                  <MenuPopup align="end">
                    {effortDescriptor.options.map((choice) => (
                      <MenuItem
                        key={choice.id}
                        onClick={() =>
                          updateParticipant(index, (current) => ({
                            ...toDraft(current),
                            modelSelection: withSelectionOption(
                              current.modelSelection,
                              effortDescriptor.id,
                              choice.id,
                            ),
                          }))
                        }
                      >
                        <MenuItemLabel>
                          <span className="flex items-center justify-between gap-3">
                            <span>{choice.label}</span>
                            {currentEffortId === choice.id ? (
                              <CheckIcon className="size-3.5 text-foreground" />
                            ) : null}
                          </span>
                        </MenuItemLabel>
                      </MenuItem>
                    ))}
                  </MenuPopup>
                </Menu>
              ) : effortLabel ? (
                <span className="px-1.5 text-2xs text-muted-foreground">{effortLabel}</span>
              ) : null}

              <Button
                type="button"
                size="icon-micro"
                variant="ghost-muted"
                disabled={props.disabled || props.participants.length <= 1}
                aria-label={gt`Remove ${{ label: participant.label }}`}
                onClick={() => removeParticipant(index)}
              >
                <XIcon className="size-3" />
              </Button>
            </div>
          </div>
        );
      })}

      {adding ? (
        <div className="mt-1 flex flex-col gap-1.5 rounded-lg border border-border bg-background/80 p-2">
          <div className="flex items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={gt`Search provider or model…`}
              className="w-full bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
              autoFocus
            />
            <Button
              type="button"
              size="icon-micro"
              variant="ghost-muted"
              aria-label={gt`Cancel add model`}
              onClick={() => {
                setAdding(false);
                setQuery("");
              }}
            >
              <XIcon className="size-3" />
            </Button>
          </div>
          <div className="max-h-52 overflow-y-auto">
            {availableProviders.map((provider) => {
              const supported = providerSupportsRuntimeMode(provider, props.runtimeMode);
              const providerName = provider.displayName ?? provider.driver;
              const matchingModels = provider.models.filter((model) => {
                if (!normalizedQuery) return true;
                return (
                  model.name.toLowerCase().includes(normalizedQuery) ||
                  model.slug.toLowerCase().includes(normalizedQuery) ||
                  providerName.toLowerCase().includes(normalizedQuery)
                );
              });
              if (matchingModels.length === 0) return null;
              return (
                <div key={provider.instanceId} className="mb-1.5 last:mb-0">
                  <div className="flex items-center justify-between px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                    <span>{providerName}</span>
                    {!supported ? (
                      <span>
                        <T>Unavailable in current mode</T>
                      </span>
                    ) : null}
                  </div>
                  <div className="flex flex-col gap-0.5">
                    {matchingModels.map((model) => (
                      <button
                        key={`${provider.instanceId}:${model.slug}`}
                        type="button"
                        disabled={!supported || props.disabled}
                        onClick={() => addModel(provider, model)}
                        className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        <ProviderInstanceIcon
                          driverKind={provider.driver}
                          displayName={providerName}
                          accentColor={provider.accentColor}
                          acpRegistryIconUrl={provider.iconUrl}
                          size="compact"
                          iconClassName="size-3.5"
                        />
                        <span className="truncate">{model.name}</span>
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <button
          type="button"
          disabled={props.disabled}
          onClick={() => setAdding(true)}
          className="mt-0.5 flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-muted/60 hover:text-foreground disabled:opacity-50"
        >
          <PlusIcon className="size-3.5 shrink-0" />
          <span>
            <T>Add model</T>
          </span>
        </button>
      )}
    </div>
  );
}
