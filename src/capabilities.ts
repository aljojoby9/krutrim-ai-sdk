import { MEASURED_CAPABILITIES } from './capabilities.generated';
import { resolveModelId } from './models';

/**
 * What the live probe observed for one feature:
 * - `yes`      — works
 * - `no`       — answered, but the result was wrong or empty
 * - `ignored`  — request accepted, parameter silently ignored
 * - `rejected` — request refused with a 4xx
 */
export type CapabilityVerdict = 'yes' | 'no' | 'ignored' | 'rejected';

export type ModelCapabilities = {
  chat?: CapabilityVerdict;
  stream?: CapabilityVerdict;
  streamUsage?: CapabilityVerdict;
  usageInStreamByDefault?: 'yes' | 'no';
  tools?: CapabilityVerdict;
  toolChoiceRequired?: CapabilityVerdict;
  toolChoiceNamed?: CapabilityVerdict;
  streamTools?: CapabilityVerdict;
  jsonSchema?: CapabilityVerdict;
  jsonSchemaStream?: CapabilityVerdict;
  jsonObject?: CapabilityVerdict;
  reasoningEffort?: CapabilityVerdict;
  /** Where reasoning text appears in responses. */
  reasoningFormat?:
    | 'reasoning_content'
    | 'reasoning'
    | 'think-tags'
    | 'think-tags-implicit'
    | 'none';
  vision?: CapabilityVerdict;
};

export type MeasuredCapabilities = {
  /** ISO time of the authenticated probe, or `null` if none has run. */
  probedAt: string | null;
  /** IDs returned by `GET /v1/models` at probe time, if the endpoint works. */
  listedModelIds: string[] | null;
  models: Record<string, Record<string, string>>;
};

/**
 * Capabilities measured against the live Krutrim API for a model.
 *
 * Returns `undefined` when the model was never probed. Every field is
 * optional: a missing field means "not measured", never "unsupported".
 *
 * @example
 * ```ts
 * const caps = getModelCapabilities('Krutrim-2');
 * if (caps?.jsonSchema === 'yes') { ... }
 * ```
 */
export function getModelCapabilities(
  modelId: string,
): ModelCapabilities | undefined {
  const resolved = resolveModelId(modelId);
  return (MEASURED_CAPABILITIES.models[resolved] ??
    MEASURED_CAPABILITIES.models[modelId]) as ModelCapabilities | undefined;
}

/** When the bundled capability matrix was measured (`null` = never). */
export const CAPABILITIES_PROBED_AT = MEASURED_CAPABILITIES.probedAt;

/** True when a feature was measured as working. */
export function supports(
  caps: ModelCapabilities | undefined,
  feature: Exclude<keyof ModelCapabilities, 'reasoningFormat' | 'usageInStreamByDefault'>,
): boolean | undefined {
  const v = caps?.[feature];
  if (v == null) return undefined;
  return v === 'yes';
}
