import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  HermesChatClient,
  HermesGenerateImageResult,
  HermesGenerateVideoResult,
  HermesModelCapabilities,
  HermesModelOptions,
} from "../lib/api";
import { Spinner } from "./ui";

type MediaMode = "image" | "video";

type CandidateModel = {
  model: string;
  providerSlug: string;
  providerName: string;
  caps?: HermesModelCapabilities;
};

/**
 * Bottom-sheet composer for generating images (/v1/images/generations) or
 * videos (/v1/videos* on a routstr-rs node). Automatically lists only models
 * advertising the matching capability (imageGeneration / videoGeneration) so
 * the user can pick the right model and its supported size / duration /
 * resolution / aspect ratio / audio options.
 */
export function MediaGeneratorModal({
  client,
  loadModels,
  onImageGenerated,
  onVideoGenerated,
  onClose,
}: {
  client: HermesChatClient;
  loadModels: () => Promise<HermesModelOptions>;
  onImageGenerated: (result: HermesGenerateImageResult) => void;
  onVideoGenerated: (result: HermesGenerateVideoResult) => void;
  onClose: () => void;
}) {
  const [mode, setMode] = useState<MediaMode>("image");
  const [options, setOptions] = useState<HermesModelOptions | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [selectedKey, setSelectedKey] = useState("");
  const [prompt, setPrompt] = useState("");

  // Image params
  const [size, setSize] = useState("1024x1024");
  const [quality, setQuality] = useState("");
  const [count, setCount] = useState(1);

  // Video params
  const [seconds, setSeconds] = useState(4);
  const [resolution, setResolution] = useState("720p");
  const [aspectRatio, setAspectRatio] = useState("16:9");
  const [audio, setAudio] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();
    loadModels()
      .then((payload) => setOptions(payload))
      .catch((cause: unknown) =>
        setLoadError(cause instanceof Error ? cause.message : String(cause)),
      );
  }, [loadModels]);

  const candidates = useMemo<CandidateModel[]>(() => {
    if (!options) return [];
    const list: CandidateModel[] = [];
    for (const provider of options.providers) {
      for (const model of provider.models) {
        const caps = provider.capabilities?.[model];
        const matches =
          mode === "image"
            ? Boolean(caps?.imageGeneration)
            : Boolean(caps?.videoGeneration);
        if (matches) {
          list.push({
            model,
            providerSlug: provider.slug,
            providerName: provider.name,
            caps,
          });
        }
      }
    }
    return list;
  }, [options, mode]);

  // Auto-select the first matching model when switching mode or loading options.
  useEffect(() => {
    const first = candidates[0];
    if (!first) {
      setSelectedKey("");
      return;
    }
    const stillValid = candidates.some(
      (c) => `${c.providerSlug}\u0000${c.model}` === selectedKey,
    );
    if (!stillValid) {
      setSelectedKey(`${first.providerSlug}\u0000${first.model}`);
    }
  }, [candidates, selectedKey]);

  const selected = useMemo<CandidateModel | null>(() => {
    if (!selectedKey) return candidates[0] ?? null;
    return (
      candidates.find(
        (c) => `${c.providerSlug}\u0000${c.model}` === selectedKey,
      ) ??
      candidates[0] ??
      null
    );
  }, [candidates, selectedKey]);

  // Sync defaults from the selected model's price book / capability card.
  useEffect(() => {
    if (!selected) return;
    if (mode === "image") {
      const img = selected.caps?.image;
      setSize(img?.defaultSize ?? img?.sizes?.[0] ?? "1024x1024");
      setQuality(img?.defaultQuality ?? img?.qualities?.[0] ?? "");
    } else {
      const vid = selected.caps?.video;
      setSeconds(vid?.durations?.[0] ?? 4);
      setResolution(vid?.resolutions?.[0] ?? "720p");
      setAspectRatio(vid?.aspectRatios?.[0] ?? "16:9");
      setAudio(vid?.audio === "always");
    }
  }, [selected, mode]);

  const handleSubmit = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      if (submitting || !selected || !prompt.trim()) return;
      setSubmitting(true);
      setSubmitError(null);
      try {
        if (mode === "image") {
          const result = await client.generateImage({
            prompt: prompt.trim(),
            model: selected.model,
            provider: selected.providerSlug,
            ...(size ? { size } : {}),
            ...(quality ? { quality } : {}),
            n: count,
          });
          onImageGenerated(result);
          onClose();
        } else {
          const vid = selected.caps?.video;
          const sendAudio =
            vid?.audio === "always"
              ? true
              : vid?.audio === "optional"
                ? audio
                : undefined;
          const result = await client.generateVideo({
            prompt: prompt.trim(),
            model: selected.model,
            provider: selected.providerSlug,
            seconds,
            ...(resolution ? { resolution } : {}),
            ...(aspectRatio ? { aspectRatio } : {}),
            ...(sendAudio !== undefined ? { audio: sendAudio } : {}),
          });
          onVideoGenerated(result);
          onClose();
        }
      } catch (cause) {
        setSubmitError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setSubmitting(false);
      }
    },
    [
      submitting,
      selected,
      prompt,
      mode,
      client,
      size,
      quality,
      count,
      seconds,
      resolution,
      aspectRatio,
      audio,
      onImageGenerated,
      onVideoGenerated,
      onClose,
    ],
  );

  const imgInfo = selected?.caps?.image;
  const vidInfo = selected?.caps?.video;

  return (
    <div className="modal-backdrop" onClick={submitting ? undefined : onClose}>
      <div
        className="modal-sheet media-generator"
        role="dialog"
        aria-label="Generate media"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-handle" />
        <div className="modal-header">
          <h2>Generate media</h2>
          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            disabled={submitting}
            aria-label="Close"
          >
            ×
          </button>
        </div>

        <div
          className="capability-filter-bar"
          role="tablist"
          aria-label="Media type"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === "image"}
            className={`capability-filter-tab${mode === "image" ? " active" : ""}`}
            disabled={submitting}
            onClick={() => {
              setMode("image");
              setSubmitError(null);
            }}
          >
            Image
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "video"}
            className={`capability-filter-tab${mode === "video" ? " active" : ""}`}
            disabled={submitting}
            onClick={() => {
              setMode("video");
              setSubmitError(null);
            }}
          >
            Video
          </button>
        </div>

        <div className="media-generator-body">
          {loadError ? (
            <div className="screen-error">{loadError}</div>
          ) : options === null ? (
            <Spinner />
          ) : candidates.length === 0 ? (
            <div className="empty-state">
              <p className="empty-title">
                No {mode} generation models available
              </p>
              <p className="empty-hint">
                {mode === "video"
                  ? "Configure a direct routstr-rs node (HERMES_ROUTSTR_NODE_URL + prepaid sk- HERMES_ROUTSTR_API_KEY) on the bridge to list and run video models."
                  : "Configure a Routstr or OpenAI-compatible provider with image models in Hermes config.yaml or HERMES_ROUTSTR_NODE_URL."}
              </p>
            </div>
          ) : (
            <form className="media-form" onSubmit={(e) => void handleSubmit(e)}>
              <label className="media-field">
                <span>Model</span>
                <select
                  value={selectedKey}
                  disabled={submitting}
                  onChange={(e) => setSelectedKey(e.target.value)}
                >
                  {candidates.map((c) => {
                    const key = `${c.providerSlug}\u0000${c.model}`;
                    return (
                      <option key={key} value={key}>
                        {c.model} ({c.providerName})
                      </option>
                    );
                  })}
                </select>
              </label>

              <label className="media-field">
                <span>Prompt</span>
                <textarea
                  rows={3}
                  placeholder={
                    mode === "image"
                      ? "Describe the image to generate…"
                      : "Describe the video scene to generate…"
                  }
                  value={prompt}
                  disabled={submitting}
                  onChange={(e) => setPrompt(e.target.value)}
                  required
                />
              </label>

              {mode === "image" ? (
                <div className="media-params-grid">
                  <label className="media-field">
                    <span>Size</span>
                    {imgInfo?.sizes && imgInfo.sizes.length > 0 ? (
                      <select
                        value={size}
                        disabled={submitting}
                        onChange={(e) => setSize(e.target.value)}
                      >
                        {imgInfo.sizes.map((s) => (
                          <option key={s} value={s}>
                            {s}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type="text"
                        value={size}
                        disabled={submitting}
                        onChange={(e) => setSize(e.target.value)}
                        placeholder="1024x1024"
                      />
                    )}
                  </label>
                  {imgInfo?.qualities && imgInfo.qualities.length > 0 ? (
                    <label className="media-field">
                      <span>Quality</span>
                      <select
                        value={quality}
                        disabled={submitting}
                        onChange={(e) => setQuality(e.target.value)}
                      >
                        {imgInfo.qualities.map((q) => (
                          <option key={q} value={q}>
                            {q}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                  <label className="media-field">
                    <span>Count</span>
                    <input
                      type="number"
                      min={1}
                      max={imgInfo?.maxImages ?? 4}
                      value={count}
                      disabled={submitting}
                      onChange={(e) =>
                        setCount(Math.max(1, Number(e.target.value) || 1))
                      }
                    />
                  </label>
                </div>
              ) : (
                <div className="media-params-grid">
                  <label className="media-field">
                    <span>Duration (s)</span>
                    {vidInfo?.durations && vidInfo.durations.length > 0 ? (
                      <select
                        value={seconds}
                        disabled={submitting}
                        onChange={(e) => setSeconds(Number(e.target.value))}
                      >
                        {vidInfo.durations.map((d) => (
                          <option key={d} value={d}>
                            {d}s
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type="number"
                        min={1}
                        max={30}
                        value={seconds}
                        disabled={submitting}
                        onChange={(e) =>
                          setSeconds(Math.max(1, Number(e.target.value) || 4))
                        }
                      />
                    )}
                  </label>
                  <label className="media-field">
                    <span>Resolution</span>
                    {vidInfo?.resolutions && vidInfo.resolutions.length > 0 ? (
                      <select
                        value={resolution}
                        disabled={submitting}
                        onChange={(e) => setResolution(e.target.value)}
                      >
                        {vidInfo.resolutions.map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type="text"
                        value={resolution}
                        disabled={submitting}
                        onChange={(e) => setResolution(e.target.value)}
                        placeholder="720p"
                      />
                    )}
                  </label>
                  {vidInfo?.aspectRatios && vidInfo.aspectRatios.length > 0 ? (
                    <label className="media-field">
                      <span>Aspect ratio</span>
                      <select
                        value={aspectRatio}
                        disabled={submitting}
                        onChange={(e) => setAspectRatio(e.target.value)}
                      >
                        {vidInfo.aspectRatios.map((ar) => (
                          <option key={ar} value={ar}>
                            {ar}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                  {vidInfo?.audio === "optional" ? (
                    <label className="media-field media-field--checkbox">
                      <input
                        type="checkbox"
                        checked={audio}
                        disabled={submitting}
                        onChange={(e) => setAudio(e.target.checked)}
                      />
                      <span>Include audio</span>
                    </label>
                  ) : null}
                </div>
              )}

              {submitError ? (
                <div className="model-picker-error">{submitError}</div>
              ) : null}

              <div className="media-form-actions">
                <button
                  type="submit"
                  className="button primary"
                  disabled={submitting || !prompt.trim()}
                >
                  {submitting
                    ? mode === "video"
                      ? "Generating video… (may take a few minutes)"
                      : "Generating image…"
                    : mode === "image"
                      ? "Generate image"
                      : "Generate video"}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
