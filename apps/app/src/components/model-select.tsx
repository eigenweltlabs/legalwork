"use client";

import * as React from "react";
import { ChevronDown, Settings2 } from "lucide-react";

import type { ModelOption, ModelRef } from "@/app/types";
import { modelDisplayName } from "@/app/utils/models";
import { ProviderIcon } from "@/react-app/design-system/provider-icon";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useWorkspace } from "@/react-app/shell/workspace-provider";
import { getConnectedProviderItems, useProviderListQuery } from "@/react-app/infra/provider-list-query";
import {
  Command,
  CommandCollection,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandHeader,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { openModelPickerEvent } from "@/react-app/shell/new-providers-listener";
import { newProvidersEvent } from "@/app/lib/provider-events";
import { t } from "@/i18n";

function getProviderDisplayName(providerId: string) {
  return providerId
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function useModelOptions(open: boolean) {
  const { client, opencodeBaseUrl, selectedWorkspaceRoot } = useWorkspace();

  const { data, refetch } = useProviderListQuery({
    client,
    baseUrl: opencodeBaseUrl,
    directory: selectedWorkspaceRoot,
    enabled: Boolean(client),
  });

  React.useEffect(() => {
    if (!open || !client) return;
    void refetch();
  }, [client, open, refetch]);

  React.useEffect(() => {
    if (!client) return;
    const handler = () => {
      void refetch();
    };
    window.addEventListener(newProvidersEvent, handler);
    return () => window.removeEventListener(newProvidersEvent, handler);
  }, [client, refetch]);

  // Org-level provider restrictions were removed with the cloud backend;
  // surface every connected provider model.
  return React.useMemo(() => {
    return getConnectedProviderItems(data).flatMap((provider) =>
      Object.entries(provider.models).map(([id, model]) => ({
        providerID: provider.id,
        modelID: id,
        title: modelDisplayName(id, model.name),
        description: provider.name,
        behaviorTitle: t("model_select.reasoning"),
        behaviorLabel: t("model_select.default"),
        behaviorDescription: "",
        behaviorValue: null,
        isFree: false,
        isConnected: true,
      })),
    );
  }, [data]);
}

type ModelSelectModelItem = {
  kind: "model";
  id: string;
  option: ModelOption;
};

type ModelSelectItem = ModelSelectModelItem;

type ModelSelectGroup = {
  value: string;
  items: ModelSelectItem[];
};

function groupByProvider(modelOptions: ModelOption[]): ModelSelectGroup[] {
  const groups = new Map<string, ModelSelectModelItem[]>();

  for (const option of modelOptions) {
    const providerLabel = option.description ?? getProviderDisplayName(option.providerID);
    const item: ModelSelectModelItem = {
      kind: "model",
      id: `${option.providerID}:${option.modelID}`,
      option,
    };
    const existing = groups.get(providerLabel);

    if (existing) {
      existing.push(item);
      continue;
    }

    groups.set(providerLabel, [item]);
  }

  return [...groups.entries()]
    .map(([providerLabel, options]) => ({
      value: providerLabel,
      items: [...options].sort((a, b) => a.option.title.localeCompare(b.option.title)),
    }))
    .sort((a, b) => a.value.localeCompare(b.value));
}

function isSameModel(a: ModelRef | null, b: ModelRef) {
  return a !== null && a.providerID === b.providerID && a.modelID === b.modelID;
}

interface ModelSelectProps {
  open: boolean;
  value: ModelRef | null;
  onOpenChange: (open: boolean) => void;
  onChange: (model: ModelRef) => void;
  disabled?: boolean;
  showManageModels?: boolean;
  /** Render a plain label instead of a picker — for setups where there is
   *  nothing to pick (a single provider serving a single model). */
  locked?: boolean;
}

export function ModelSelect(props: ModelSelectProps & { modelOptions?: ModelOption[] }) {
  return props.modelOptions !== undefined
    ? <ModelSelectWithOptions {...props} modelOptions={props.modelOptions} />
    : <WorkspaceModelSelect {...props} />;
}

function WorkspaceModelSelect(props: ModelSelectProps) {
  const modelOptions = useModelOptions(props.open);
  return <ModelSelectWithOptions {...props} modelOptions={modelOptions} />;
}

function ModelSelectWithOptions({
  open,
  value,
  onOpenChange,
  onChange,
  disabled = false,
  showManageModels = true,
  locked = false,
  modelOptions,
}: ModelSelectProps & { modelOptions: ModelOption[] }) {
  const [search, setSearch] = React.useState("");
  const searchInputRef = React.useRef<HTMLInputElement>(null);

  const focusSearchInput = React.useCallback(() => {
    window.requestAnimationFrame(() => {
      const input = searchInputRef.current;

      if (!input) {
        return;
      }

      input.focus();
      input.select();
    });
  }, []);

  React.useEffect(() => {
    if (!open) {
      return;
    }

    focusSearchInput();
  }, [focusSearchInput, open]);

  const selectedOption = modelOptions?.find((option) =>
    isSameModel(value, {
      providerID: option.providerID,
      modelID: option.modelID,
    }),
  );
  // Managed IDs contain gateway aliases, not user-facing model names.
  const label = selectedOption?.title ?? (value?.providerID === "eigenwelt"
    ? t("model_select.select_model") : value?.modelID || t("model_select.select_model"));

  const groups = React.useMemo(
    () => groupByProvider(modelOptions),
    [modelOptions],
  );

  const handleSelect = (option: ModelOption) => {
    onChange({ providerID: option.providerID, modelID: option.modelID });
    setSearch("");
    onOpenChange(false);
  };

  if (locked && value) {
    return (
      <span className="flex min-w-0 max-w-full items-center px-2.5 py-1.5 text-sm text-gray-10">
        <span className="max-w-48 truncate">
          {label}
        </span>
      </span>
    );
  }

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        onOpenChange(nextOpen);

        if (!nextOpen) {
          setSearch("");
        }
      }}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              type="button"
              disabled={disabled}
              aria-label={t(value ? "model_select.change_model" : "model_select.select_model")}
              aria-keyshortcuts="Meta+Alt+/"
              className="flex min-w-0 max-w-full items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm text-gray-10 transition-colors hover:bg-gray-3 hover:text-gray-12 disabled:pointer-events-none disabled:opacity-60"
            />
          }
        >
          <span className="max-w-48 truncate">
            {label}
          </span>
          <ChevronDown className="h-3 w-3" />
        </TooltipTrigger>
        <TooltipContent>
          {t(value ? "session.change_model" : "model_select.select_model")}
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        className="h-80 max-h-(--available-height) w-72 gap-0 overflow-hidden p-px **:data-[slot=scroll-area-viewport]:data-has-overflow-y:pe-0.5"
        align="start"
        initialFocus={false}
      >
        <Command items={groups} value={search} onValueChange={setSearch}>
          <CommandHeader>
            <CommandInput
              ref={searchInputRef}
              placeholder={t("model_select.search_models")}
            />
          </CommandHeader>
          <CommandEmpty>{t("fusion.multiselect_empty")}</CommandEmpty>
          <CommandList>
            {(group: ModelSelectGroup) => (
              <CommandGroup
                key={group.value}
                items={group.items}
              >
                <CommandGroupLabel>
                  {group.value}
                </CommandGroupLabel>
                <CommandCollection>
                  {(item: ModelSelectItem) => {
                    const option = item.option;
                    return (
                      <CommandItem
                        className="gap-2"
                        key={item.id}
                        value={`${option.providerID}:${option.modelID} ${option.title} ${option.description ?? ""}`}
                        onClick={() => handleSelect(option)}
                        data-checked={isSameModel(value, option)}
                      >
                        <ProviderIcon
                          providerId={option.providerID}
                          providerName={option.description}
                          className="size-3.5 opacity-70"
                          size={14}
                        />
                        <span className="min-w-0 flex-1" title={option.modelID}>
                          <span className="block truncate text-foreground">
                            {option.title}
                          </span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {option.description ?? getProviderDisplayName(option.providerID)}
                          </span>
                        </span>
                      </CommandItem>
                    );
                  }}
                </CommandCollection>
              </CommandGroup>
            )}
          </CommandList>
          {/* Link to full model picker */}
          {showManageModels && (
            <div className="border-t border-border px-2 py-1.5">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  className="flex flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
                  onClick={() => {
                    onOpenChange(false);
                    setSearch("");
                    window.dispatchEvent(new CustomEvent(openModelPickerEvent));
                  }}
                >
                  <Settings2 className="size-3.5" />
                  {t("model_picker.all_models")}
                </button>
              </div>
            </div>
          )}
        </Command>
      </PopoverContent>
    </Popover>
  );
}
