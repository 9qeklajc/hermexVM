import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  HERMES_REASONING_EFFORT_LEVELS,
  type HermesModelCapabilities,
  type HermesModelOptions,
  type HermesModelProvider,
} from "../lib/api";
import { Spinner } from "./ui";

export type ModelCapabilityFilter =
  "all" | "chat" | "reasoning" | "vision" | "image" | "video";

const CAPABILITY_FILTERS: Array<{ id: ModelCapabilityFilter; label: string }> =
  [
    { id: "all", label: "All" },
    { id: "chat", label: "Chat" },
    { id: "reasoning", label: "Reasoning" },
    { id: "vision", label: "Vision" },
    { id: "image", label: "Image" },
    { id: "video", label: "Video" },
  ];

function matchesCapabilityFilter(
  caps: HermesModelCapabilities | undefined,
  filter: ModelCapabilityFilter,
): boolean {
  if (filter === "all") return true;
  if (!caps) return filter === "chat";
  switch (filter) {
    case "chat":
      return caps.chat !== false && !caps.videoGeneration;
    case "reasoning":
      return Boolean(caps.reasoning);
    case "vision":
      return Boolean(caps.vision);
    case "image":
      return Boolean(caps.imageGeneration);
    case "video":
      return Boolean(caps.videoGeneration);
  }
}

function capabilityBadges(caps: HermesModelCapabilities | undefined): string[] {
  if (!caps) return [];
  const badges: string[] = [];
  if (caps.reasoning) badges.push("reasoning");
  if (caps.vision) badges.push("vision");
  if (caps.imageGeneration) badges.push("image");
  if (caps.videoGeneration) badges.push("video");
  if (caps.fast) badges.push("fast");
  return badges;
}

const searchable = (text: string) => text.toLowerCase().replace(/[._]/g, "-");

/** Every word must occur, so "opus 5.6" also finds "claude-opus-5-6". */
export function matchesModelSearch(
  query: string,
  provider: string,
  model: string,
): boolean {
  const text = searchable(`${provider} ${model}`);
  return searchable(query)
    .split(/\s+/)
    .every((word) => text.includes(word));
}

/**
 * A bottom-sheet modal listing every available model grouped by provider,
 * with capability filters (All / Chat / Reasoning / Vision / Image / Video),
 * per-model capability badges, and a reasoning effort selector.
 */
export function ModelPicker({
  agentId,
  chatId,
  currentModel,
  currentProvider,
  currentEffort,
  initialFilter = "all",
  recent = [],
  children,
  load,
  onSelect,
  onSelectEffort,
  onClose,
}: {
  agentId: string;
  chatId: string | null;
  /** The model active right now (from session.info or the last switch). */
  currentModel: string;
  /** The provider active right now. */
  currentProvider: string;
  /** Current reasoning effort level (e.g. "none", "low", "medium", "high"). */
  currentEffort?: string;
  /** Optional initial capability filter tab. */
  initialFilter?: ModelCapabilityFilter;
  /** Shown first while nothing is filtered; unavailable ones are left out. */
  recent?: Array<{ model: string; provider: string }>;
  /** Settings that apply to the next selection. */
  children?: ReactNode;
  /** Load the model options payload from the bridge. */
  load: () => Promise<HermesModelOptions>;
  /** Called with the chosen model + provider slug (and optional capabilities). */
  onSelect: (
    model: string,
    provider: string,
    capabilities?: HermesModelCapabilities,
  ) => Promise<void>;
  /** Called when the user selects a reasoning effort level. */
  onSelectEffort?: (effort: string) => Promise<void>;
  onClose: () => void;
}) {
  const [options, setOptions] = useState<HermesModelOptions | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [capabilityFilter, setCapabilityFilter] =
    useState<ModelCapabilityFilter>(initialFilter);
  const [switching, setSwitching] = useState<string | null>(null);
  const [switchingEffort, setSwitchingEffort] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  void agentId;
  void chatId;

  const reload = useCallback(() => {
    setError(null);
    load()
      .then((payload) => {
        setOptions(payload);
        const currentSlug = payload.providers.find((p) => p.isCurrent)?.slug;
        setCollapsed(
          new Set(
            payload.providers
              .filter((p) => p.slug !== currentSlug)
              .map((p) => p.slug),
          ),
        );
      })
      .catch((cause: unknown) =>
        setError(cause instanceof Error ? cause.message : String(cause)),
      );
  }, [load]);

  useEffect(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();
    reload();
  }, [reload]);

  const activeModel = currentModel || options?.model || "";
  const activeProvider = currentProvider || options?.provider || "";
  const activeEffort = currentEffort || options?.reasoningEffort || "medium";

  const activeModelCaps = useMemo<HermesModelCapabilities | undefined>(() => {
    if (!options || !activeModel) return undefined;
    const provider = options.providers.find(
      (p) =>
        p.isCurrent ||
        (activeProvider &&
          p.slug.toLowerCase() === activeProvider.toLowerCase()),
    );
    return provider?.capabilities?.[activeModel];
  }, [options, activeModel, activeProvider]);

  const effortLevels = useMemo<string[]>(() => {
    const advertised = activeModelCaps?.supportedEfforts;
    const base =
      advertised && advertised.length > 0
        ? [...advertised]
        : [...HERMES_REASONING_EFFORT_LEVELS];
    if (activeModelCaps?.reasoningMandatory) {
      return base.filter((level) => level !== "none");
    }
    if (!base.includes("none")) {
      return ["none", ...base];
    }
    return base;
  }, [activeModelCaps]);

  const filtered = useMemo<HermesModelProvider[]>(() => {
    if (!options) return [];
    const q = query.trim();
    return options.providers
      .map((provider) => {
        const models = provider.models.filter((m: string) => {
          const caps = provider.capabilities?.[m];
          if (!matchesCapabilityFilter(caps, capabilityFilter)) return false;
          return !q || matchesModelSearch(q, provider.name, m);
        });
        if (models.length === 0) return null;
        return { ...provider, models, totalModels: models.length };
      })
      .filter(
        (p: HermesModelProvider | null): p is HermesModelProvider => p !== null,
      );
  }, [options, query, capabilityFilter]);

  const toggleProvider = (slug: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(slug)) next.delete(slug);
      else next.add(slug);
      return next;
    });
  };

  const choose = async (
    model: string,
    provider: string,
    caps?: HermesModelCapabilities,
  ) => {
    if (switching) return;
    setSwitching(`${provider}/${model}`);
    setSwitchError(null);
    try {
      await onSelect(model, provider, caps);
      onClose();
    } catch (cause) {
      setSwitchError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSwitching(null);
    }
  };

  const chooseEffort = async (effort: string) => {
    if (!onSelectEffort || switchingEffort) return;
    setSwitchingEffort(effort);
    setSwitchError(null);
    try {
      await onSelectEffort(effort);
    } catch (cause) {
      setSwitchError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSwitchingEffort(null);
    }
  };

  const isActiveProvider = (provider: HermesModelProvider) =>
    provider.isCurrent ||
    provider.slug.toLowerCase() === activeProvider.toLowerCase();

  const renderModel = (
    provider: HermesModelProvider,
    model: string,
    showProvider = false,
  ) => {
    const isActive =
      isActiveProvider(provider) &&
      model.toLowerCase() === activeModel.toLowerCase();
    const switchKey = `${provider.slug}/${model}`;
    const isSwitching = switching === switchKey;
    const caps = provider.capabilities?.[model];
    const badges = capabilityBadges(caps);
    return (
      <button
        key={switchKey}
        type="button"
        className={`model-row${isActive ? " active" : ""}`}
        onClick={() => choose(model, provider.slug, caps)}
        disabled={Boolean(switching)}
      >
        <span className="model-row__main">
          <span className="model-name">{model}</span>
          {showProvider ? (
            <span className="model-row__provider">{provider.name}</span>
          ) : null}
          {badges.length > 0 ? (
            <span className="model-badges">
              {badges.map((badge) => (
                <span key={badge} className={`cap-badge cap-badge--${badge}`}>
                  {badge}
                </span>
              ))}
            </span>
          ) : null}
        </span>
        {isActive ? (
          <svg
            className="model-check"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M20 6 9 17l-5-5" />
          </svg>
        ) : isSwitching ? (
          <span className="voice-spinner" />
        ) : null}
      </button>
    );
  };

  const recentRows =
    query.trim() || capabilityFilter !== "all"
      ? []
      : recent.flatMap(({ model, provider: slug }) => {
          const provider = options?.providers.find((p) => p.slug === slug);
          return provider?.models.includes(model) ? [{ provider, model }] : [];
        });

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-sheet model-picker"
        role="dialog"
        aria-label="Switch model"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-handle" />
        <div className="modal-header">
          <h2>Switch model</h2>
          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            aria-label="Close"
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </div>
        {onSelectEffort ? (
          <div
            className="effort-selector"
            role="group"
            aria-label="Reasoning effort"
          >
            <span className="effort-selector__label">Effort</span>
            <div className="effort-selector__pills">
              {effortLevels.map((level) => {
                const selected =
                  activeEffort.toLowerCase() === level.toLowerCase();
                return (
                  <button
                    key={level}
                    type="button"
                    className={`effort-pill${selected ? " active" : ""}`}
                    aria-pressed={selected}
                    disabled={Boolean(switchingEffort)}
                    onClick={() => void chooseEffort(level)}
                  >
                    {level}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
        <div
          className="capability-filter-bar"
          role="tablist"
          aria-label="Filter by capability"
        >
          {CAPABILITY_FILTERS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={capabilityFilter === tab.id}
              className={`capability-filter-tab${capabilityFilter === tab.id ? " active" : ""}`}
              onClick={() => setCapabilityFilter(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <div className="model-picker-search">
          <input
            type="search"
            placeholder="Search models or providers…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        {children}
        <div className="model-picker-body">
          {recentRows.length > 0 ? (
            <div className="provider-group" role="group" aria-label="Recent">
              <div className="provider-models">
                {recentRows.map(({ provider, model }) =>
                  renderModel(provider, model, true),
                )}
              </div>
            </div>
          ) : null}
          {error ? (
            <div className="screen-error">{error}</div>
          ) : options === null ? (
            <Spinner />
          ) : filtered.length === 0 ? (
            <div className="empty-state">
              <p className="empty-title">No models found</p>
              <p className="empty-hint">
                {query || capabilityFilter !== "all"
                  ? "Try a different search or capability filter."
                  : "No providers are configured on this Hermes profile."}
              </p>
            </div>
          ) : (
            filtered.map((provider: HermesModelProvider) => {
              const providerActive = isActiveProvider(provider);
              const isCollapsed =
                !query &&
                capabilityFilter === "all" &&
                collapsed.has(provider.slug);
              return (
                <div key={provider.slug} className="provider-group">
                  <button
                    type="button"
                    className="provider-head"
                    onClick={() => toggleProvider(provider.slug)}
                    aria-expanded={!isCollapsed}
                  >
                    <span className="provider-name">{provider.name}</span>
                    {providerActive ? (
                      <span className="chip subtle">current</span>
                    ) : null}
                    {!provider.authenticated ? (
                      <span className="chip subtle">not connected</span>
                    ) : null}
                    <span className="provider-count">
                      {provider.models.length} model
                      {provider.models.length === 1 ? "" : "s"}
                    </span>
                    <span className="provider-chevron">
                      {isCollapsed ? "▸" : "▾"}
                    </span>
                  </button>
                  {!isCollapsed ? (
                    <div className="provider-models">
                      {provider.models.map((model: string) =>
                        renderModel(provider, model),
                      )}
                    </div>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
        {switchError ? (
          <div className="model-picker-error">{switchError}</div>
        ) : null}
      </div>
    </div>
  );
}
