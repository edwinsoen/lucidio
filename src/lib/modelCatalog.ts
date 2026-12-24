import type {
  AppState,
  CatalogValue,
  DurationCapability,
  GenerationControls,
  ModelCatalog,
  ModelCatalogCache,
  ModelCatalogEntry,
  OutputMode,
  ParameterDescriptor,
  TaskRule,
  VideoExtensionOptions
} from '../types';
import { MODEL_CATALOG_TTL_MS } from './data';

export type ParamPatch = Record<string, CatalogValue | undefined>;

const DEFAULT_RATIOS = ['16:9', '9:16', '1:1', '4:3', '21:9'];
const ADVANCED_PARAM_NAMES = [
  'service_tier',
  'omni_reference_task_type',
  'dynamic_range',
  'prompt_enhancement',
  'draft',
  'safety_tolerance',
  'watermark',
  'aigc_watermark',
  'frames',
  'output_format',
  'background',
  'optimize_prompt_options.mode',
  'priority',
  'negative_prompt',
  'enhance_prompt',
  'person_generation',
  'public_figure_threshold'
];
const EXCLUDED_PARAM_NAMES = new Set(['model', 'prompt', 'content', 'image', 'callback_url', 'execution_expires_after', 'safety_identifier']);
const PARAM_LABELS: Record<string, string> = {
  omni_reference_task_type: 'Reference task',
  aigc_watermark: 'AIGC watermark',
  public_figure_threshold: 'Public figure filter'
};
const DISPLAY_VALUE_LABELS: Record<string, string> = {
  sdr: 'SDR',
  hdr: 'HDR',
  turbo: 'Turbo',
  ultraquality: 'Ultra quality',
  disabled: 'Disabled',
  allow_adult: 'Allow adults',
  allow_all: 'Allow all',
  disallow: "Don't allow"
};

export function clamp(n: number, lo: number, hi: number) {
  return Math.min(Math.max(n, lo), hi);
}

function nearestNumber(target: number, values: number[]): number {
  let best = values[0];
  let bestDist = Math.abs(target - best);
  for (let i = 1; i < values.length; i += 1) {
    const dist = Math.abs(target - values[i]);
    if (dist < bestDist) {
      best = values[i];
      bestDist = dist;
    }
  }
  return best;
}

export function isCacheFresh(cache: ModelCatalogCache, now = Date.now()) {
  const cachedAt = Date.parse(cache.cachedAt);
  return Number.isFinite(cachedAt) && now - cachedAt <= MODEL_CATALOG_TTL_MS;
}

export function modelsForMode(catalog: ModelCatalog | null, mode: OutputMode): ModelCatalogEntry[] {
  return catalog?.models.filter((model) => model.modality === mode) ?? [];
}

export function modelById(catalog: ModelCatalog | null, id: string): ModelCatalogEntry | null {
  return catalog?.models.find((model) => model.id === id) ?? null;
}

export function firstModel(catalog: ModelCatalog | null, mode?: OutputMode): ModelCatalogEntry | null {
  if (!catalog?.models.length) return null;
  return mode ? modelsForMode(catalog, mode)[0] ?? catalog.models[0] : catalog.models[0];
}

export function modeLabel(mode: OutputMode) {
  return mode === 'video' ? 'Video' : 'Image';
}

export function modelName(catalog: ModelCatalog | null, id: string): string {
  return modelById(catalog, id)?.displayName ?? (id ? 'Unknown model' : 'No model');
}

export function parameter(model: ModelCatalogEntry | null, name: string): ParameterDescriptor | null {
  return model?.parameters.find((param) => param.name === name) ?? null;
}

export function hasParameter(model: ModelCatalogEntry | null, name: string): boolean {
  return Boolean(parameter(model, name));
}

export function taskParameter(model: ModelCatalogEntry | null): ParameterDescriptor | null {
  return parameter(model, 'task');
}

export function activeTaskForControls(
  model: ModelCatalogEntry | null | undefined,
  ctl: Pick<GenerationControls, 'mode' | 'params'>
): string | undefined {
  if (!model || ctl.mode !== 'video') return undefined;
  const taskParam = taskParameter(model);
  if (!taskParam) return undefined;
  const raw = ctl.params.task ?? taskParam.default ?? taskParam.enum?.[0];
  return typeof raw === 'string' ? raw : undefined;
}

export function activeTaskRule(
  model: ModelCatalogEntry | null | undefined,
  ctl: Pick<GenerationControls, 'mode' | 'params'>
): TaskRule | null {
  const task = activeTaskForControls(model, ctl);
  if (!task) return null;
  return model?.capabilities.taskRules?.[task] ?? null;
}

export function effectiveDurationSpec(
  model: ModelCatalogEntry | null | undefined,
  ctl: Pick<GenerationControls, 'mode' | 'params'>
): DurationCapability | undefined {
  if (!model || model.modality !== 'video') return undefined;
  const rule = activeTaskRule(model, ctl);
  if (rule?.omitParameters?.includes('duration')) return undefined;
  if (rule?.durationSeconds) {
    return {
      minimum: rule.durationSeconds.minimum,
      maximum: rule.durationSeconds.maximum
    };
  }
  return model.capabilities.durationSeconds;
}

export function supportsVideoExtension(model: ModelCatalogEntry | null | undefined): boolean {
  if (!model || model.modality !== 'video') return false;
  if (!model.capabilities.tasks.includes('video-extension')) return false;
  return Boolean(taskParameter(model)?.enum?.includes('extend'));
}

export function supportsAudioReference(model: ModelCatalogEntry | null | undefined): boolean {
  if (!model || model.modality !== 'video') return false;
  return Boolean(
    model.capabilities.referenceIntents?.includes('audio_reference')
    || model.capabilities.tasks.includes('audio-reference')
  );
}

function normalizeExtensionOptions(
  model: ModelCatalogEntry,
  value?: Partial<VideoExtensionOptions>
): VideoExtensionOptions {
  const extSpec = model.capabilities.extensionInput;
  const defaultMode = extSpec?.defaultSourceMode ?? 'tail_5s';
  const sourceMode = value?.sourceMode === 'full_video' || value?.sourceMode === 'tail_5s'
    ? value.sourceMode
    : defaultMode;
  const supportsSourceAudio = Boolean(extSpec?.supportsSourceAudioExtraction);
  const includeSourceAudio = sourceMode === 'tail_5s' && supportsSourceAudio
    ? (value?.includeSourceAudio !== undefined ? Boolean(value.includeSourceAudio) : true)
    : false;
  return { sourceMode, includeSourceAudio };
}

export function resolveExtensionOptions(
  model: ModelCatalogEntry | null | undefined,
  ctl: Pick<GenerationControls, 'mode' | 'params' | 'extension'>
): VideoExtensionOptions | undefined {
  if (!model || ctl.mode !== 'video' || !supportsVideoExtension(model)) return undefined;
  const activeTask = activeTaskForControls(model, ctl);
  if (activeTask !== 'extend') return undefined;
  return normalizeExtensionOptions(model, ctl.extension);
}

export function effectiveIncludeSourceAudio(
  model: ModelCatalogEntry | null | undefined,
  ctl: Pick<GenerationControls, 'mode' | 'params' | 'extension'>
): boolean {
  return Boolean(resolveExtensionOptions(model, ctl)?.includeSourceAudio);
}

export function supportsSeed(model: ModelCatalogEntry | null): boolean {
  return hasParameter(model, 'seed');
}

export function supportsGuidance(model: ModelCatalogEntry | null): boolean {
  return hasParameter(model, 'guidance') || hasParameter(model, 'cfg_scale');
}

export function supportsCamera(model: ModelCatalogEntry | null): boolean {
  return hasParameter(model, 'camera_fixed');
}

export function supportsAudio(model: ModelCatalogEntry | null): boolean {
  return Boolean(model?.capabilities.audio || hasParameter(model, 'generate_audio'));
}

export function supportsAudioToggle(model: ModelCatalogEntry | null): boolean {
  return hasParameter(model, 'generate_audio');
}

export function supportsLocalReferenceUpload(model: ModelCatalogEntry | null | undefined): boolean {
  return Boolean(model && model.provider === 'byteplus' && model.family === 'seedream' && model.id.includes('seedream-5-'));
}

export function advancedParameters(model: ModelCatalogEntry | null): ParameterDescriptor[] {
  if (!model) return [];
  return ADVANCED_PARAM_NAMES.map((name) => parameter(model, name)).filter((param): param is ParameterDescriptor => param !== null && !EXCLUDED_PARAM_NAMES.has(param.name));
}

export function catalogValueKey(value: CatalogValue) {
  return JSON.stringify(value);
}

export function parameterLabel(name: string): string {
  const leaf = name.split('.').pop() ?? name;
  if (PARAM_LABELS[leaf]) return PARAM_LABELS[leaf];
  const words = leaf.replace(/_/g, ' ');
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : words;
}

export function displayCatalogValue(value: CatalogValue): string {
  if (typeof value === 'boolean') return value ? 'On' : 'Off';
  if (value === null) return 'null';
  if (Array.isArray(value)) return value.map(displayCatalogValue).join(', ');
  if (typeof value === 'object') return JSON.stringify(value);
  if (typeof value === 'string' && DISPLAY_VALUE_LABELS[value]) return DISPLAY_VALUE_LABELS[value];
  return String(value);
}

function defaultParamValue(param: ParameterDescriptor): CatalogValue | undefined {
  if (param.default !== undefined) return param.default;
  if (param.enum?.length) return param.enum[0];
  if (param.type === 'boolean') return false;
  if (param.type === 'integer' || param.type === 'number') return param.minimum ?? 0;
  return undefined;
}

function normalizeParamValue(param: ParameterDescriptor, value: CatalogValue | undefined): CatalogValue | undefined {
  const fallback = defaultParamValue(param);
  if (value === undefined) return fallback;
  if (param.enum?.length) {
    const allowed = new Set(param.enum.map(catalogValueKey));
    return allowed.has(catalogValueKey(value)) ? value : fallback;
  }
  if (param.type === 'boolean') return typeof value === 'boolean' ? value : fallback;
  if (param.type === 'integer' || param.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    const clamped = clamp(value, param.minimum ?? Number.NEGATIVE_INFINITY, param.maximum ?? Number.POSITIVE_INFINITY);
    return param.type === 'integer' ? Math.round(clamped) : clamped;
  }
  if (param.type === 'string') return typeof value === 'string' ? value : fallback;
  return value;
}

function normalizeParams(model: ModelCatalogEntry | null, params: Record<string, CatalogValue> | undefined, patch?: ParamPatch): Record<string, CatalogValue> {
  const next: Record<string, CatalogValue> = {};
  const promoted = [taskParameter(model), parameter(model, 'quality')].filter((item): item is ParameterDescriptor => item !== null);
  const managed = [...promoted, ...advancedParameters(model)];
  for (const param of managed) {
    const patched = patch && Object.prototype.hasOwnProperty.call(patch, param.name);
    const normalized = normalizeParamValue(param, patched ? patch[param.name] : params?.[param.name]);
    if (normalized !== undefined) next[param.name] = normalized;
  }
  return next;
}

function preferredOption(options: string[] | undefined, current: string, fallback?: string): string {
  if (!options?.length) return current || '';
  if (options.includes(current)) return current;
  if (fallback && options.includes(fallback)) return fallback;
  return options[0];
}

function normalizeDurationValue(
  spec: DurationCapability,
  current: number,
  defaultValue: number | undefined,
  preferDefault: boolean
): number {
  if (spec.intelligent !== undefined && current === spec.intelligent) return current;
  if (spec.values?.length) {
    if (spec.values.includes(current)) return current;
    if (preferDefault && defaultValue !== undefined && spec.values.includes(defaultValue)) return defaultValue;
    return nearestNumber(current, spec.values);
  }
  if (current < spec.minimum || current > spec.maximum) {
    if (preferDefault && defaultValue !== undefined && defaultValue >= spec.minimum && defaultValue <= spec.maximum) {
      return defaultValue;
    }
    return clamp(current, spec.minimum, spec.maximum);
  }
  return current;
}

export function normalizeControls(catalog: ModelCatalog | null, ctl: GenerationControls, patch: Partial<GenerationControls> & { params?: ParamPatch } = {}): GenerationControls {
  const next = { ...ctl, ...patch, params: { ...(ctl.params ?? {}), ...(patch.params ?? {}) } };
  if (!catalog?.models.length) return next;

  const requestedMode = patch.mode ?? next.mode;
  let model = patch.modelId ? modelById(catalog, patch.modelId) : modelById(catalog, next.modelId);
  if (!model || (patch.mode && model.modality !== requestedMode)) model = firstModel(catalog, requestedMode);
  if (!model) return next;

  const changedModel = model.id !== ctl.modelId;
  const resolutionDefault = parameter(model, 'resolution')?.default;
  const ratioDefault = parameter(model, 'ratio')?.default;
  const audioDefault = parameter(model, 'generate_audio')?.default;
  const durationDefault = parameter(model, 'duration')?.default;

  next.modelId = model.id;
  next.mode = model.modality;
  next.ratio = preferredOption(model.capabilities.aspectRatios ?? DEFAULT_RATIOS, next.ratio, typeof ratioDefault === 'string' ? ratioDefault : model.modality === 'video' ? '16:9' : '1:1');
  next.res = preferredOption(model.capabilities.resolutions, next.res, typeof resolutionDefault === 'string' ? resolutionDefault : model.modality === 'video' ? '720p' : '2K');
  next.params = normalizeParams(model, ctl.params, patch.params);

  if (model.modality === 'video') {
    const prevTask = activeTaskForControls(model, ctl);
    const nextTask = activeTaskForControls(model, next);
    const changedTask = !changedModel && prevTask !== nextTask;
    const taskRule = activeTaskRule(model, next);
    const durationSpec = effectiveDurationSpec(model, next);
    if (durationSpec) {
      const effectiveDefault = taskRule?.durationSeconds?.default ?? (typeof durationDefault === 'number' ? durationDefault : undefined);
      if (changedTask && taskRule?.durationSeconds?.default !== undefined && patch.length === undefined) {
        next.length = taskRule.durationSeconds.default;
      } else {
        next.length = normalizeDurationValue(durationSpec, next.length, effectiveDefault, changedModel || changedTask);
      }
    }
    const fps = model.capabilities.frameRates ?? [24];
    if (!fps.includes(next.fps)) next.fps = fps[0] ?? 24;
    if (supportsCamera(model)) next.camera = changedModel ? true : next.camera;
    else next.camera = false;
    if (supportsAudio(model)) {
      next.audio = supportsAudioToggle(model)
        ? (changedModel ? (typeof audioDefault === 'boolean' ? audioDefault : true) : next.audio)
        : true;
    } else {
      next.audio = false;
    }
    next.extension = supportsVideoExtension(model)
      ? normalizeExtensionOptions(model, changedModel ? patch.extension : (patch.extension ?? ctl.extension))
      : undefined;
  } else {
    next.camera = false;
    next.audio = false;
    next.extension = undefined;
  }

  if (!supportsSeed(model)) next.seed = '';
  if (!supportsGuidance(model)) next.guidance = 7;

  // Model-specific parameter couplings
  const resolutions = model.capabilities.resolutions ?? [];
  if (next.params.draft === true) {
    if (model.provider === 'openrouter' && patch.res !== undefined && patch.res !== '720p' && patch.params?.draft !== true) {
      next.params.draft = false;
    } else if (resolutions.includes('480p')) {
      next.res = '480p';
    } else if (resolutions.includes('720p')) {
      next.res = '720p';
    }
  }
  if (next.params.dynamic_range === 'hdr') {
    if (patch.params?.dynamic_range === 'hdr' && resolutions.includes('4K')) {
      next.res = '4K';
    } else if (next.res !== '4K') {
      next.params.dynamic_range = 'sdr';
    }
  }
  if (next.params.omni_reference_task_type === 'edit' && model.capabilities.durationSeconds?.intelligent !== undefined) {
    next.length = model.capabilities.durationSeconds.intelligent;
  }
  if (model.id === 'heygen/heygen-video-1') {
    const highRes = next.res === '1080p' || next.res === '2K';
    if (highRes && next.ratio !== '16:9' && next.ratio !== '9:16') {
      if (patch.ratio !== undefined && patch.res === undefined) next.res = '768p';
      else next.ratio = '16:9';
    }
    const enhancement = next.params.prompt_enhancement;
    if ((enhancement === 'ultraquality' || enhancement === 'disabled') && next.length > 15) {
      if (patch.length !== undefined && patch.params?.prompt_enhancement === undefined) {
        next.params.prompt_enhancement = 'quality';
      } else {
        next.length = 15;
      }
    }
  }
  if (next.params.background === 'transparent' && (model.capabilities.outputFormats ?? []).includes('png')) next.params.output_format = 'png';
  return next;
}

export function normalizeStateForCatalog(state: AppState, catalog: ModelCatalog | null): AppState {
  const ctl = normalizeControls(catalog, state.ctl);
  const projects = state.projects.map((project) => ({
    ...project,
    scenes: project.scenes.map((scene) => ({
      ...scene,
      ctl: scene.id === state.activeSceneId && project.id === state.activeProjectId
        ? ctl
        : scene.ctl
          ? normalizeControls(catalog, scene.ctl)
          : undefined
    }))
  }));
  return { ...state, ctl, projects };
}
