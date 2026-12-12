import type { Availability, HarnessMeta, ModelMeta } from "~/protocol";
import { LEGACY_GROUP } from "~/protocol";

import { formatEffort } from "./efforts";

/**
 * One provider instance, flattened out of the harness list.
 *
 * The picker is keyed by instance, never by harness: two Codex accounts are
 * two entries with their own health and their own model lists. The driver
 * still travels along, because that is what selects the mark and the accent —
 * two accounts of one product should look like that product.
 */
export interface PickerInstance {
  id: string;
  driver: string;
  name: string;
  accent?: string;
  enabled: boolean;
  canLogin: boolean;
  availability: Availability;
  models: ModelMeta[];
}

/**
 * Flattens harnesses into the instance list the picker renders: exactly the
 * configured accounts. A driver with none yields no entry; there is no
 * built-in account to stand in for it.
 */
export function pickerInstances(harnesses: HarnessMeta[]): PickerInstance[] {
  const out: PickerInstance[] = [];
  for (const h of harnesses) {
    for (const inst of h.instances ?? []) {
      out.push({
        id: inst.id,
        driver: inst.driver || h.id,
        name: inst.displayName || h.name,
        accent: h.accent,
        enabled: inst.enabled !== false,
        canLogin: inst.canLogin === true,
        availability: inst.availability ?? h.availability,
        // An instance that has not reported its own catalogue yet shows the
        // harness's, which is the same list in the one-account case.
        models: inst.models?.length ? inst.models : h.models,
      });
    }
  }
  return out;
}

/** Whether signing in is what the account needs, going by the harness's own remedy. */
export function isSignedOut(instance: PickerInstance): boolean {
  return (
    instance.availability.state !== "ready" &&
    !!instance.availability.remedy?.some((r) => r.action === "login")
  );
}

/** Why an account cannot run, in a word or two for a list, or "" when it can. */
export function accountTrouble(instance: PickerInstance): string {
  if (instance.availability.state === "ready") return "";
  if (!instance.enabled) return "Disabled";
  return isSignedOut(instance) ? "Signed out" : "Unavailable";
}

/** The model a harness would pick for itself, and what the picker preselects. */
export function defaultModel(instance: PickerInstance | undefined): ModelMeta | undefined {
  if (!instance) return undefined;
  return instance.models.find((m) => m.default) ?? instance.models[0];
}

/**
 * Resolves a stored selection against the live list.
 *
 * A recorded model can outlive the catalogue that offered it — a harness
 * upgrade drops a name, or the list is still the fallback while the live one
 * loads. Rather than silently swapping in something else, an unknown id is
 * returned as a model of its own so the trigger keeps saying what the thread
 * is actually running.
 */
export function resolveModel(
  instance: PickerInstance | undefined,
  modelId: string,
): ModelMeta | undefined {
  if (!instance) return undefined;
  if (!modelId) return defaultModel(instance);
  const bare = stripContextTag(modelId);
  return (
    instance.models.find((m) => m.id === modelId) ??
    instance.models.find((m) => m.resolves === modelId) ??
    // The harness reports the concrete model it is running with the context
    // tag stripped ("claude-opus-5"), while a row resolves to the tagged form
    // ("claude-opus-5[1m]"). They are the same model, so match on the bare id
    // rather than falling through to a raw, unlabelled row.
    instance.models.find((m) => stripContextTag(m.resolves ?? "") === bare) ??
    instance.models.find((m) => stripContextTag(m.id) === bare) ?? { id: modelId, label: modelId }
  );
}

/**
 * Names the settings a thread switched to: the model, then its effort. An
 * empty effort reads "Auto" only for a model that has levels to choose from;
 * for one that has none it is not a setting.
 */
export function describeSettings(
  instance: PickerInstance | undefined,
  modelId: string,
  effort: string,
): string {
  const model = resolveModel(instance, modelId);
  const name = model?.label ?? modelId;
  if (!effort && !model?.efforts?.length) return name;
  return `${name} · ${formatEffort(effort)}`;
}

/** Drops a trailing context-window tag like "[1m]" from a model id. */
function stripContextTag(id: string): string {
  return id.replace(/\[[^\]]*\]$/, "");
}

/** Picks the instance a selection refers to, falling back to a usable one. */
export function resolveInstance(
  instances: PickerInstance[],
  instanceId: string,
  harnessId: string,
): PickerInstance | undefined {
  return (
    instances.find((i) => i.id === instanceId) ??
    // A thread created before instances existed records only its harness; an
    // account whose id is the driver's (the migrated first one) is its best
    // match, else any account of that driver.
    instances.find((i) => i.driver === harnessId && i.id === harnessId) ??
    instances.find((i) => i.driver === harnessId) ??
    instances.find((i) => i.availability?.state === "ready") ??
    instances[0]
  );
}

export function isLegacy(model: ModelMeta): boolean {
  return model.group === LEGACY_GROUP;
}

/**
 * Formats a context-window token count as a compact label ("1M", "200k"). It
 * is a fact of the model rather than a knob — Claude Code fixes the window per
 * model — so it is stated next to the model, never offered as a choice.
 */
export function formatContextWindow(tokens: number | undefined): string {
  if (!tokens || tokens <= 0) return "";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}
