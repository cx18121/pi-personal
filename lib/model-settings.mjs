import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** @typedef {Record<string, string>} SubagentSlots */
/** @typedef {{ disabledProviders?: string[], helpers?: string[], overrides?: Partial<Record<'corrections' | 'memory' | 'answer' | 'title' | 'review' | 'implementation', string[]>>, subagents?: Record<string, SubagentSlots> }} ModelPolicy */

export const modelSettingKeys = [
  "defaultProvider", "defaultModel", "defaultThinkingLevel", "modelThinkingLevels", "enabledModels", "cxModels",
];
export const defaultSubagentSlots = ["default", "explorer", "researcher", "reviewer", "implementation"];
const tasks = new Set(["corrections", "memory", "answer", "title", "review", "implementation"]);
const modelIdPattern = /^[^/\s]+\/[^\s]+$/;
const slotPattern = /^[a-z0-9][a-z0-9_-]*$/i;
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isModelChoice = (value) => typeof value === "string" && (value === "session" || modelIdPattern.test(value));

/** @param {unknown} value @returns {ModelPolicy} */
export function parseModelPolicy(value) {
  if (value === undefined) return {};
  if (!object(value)) throw new Error("cxModels must be an object.");
  for (const key of Object.keys(value)) {
    if (!["disabledProviders", "helpers", "overrides", "subagents"].includes(key)) throw new Error(`Unknown cxModels setting: ${key}`);
  }
  const list = (items, label, models) => {
    if (!Array.isArray(items) || (models && items.length === 0) || items.some((item) =>
      typeof item !== "string" || !item.trim()
      || (models && !isModelChoice(item))
      || (!models && /[\s/]/.test(item)))) {
      throw new Error(`${label} must be ${models ? "a nonempty ordered list of session or provider/model IDs" : "a list of provider names"}.`);
    }
    return [...new Set(items)];
  };
  /** @type {ModelPolicy} */
  const result = {};
  if (value.disabledProviders !== undefined) result.disabledProviders = list(value.disabledProviders, "cxModels.disabledProviders", false);
  if (value.helpers !== undefined) result.helpers = list(value.helpers, "cxModels.helpers", true);
  if (value.overrides !== undefined) {
    if (!object(value.overrides)) throw new Error("cxModels.overrides must be an object.");
    result.overrides = {};
    for (const [task, items] of Object.entries(value.overrides)) {
      if (!tasks.has(task)) throw new Error(`Unknown cxModels override: ${task}`);
      result.overrides[/** @type {keyof NonNullable<ModelPolicy["overrides"]>} */ (task)] = list(items, `cxModels.overrides.${task}`, true);
    }
  }
  if (value.subagents !== undefined) {
    if (!object(value.subagents)) throw new Error("cxModels.subagents must be an object.");
    result.subagents = {};
    for (const [parentKey, slots] of Object.entries(value.subagents)) {
      if (parentKey !== "default" && !modelIdPattern.test(parentKey)) {
        throw new Error(`cxModels.subagents key "${parentKey}" must be "default" or a provider/model ID.`);
      }
      if (!object(slots)) throw new Error(`cxModels.subagents["${parentKey}"] must be an object.`);
      /** @type {SubagentSlots} */
      const parsedSlots = {};
      for (const [slot, choice] of Object.entries(slots)) {
        if (!slotPattern.test(slot)) throw new Error(`Invalid subagent slot name: ${slot}`);
        if (!isModelChoice(choice)) {
          throw new Error(`cxModels.subagents["${parentKey}"].${slot} must be "session" or a provider/model ID.`);
        }
        parsedSlots[slot] = choice;
      }
      if (Object.keys(parsedSlots).length > 0) result.subagents[parentKey] = parsedSlots;
    }
  }
  return result;
}

/** @param {string} file @returns {ModelPolicy} */
export function readModelPolicy(file) {
  let text;
  try { text = readFileSync(file, "utf8"); }
  catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return {};
    throw error;
  }
  return parseModelPolicy(JSON.parse(text).cxModels);
}

/**
 * Atomically updates cxModels.subagents[parentKey] in settings.json.
 * Pass null/undefined for a slot value to remove that slot.
 * @param {string} file
 * @param {string} parentKey
 * @param {Record<string, string | null | undefined>} updates
 * @returns {ModelPolicy}
 */
export function updateSubagentSettings(file, parentKey, updates) {
  if (parentKey !== "default" && !modelIdPattern.test(parentKey)) {
    throw new Error(`Invalid parent model key: ${parentKey}`);
  }
  let settings = {};
  try {
    settings = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
  }
  if (!object(settings)) throw new Error("settings.json must contain a JSON object.");
  const cxModels = object(settings.cxModels) ? structuredClone(settings.cxModels) : {};
  const subagents = object(cxModels.subagents) ? structuredClone(cxModels.subagents) : {};
  const pair = object(subagents[parentKey]) ? { ...subagents[parentKey] } : {};
  for (const [slot, value] of Object.entries(updates)) {
    if (!slotPattern.test(slot)) throw new Error(`Invalid subagent slot name: ${slot}`);
    if (value === undefined || value === null || value === "") {
      delete pair[slot];
    } else {
      if (!isModelChoice(value)) throw new Error(`Invalid model choice for ${slot}: ${value}`);
      pair[slot] = value;
    }
  }
  if (Object.keys(pair).length > 0) subagents[parentKey] = pair;
  else delete subagents[parentKey];
  if (Object.keys(subagents).length > 0) cxModels.subagents = subagents;
  else delete cxModels.subagents;

  const validated = parseModelPolicy(cxModels);
  settings.cxModels = cxModels;
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  renameSync(temp, file);
  return validated;
}
