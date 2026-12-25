import { PHOTO_CAP, type ExtractOptions } from "./api";

/** The subset of extraction options exposed in the UI. */
export type UiExtractOptions = Pick<
  ExtractOptions,
  "minStableSec" | "motionThreshold" | "maxFrames" | "sampleFps" | "crop" | "straighten" | "normalize" | "labelCrops"
>;

export const DEFAULT_UI_OPTIONS: UiExtractOptions = {
  minStableSec: 1.5,
  motionThreshold: 0.06,
  maxFrames: PHOTO_CAP.default,
  sampleFps: 4,
  crop: true,
  straighten: true,
  normalize: true,
  labelCrops: true,
};

export function pickUiOptions(o: Partial<ExtractOptions>): UiExtractOptions {
  return {
    minStableSec: o.minStableSec ?? DEFAULT_UI_OPTIONS.minStableSec,
    motionThreshold: o.motionThreshold ?? DEFAULT_UI_OPTIONS.motionThreshold,
    maxFrames: o.maxFrames ?? DEFAULT_UI_OPTIONS.maxFrames,
    sampleFps: o.sampleFps ?? DEFAULT_UI_OPTIONS.sampleFps,
    crop: o.crop ?? true,
    straighten: o.straighten ?? true,
    normalize: o.normalize ?? true,
    labelCrops: o.labelCrops ?? true,
  };
}

interface Props {
  value: UiExtractOptions;
  onChange: (next: UiExtractOptions) => void;
  /** Hide segmentation fields (per-item re-extract only re-picks photos). */
  photosOnly?: boolean;
}

export function ExtractOptionsFields({ value, onChange, photosOnly = false }: Props) {
  const set = <K extends keyof UiExtractOptions>(key: K, v: UiExtractOptions[K]) => onChange({ ...value, [key]: v });
  return (
    <div className="grid">
      {!photosOnly && (
        <>
          <label>
            Min still seconds
            <input type="number" step="0.1" min="0.2" value={value.minStableSec} onChange={(e) => set("minStableSec", Number(e.target.value))} />
          </label>
          <label>
            Motion threshold (0–1)
            <input type="number" step="0.005" min="0.005" max="1" value={value.motionThreshold} onChange={(e) => set("motionThreshold", Number(e.target.value))} />
          </label>
          <label>
            Sample fps
            <input type="number" step="0.5" min="0.5" max="30" value={value.sampleFps} onChange={(e) => set("sampleFps", Number(e.target.value))} />
          </label>
        </>
      )}
      <label title={`The sharpest N frames are kept per item, and an item never has more than N listing photos selected (merge, re-extract, selection, export and listing all respect it). 1–${PHOTO_CAP.max} (Vinted's limit is ${PHOTO_CAP.max}). Label crops don't count unless you select one as a photo.`}>
        Max photos per item
        <input
          type="number"
          min="1"
          max={PHOTO_CAP.max}
          step="1"
          value={value.maxFrames}
          onChange={(e) => set("maxFrames", Math.max(1, Math.min(PHOTO_CAP.max, Math.round(Number(e.target.value) || PHOTO_CAP.default))))}
        />
      </label>
      <label className="check" title="Detect the item on the plain table and crop to it with a margin">
        <input type="checkbox" checked={value.crop} onChange={(e) => set("crop", e.target.checked)} /> Auto-crop
      </label>
      <label className="check" title="Rotate slightly skewed items straight (max ±15°)">
        <input type="checkbox" checked={value.straighten} onChange={(e) => set("straighten", e.target.checked)} /> Straighten
      </label>
      <label className="check" title="Bounded exposure / white balance / contrast correction (never adds saturation)">
        <input type="checkbox" checked={value.normalize} onChange={(e) => set("normalize", e.target.checked)} /> Normalize lighting
      </label>
      <label className="check" title="Zoomed crops of labels / tags / barcodes, sent to the AI for brand & size">
        <input type="checkbox" checked={value.labelCrops} onChange={(e) => set("labelCrops", e.target.checked)} /> Label crops
      </label>
    </div>
  );
}
