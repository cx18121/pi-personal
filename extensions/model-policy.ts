import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { completeSimple } from "@earendil-works/pi-ai/compat";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { ModelPolicy } from "../lib/model-settings.mjs";

const HEALTHY_RECHECK_MS = 12 * 60 * 60 * 1000;
const FAILED_RECHECK_MS = 60 * 60 * 1000;
type CheckCache = Record<string, { ok: boolean; at: number }>;

const HARD_OUTAGE_PATTERNS: Array<[RegExp, string]> = [
  [/reached your specified api usage limits|usage limit|insufficient_quota|exceeded your current quota|credit balance is too low|billing/i, "quota or billing limit exceeded"],
  [/invalid_api_key|authentication_error|invalid x-api-key|\b401\b.*(?:unauthorized|invalid|auth)/i, "authentication failed"],
];

/** Returns a short outage reason for hard quota/billing/auth failures, or undefined for transient errors. */
export function detectProviderOutage(errorText: string | undefined): string | undefined {
  if (!errorText) return undefined;
  for (const [pattern, label] of HARD_OUTAGE_PATTERNS) {
    if (pattern.test(errorText)) return label;
  }
  return undefined;
}

/**
 * Child agents fail late when a provider's credentials are missing or invalid:
 * the parent pays for a spawn and waits for the error. Probe each enabled
 * provider with one tiny request, at most twice a day while it stays healthy
 * and at most hourly while it fails, so a failure warns once per hour.
 */
export async function checkProviders(
  ctx: ExtensionContext,
  policy: ModelPolicy,
  cacheFile = join(getAgentDir(), "cache", "provider-check.json"),
  request: typeof completeSimple = completeSimple,
  onOutage?: (provider: string, reason: string) => void,
) {
  let cache: CheckCache = {};
  try { cache = JSON.parse(readFileSync(cacheFile, "utf8")); } catch { /* first run */ }
  const cheapest = new Map<string, ExtensionContext["scopedModels"][number]["model"]>();
  for (const { model } of ctx.scopedModels) {
    if (policy.disabledProviders?.includes(model.provider)) continue;
    const current = cheapest.get(model.provider);
    if (!current || model.cost.input < current.cost.input) cheapest.set(model.provider, model);
  }
  const now = Date.now();
  await Promise.all([...cheapest].map(async ([provider, model]) => {
    const last = cache[provider];
    if (last && now - last.at < (last.ok ? HEALTHY_RECHECK_MS : FAILED_RECHECK_MS)) return;
    let failure: string | undefined;
    try {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (!auth.ok) failure = auth.error;
      else {
        const response = await request(auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model, {
          messages: [{ role: "user", content: [{ type: "text", text: "Reply with ok." }], timestamp: now }],
        }, { apiKey: auth.apiKey, headers: auth.headers, env: auth.env, signal: AbortSignal.timeout(30_000), reasoning: "low", maxTokens: 200 });
        if (response.stopReason === "error") failure = response.errorMessage ?? "request failed";
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    cache[provider] = { ok: !failure, at: now };
    if (failure) {
      const outage = detectProviderOutage(failure);
      if (outage) onOutage?.(provider, outage);
      ctx.ui.notify(`${provider} is unavailable for agents: ${failure.slice(0, 160)}. Run /login, or remove its models from enabledModels.`, "warning");
    }
  }));
  mkdirSync(dirname(cacheFile), { recursive: true });
  writeFileSync(cacheFile, `${JSON.stringify(cache, null, 2)}\n`);
}

const entryType = "cx-child-provider";
const overrideEntryType = "cx-subagent-overrides";
const taskKey = (name: string) => name.replace(/^\/+/, "");
const slotPattern = /^[a-z0-9][a-z0-9_-]*$/i;
const modelIdPattern = /^[^/\s]+\/[^\s]+$/;
const DEFAULT_SUBAGENT_SLOTS = ["default", "explorer", "researcher", "reviewer", "implementation"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isModelChoice = (value: unknown): value is string =>
  typeof value === "string" && (value === "session" || modelIdPattern.test(value));

const readPolicyFile = (file: string): ModelPolicy => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return {};
    throw error;
  }
  if (!isRecord(parsed) || parsed.cxModels === undefined) return {};
  const raw = parsed.cxModels;
  if (!isRecord(raw)) throw new Error("cxModels must be an object.");
  const result: ModelPolicy = {};
  if (Array.isArray(raw.disabledProviders)) {
    result.disabledProviders = [...new Set(raw.disabledProviders.filter((p): p is string => typeof p === "string" && p.trim().length > 0))];
  }
  if (Array.isArray(raw.helpers)) {
    result.helpers = [...new Set(raw.helpers.filter(isModelChoice))];
  }
  if (isRecord(raw.overrides)) {
    const overrides: NonNullable<ModelPolicy["overrides"]> = {};
    for (const key of ["corrections", "memory", "answer", "title", "review", "implementation"] as const) {
      const items = raw.overrides[key];
      if (Array.isArray(items)) overrides[key] = [...new Set(items.filter(isModelChoice))];
    }
    if (Object.keys(overrides).length > 0) result.overrides = overrides;
  }
  if (isRecord(raw.subagents)) {
    const subagents: Record<string, Record<string, string>> = {};
    for (const [parentKey, slots] of Object.entries(raw.subagents)) {
      if ((parentKey !== "default" && !modelIdPattern.test(parentKey)) || !isRecord(slots)) continue;
      const pair: Record<string, string> = {};
      for (const [slot, choice] of Object.entries(slots)) {
        if (slotPattern.test(slot) && isModelChoice(choice)) pair[slot] = choice;
      }
      if (Object.keys(pair).length > 0) subagents[parentKey] = pair;
    }
    if (Object.keys(subagents).length > 0) result.subagents = subagents;
  }
  return result;
};

const saveSubagentSettings = (file: string, parentKey: string, updates: Record<string, string | null | undefined>) => {
  if (parentKey !== "default" && !modelIdPattern.test(parentKey)) {
    throw new Error(`Invalid parent model key: ${parentKey}`);
  }
  let settings: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (isRecord(parsed)) settings = parsed;
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
  }
  const cxModels = isRecord(settings.cxModels) ? structuredClone(settings.cxModels) : {};
  const subagents = isRecord(cxModels.subagents) ? structuredClone(cxModels.subagents) : {};
  const pair = isRecord(subagents[parentKey]) ? { ...subagents[parentKey] } : {};
  for (const [slot, value] of Object.entries(updates)) {
    if (!slotPattern.test(slot)) throw new Error(`Invalid subagent slot name: ${slot}`);
    if (value === undefined || value === null || value === "") delete pair[slot];
    else pair[slot] = value;
  }
  if (Object.keys(pair).length > 0) subagents[parentKey] = pair;
  else delete subagents[parentKey];
  if (Object.keys(subagents).length > 0) cxModels.subagents = subagents;
  else delete cxModels.subagents;
  settings.cxModels = cxModels;
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  renameSync(temp, file);
};

type SubagentSource = "session-override" | "pair" | "fallback" | "default-slot" | "role-override" | "inherit";
interface ResolvedSubagent {
  choice: string;
  effective: string | undefined;
  source: SubagentSource;
  explicit: boolean;
}

const modelIdOf = (model: { provider?: string; id?: string } | undefined) =>
  model?.provider && model?.id ? `${model.provider}/${model.id}` : undefined;

const providerOf = (modelId: string | undefined) =>
  modelId && modelId.includes("/") ? modelId.split("/")[0] : undefined;

const listAgentTemplates = (agentsDir = join(getAgentDir(), "pi-codex-subagents", "agents")): string[] => {
  try {
    return readdirSync(agentsDir)
      .filter((name) => name.endsWith(".md"))
      .map((name) => name.slice(0, -3))
      .filter((name) => slotPattern.test(name));
  } catch {
    return [];
  }
};

export function resolveSubagentSlot(
  slot: string,
  parentId: string | undefined,
  policy: ModelPolicy,
  sessionOverrides: ReadonlyMap<string, string>,
  availableScopedIds: readonly string[],
  disabledProviders: readonly string[],
): ResolvedSubagent {
  const toEffective = (choice: string) => (choice === "session" ? parentId : choice);
  const pair = parentId ? policy.subagents?.[parentId] : undefined;
  const fallback = policy.subagents?.default;

  const sessionChoice = sessionOverrides.get(slot);
  if (sessionChoice) {
    return { choice: sessionChoice, effective: toEffective(sessionChoice), source: "session-override", explicit: true };
  }
  if (pair?.[slot]) {
    return { choice: pair[slot], effective: toEffective(pair[slot]), source: "pair", explicit: true };
  }
  if (fallback?.[slot]) {
    return { choice: fallback[slot], effective: toEffective(fallback[slot]), source: "fallback", explicit: true };
  }

  if (slot !== "default") {
    const defaultChoice = sessionOverrides.get("default") ?? pair?.default ?? fallback?.default;
    if (defaultChoice) {
      return { choice: defaultChoice, effective: toEffective(defaultChoice), source: "default-slot", explicit: true };
    }
  }

  const roleKey = slot === "reviewer" ? "review" : slot === "implementation" ? "implementation" : undefined;
  const roleCandidates = roleKey ? policy.overrides?.[roleKey] : undefined;
  if (roleCandidates?.length) {
    const parentProvider = providerOf(parentId);
    const permitted = roleCandidates
      .map((choice) => ({ choice, effective: toEffective(choice) }))
      .filter(({ choice, effective }) => {
        const provider = providerOf(effective);
        if (!provider || disabledProviders.includes(provider)) return false;
        return choice === "session" || availableScopedIds.includes(choice);
      });
    const preferred = slot === "reviewer" && parentProvider
      ? permitted.find(({ effective }) => providerOf(effective) !== parentProvider) ?? permitted[0]
      : permitted[0];
    if (preferred) {
      return { choice: preferred.choice, effective: preferred.effective, source: "role-override", explicit: false };
    }
  }

  return { choice: "session", effective: parentId, source: "inherit", explicit: false };
}

const sourceTag: Record<SubagentSource, string> = {
  "session-override": "session override",
  pair: "saved pair",
  fallback: "saved fallback",
  "default-slot": "via default",
  "role-override": "role override",
  inherit: "inherit",
};

const formatResolved = (resolved: ResolvedSubagent) =>
  resolved.choice === "session"
    ? (resolved.effective ? `session (${resolved.effective})` : "session")
    : resolved.choice;

const textFromContent = (content: unknown): string =>
  typeof content === "string" ? content
    : Array.isArray(content)
      ? content.map((part) => (part && typeof part === "object" && "text" in part && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")).join("\n")
      : "";

export default function (
  pi: ExtensionAPI,
  readPolicy?: () => ModelPolicy,
  probe: (ctx: ExtensionContext, policy: ModelPolicy, onOutage?: (provider: string, reason: string) => void) => Promise<void> =
    (ctx, policy, onOutage) => checkProviders(ctx, policy, undefined, undefined, onOutage),
  settingsFile = join(getAgentDir(), "settings.json"),
) {
  const loadPolicy = readPolicy ?? (() => readPolicyFile(settingsFile));
  const children = new Map<string, string>();
  const quarantined = new Map<string, string>();
  const sessionOverrides = new Map<string, string>();

  const quarantine = (provider: string | undefined, reason: string | undefined, ctx?: ExtensionContext) => {
    if (!provider || !reason || quarantined.has(provider)) return;
    quarantined.set(provider, reason);
    ctx?.ui?.notify?.(`Quarantined ${provider} for child agents in this session (${reason}). Use another configured provider.`, "warning");
  };

  const effectiveDisabled = (policy: ModelPolicy) =>
    [...new Set([...(policy.disabledProviders ?? []), ...quarantined.keys()])];

  const scopedModelIds = (ctx: ExtensionContext) =>
    (ctx.scopedModels ?? []).map(({ model }) => `${model.provider}/${model.id}`);

  const permittedScopedIds = (ctx: ExtensionContext, disabled: readonly string[]) =>
    (ctx.scopedModels ?? [])
      .map(({ model }) => model)
      .filter((model) => !disabled.includes(model.provider))
      .map((model) => `${model.provider}/${model.id}`);

  const allSlots = (policy: ModelPolicy, parentId: string | undefined) => [
    ...new Set([
      ...DEFAULT_SUBAGENT_SLOTS,
      ...listAgentTemplates(),
      ...sessionOverrides.keys(),
      ...Object.keys(parentId ? (policy.subagents?.[parentId] ?? {}) : {}),
      ...Object.keys(policy.subagents?.default ?? {}),
    ]),
  ];

  const setSessionOverride = (slot: string, model: string | null) => {
    if (model === null) sessionOverrides.delete(slot);
    else sessionOverrides.set(slot, model);
    pi.appendEntry(overrideEntryType, { slot, model });
  };

  const resetSessionOverrides = () => {
    if (sessionOverrides.size === 0) return;
    sessionOverrides.clear();
    pi.appendEntry(overrideEntryType, { reset: true });
  };

  const restoreSessionState = (ctx: ExtensionContext) => {
    children.clear();
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type !== "custom" || entry.customType !== entryType) continue;
      const data = entry.data as { task?: string; provider?: string };
      if (data.task && data.provider) children.set(data.task, data.provider);
    }
    sessionOverrides.clear();
    const branch = typeof ctx.sessionManager.getBranch === "function"
      ? ctx.sessionManager.getBranch()
      : ctx.sessionManager.getEntries();
    for (const entry of branch) {
      if (entry.type !== "custom" || entry.customType !== overrideEntryType) continue;
      const data = entry.data as { reset?: boolean; slot?: string; model?: string | null };
      if (data.reset) {
        sessionOverrides.clear();
      } else if (typeof data.slot === "string" && slotPattern.test(data.slot)) {
        if (typeof data.model === "string") sessionOverrides.set(data.slot, data.model);
        else sessionOverrides.delete(data.slot);
      }
    }
  };

  const formatStatusLines = (ctx: ExtensionContext, policy: ModelPolicy, disabled: readonly string[]) => {
    const parentId = modelIdOf(ctx.model);
    const available = permittedScopedIds(ctx, disabled);
    const slots = allSlots(policy, parentId);
    const header = `Subagent models for ${parentId ?? "no active model"}:`;
    const rows = slots.map((slot) => {
      const resolved = resolveSubagentSlot(slot, parentId, policy, sessionOverrides, available, disabled);
      return `  ${slot}: ${formatResolved(resolved)} [${sourceTag[resolved.source]}]`;
    });
    return [header, ...rows].join("\n");
  };

  const openSubagentPanel = async (ctx: ExtensionContext) => {
    if (!ctx.hasUI) {
      const policy = loadPolicy();
      ctx.ui.notify(formatStatusLines(ctx, policy, effectiveDisabled(policy)), "info");
      return;
    }
    const emptyOverrides = new Map<string, string>();
    await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
      let selected = 0;
      let targetIndex = 0;
      let statusMessage = "";
      let cached: string[] | undefined;
      let cachedWidth: number | undefined;
      const fg = theme.fg.bind(theme);
      const refresh = () => { cached = undefined; tui.requestRender(); };

      const snapshot = () => {
        const policy = loadPolicy();
        const disabled = effectiveDisabled(policy);
        const activeParentId = modelIdOf(ctx.model);
        const available = permittedScopedIds(ctx, disabled);
        const targets = [
          ...new Set([
            ...(activeParentId ? [activeParentId] : []),
            ...available,
            ...Object.keys(policy.subagents ?? {}).filter((k) => k !== "default"),
            "default",
          ]),
        ];
        if (targetIndex >= targets.length) targetIndex = 0;
        const targetKey = targets[targetIndex] ?? "default";
        const isActiveTarget = Boolean(activeParentId && targetKey === activeParentId);
        const viewParentId = targetKey === "default" ? undefined : targetKey;
        const viewOverrides = isActiveTarget ? sessionOverrides : emptyOverrides;
        const slots = allSlots(policy, viewParentId);
        const choices = ["session", ...available];
        return { policy, disabled, activeParentId, available, targets, targetKey, isActiveTarget, viewParentId, viewOverrides, slots, choices };
      };

      const renderBadge = (source: SubagentSource) => {
        switch (source) {
          case "session-override": return fg("warning", "  session*");
          case "pair": return fg("success", "  saved");
          case "fallback": return fg("dim", "  fallback");
          case "default-slot": return fg("dim", "  via default");
          case "role-override": return fg("dim", "  role");
          default: return "";
        }
      };

      return {
        render(width: number): string[] {
          if (cached && cachedWidth === width) return cached;
          const { policy, disabled, available, targets, targetKey, isActiveTarget, viewParentId, viewOverrides, slots } = snapshot();
          if (selected >= slots.length) selected = Math.max(0, slots.length - 1);
          const slotWidth = Math.max(15, ...slots.map((s) => s.length)) + 2;
          const targetLabel = targetKey === "default"
            ? "fallback (all models)"
            : isActiveTarget
              ? `${targetKey} (active)`
              : `${targetKey} (saved pair)`;
          const tabHint = targets.length > 1 ? ` [${targetIndex + 1}/${targets.length}]` : "";
          const lines: string[] = [
            fg("accent", "─".repeat(width)),
            fg("accent", theme.bold(" Subagent Models")) + fg("dim", `  ${targetLabel}${tabHint}`),
            "",
          ];
          for (let index = 0; index < slots.length; index++) {
            const slot = slots[index];
            const resolved = resolveSubagentSlot(slot, viewParentId, policy, viewOverrides, available, disabled);
            const active = index === selected;
            const pointer = active ? fg("accent", "› ") : "  ";
            const slotLabel = fg(active ? "accent" : "text", slot.padEnd(slotWidth));
            const valueLabel = fg(active ? "text" : "dim", formatResolved(resolved));
            const badge = renderBadge(resolved.source);
            lines.push(`${pointer}${slotLabel}${valueLabel}${badge}`);
          }
          lines.push("");
          if (statusMessage) lines.push(`  ${fg("accent", statusMessage)}`);
          const footer = isActiveTarget
            ? "  ↑↓ select  ←→/enter cycle  tab switch model  s/ctrl+s save  backspace clear  r reset  esc close"
            : "  ↑↓ select  ←→/enter set saved  tab switch model  backspace remove  esc close";
          lines.push(fg("dim", footer));
          lines.push(fg("accent", "─".repeat(width)));
          cached = lines.map((line) => truncateToWidth(line, width));
          cachedWidth = width;
          return cached;
        },
        handleInput(data: string) {
          const { policy, disabled, available, targets, targetKey, isActiveTarget, viewParentId, viewOverrides, slots, choices } = snapshot();
          if (matchesKey(data, "escape") || data === "q") { done(undefined); return; }
          if (matchesKey(data, "tab") || data === "\t" || matchesKey(data, "shift+tab")) {
            if (targets.length > 1) {
              const step = matchesKey(data, "shift+tab") ? -1 : 1;
              targetIndex = (targetIndex + step + targets.length) % targets.length;
              statusMessage = "";
              refresh();
            }
            return;
          }
          if (matchesKey(data, "down") || data === "j") {
            selected = Math.min(slots.length - 1, selected + 1);
            statusMessage = "";
            refresh();
            return;
          }
          if (matchesKey(data, "up") || data === "k") {
            selected = Math.max(0, selected - 1);
            statusMessage = "";
            refresh();
            return;
          }
          const slot = slots[selected];
          if (!slot) return;
          if (matchesKey(data, "right") || matchesKey(data, "left") || matchesKey(data, "return") || data === " ") {
            const current = resolveSubagentSlot(slot, viewParentId, policy, viewOverrides, available, disabled).choice;
            const idx = choices.indexOf(current);
            const step = matchesKey(data, "left") ? -1 : 1;
            const next = choices[(idx === -1 ? 0 : idx + step + choices.length) % choices.length];
            if (isActiveTarget) {
              setSessionOverride(slot, next);
              statusMessage = `${slot} -> ${next} (this session)`;
            } else {
              saveSubagentSettings(settingsFile, targetKey, { [slot]: next });
              statusMessage = `Saved ${slot} -> ${next} for ${targetKey === "default" ? "fallback" : targetKey}.`;
            }
            refresh();
            return;
          }
          if (matchesKey(data, "backspace") || matchesKey(data, "delete")) {
            if (isActiveTarget && sessionOverrides.has(slot)) {
              setSessionOverride(slot, null);
              statusMessage = `Cleared session override for ${slot}.`;
              refresh();
              return;
            }
            const savedTarget = policy.subagents?.[targetKey];
            if (savedTarget && Object.hasOwn(savedTarget, slot)) {
              saveSubagentSettings(settingsFile, targetKey, { [slot]: null });
              statusMessage = `Removed saved ${slot} for ${targetKey === "default" ? "fallback" : targetKey}.`;
              refresh();
            }
            return;
          }
          if ((data === "s" || matchesKey(data, "ctrl+s")) && isActiveTarget) {
            const updates: Record<string, string> = {};
            for (const s of slots) {
              if (sessionOverrides.has(s)) {
                updates[s] = sessionOverrides.get(s)!;
              } else {
                const resolved = resolveSubagentSlot(s, viewParentId, policy, sessionOverrides, available, disabled);
                if (resolved.source === "pair" || resolved.source === "role-override") updates[s] = resolved.choice;
              }
            }
            if (Object.keys(updates).length === 0) {
              statusMessage = "Nothing new to save.";
              refresh();
              return;
            }
            saveSubagentSettings(settingsFile, targetKey, updates);
            resetSessionOverrides();
            statusMessage = `Saved defaults for ${targetKey}.`;
            refresh();
            return;
          }
          if (data === "r" && isActiveTarget) {
            if (sessionOverrides.size > 0) {
              resetSessionOverrides();
              statusMessage = "Reset session overrides.";
            } else {
              statusMessage = "No session overrides to reset.";
            }
            refresh();
          }
        },
        invalidate() { cached = undefined; },
      };
    });
  };

  pi.registerCommand?.("subagent-models", {
    description: "View or change subagent models for this session or save defaults",
    handler: async (_args: string, ctx: ExtensionContext) => {
      await openSubagentPanel(ctx);
    },
  });

  pi.on("session_start", (_event, ctx) => {
    quarantined.clear();
    if (ctx.mode === "tui") {
      void probe(ctx, loadPolicy(), (provider, reason) => quarantine(provider, reason, ctx))
        .catch(() => { /* a failed probe must not affect startup */ });
    }
    restoreSessionState(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    restoreSessionState(ctx);
  });

  pi.on("message_end", (event, ctx) => {
    const message = event.message as { role?: string; provider?: string; stopReason?: string; errorMessage?: string; customType?: string; content?: unknown; details?: Record<string, unknown> };
    if (message.role === "assistant" && message.stopReason === "error") {
      quarantine(message.provider, detectProviderOutage(message.errorMessage), ctx);
      return;
    }
    if (message.customType === "pi-codex-subagent-completion") {
      const raw = textFromContent(message.content)
        .replace(/^\s*<subagent_notification>\s*/i, "")
        .replace(/\s*<\/subagent_notification>\s*$/i, "")
        .trim();
      let parsed: Record<string, unknown> | undefined;
      try { parsed = JSON.parse(raw) as Record<string, unknown>; } catch { return; }
      if (parsed?.status !== "failed") return;
      const errorText = typeof parsed.error === "string" ? parsed.error : undefined;
      const outage = detectProviderOutage(errorText);
      if (!outage) return;
      const explicitProvider = typeof parsed.provider === "string"
        ? parsed.provider
        : typeof message.details?.provider === "string"
          ? message.details.provider
          : undefined;
      const modelProvider = typeof parsed.model === "string" && parsed.model.includes("/")
        ? parsed.model.split("/")[0]
        : typeof parsed.model === "string" && parsed.model.includes(":")
          ? parsed.model.split(":")[0]
          : undefined;
      const task = typeof parsed.agent_name === "string"
        ? parsed.agent_name
        : typeof parsed.task_name === "string"
          ? parsed.task_name
          : typeof message.details?.agent_name === "string"
            ? message.details.agent_name
            : undefined;
      const provider = explicitProvider ?? modelProvider ?? (task ? children.get(taskKey(task)) : undefined);
      quarantine(provider, outage, ctx);
    }
  });

  pi.on("before_agent_start", (event, ctx) => {
    const policy = loadPolicy();
    const disabled = effectiveDisabled(policy);
    const parentId = modelIdOf(ctx.model);
    const available = permittedScopedIds(ctx, disabled);
    const roles = { review: policy.overrides?.review, implementation: policy.overrides?.implementation };
    const quarantinedNote = quarantined.size
      ? ` Session-quarantined providers: ${[...quarantined].map(([p, r]) => `${p} (${r})`).join(", ")}.`
      : "";
    const slots = allSlots(policy, parentId);
    const resolvedEntries = slots.map((slot) => [
      slot,
      resolveSubagentSlot(slot, parentId, policy, sessionOverrides, available, disabled),
    ] as const);
    const hasConfiguredSubagents = resolvedEntries.some(([, resolved]) => resolved.explicit);
    const subagentsNote = hasConfiguredSubagents
      ? ` Active subagent defaults for ${parentId ?? "this session"} (auto-applied when spawn_agent omits model): ${resolvedEntries.map(([slot, resolved]) => `${slot}=${formatResolved(resolved)}${resolved.source === "session-override" ? " [session override]" : ""}`).join(", ")}.`
      : "";
    event.systemPromptOptions.sections.model_policy = `Automatic model policy comes from ~/.pi/agent/settings.json (cxModels). Never change the main session model automatically. Disabled automatic providers: ${disabled.join(", ") || "none"}.${quarantinedNote} Allowed scoped child choices: ${available.join(", ") || "none configured"}.${subagentsNote} Ordered role preferences (session means the current model): ${JSON.stringify(roles)}. Use an available permitted choice; report fallback substitutions. Prefer a different family for independent reviews when available, otherwise use fresh same-family context and disclose the limitation. This does not satisfy an explicitly cross-family experiment.`;
  });

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "spawn_agent" && event.toolName !== "send_message") return;
    const policy = loadPolicy();
    const disabled = effectiveDisabled(policy);
    const input = event.input as Record<string, unknown>;
    const parentId = modelIdOf(ctx.model);
    const scopedIds = scopedModelIds(ctx);
    const available = permittedScopedIds(ctx, disabled);

    if (event.toolName === "spawn_agent" && (typeof input.model !== "string" || !input.model.trim())) {
      const slot = typeof input.agent_type === "string" && input.agent_type.trim() ? input.agent_type.trim() : "default";
      const resolved = resolveSubagentSlot(slot, parentId, policy, sessionOverrides, available, disabled);
      if (resolved.explicit || (slot !== "default" && resolved.source === "role-override")) {
        if (resolved.effective && scopedIds.includes(resolved.effective)) {
          const resolvedProvider = providerOf(resolved.effective);
          if (!resolvedProvider || !disabled.includes(resolvedProvider)) {
            input.model = resolved.effective;
          } else {
            return {
              block: true,
              reason: quarantined.has(resolvedProvider)
                ? `${resolvedProvider} is quarantined in this session (${quarantined.get(resolvedProvider)}). Choose a permitted configured fallback or update /subagent-models.`
                : `${resolvedProvider} is disabled for automatic work in cxModels. Choose a permitted configured fallback or update /subagent-models.`,
            };
          }
        } else if (resolved.effective) {
          const resolvedProvider = providerOf(resolved.effective);
          if (resolvedProvider && disabled.includes(resolvedProvider)) {
            return {
              block: true,
              reason: quarantined.has(resolvedProvider)
                ? `${resolvedProvider} is quarantined in this session (${quarantined.get(resolvedProvider)}). Choose a permitted configured fallback or update /subagent-models.`
                : `${resolvedProvider} is disabled for automatic work in cxModels. Choose a permitted configured fallback or update /subagent-models.`,
            };
          }
        }
      }
    }

    if (!disabled.length) return;
    let provider: string | undefined;
    if (event.toolName === "send_message") {
      provider = typeof input.target === "string" ? children.get(taskKey(input.target)) : undefined;
    } else if (typeof input.model === "string" && input.model.trim()) {
      provider = input.model.split("/")[0];
    } else if (!input.agent_type) {
      provider = ctx.model?.provider;
    }
    if (!provider || disabled.includes(provider)) {
      const reason = provider && quarantined.has(provider)
        ? `${provider} is quarantined in this session (${quarantined.get(provider)}). Choose a permitted configured fallback.`
        : provider
          ? `${provider} is disabled for automatic work in cxModels. Choose a permitted configured fallback.`
          : "Cannot establish this child's provider while automatic providers are disabled. Spawn a new child with an explicit permitted model instead.";
      return { block: true, reason };
    }
  });

  pi.on("tool_result", (event, ctx) => {
    if (event.toolName !== "spawn_agent" && event.toolName !== "send_message") return;
    const input = event.input as Record<string, unknown>;
    const provider = event.toolName === "send_message"
      ? (typeof input.target === "string" ? children.get(taskKey(input.target)) : undefined)
      : typeof input.model === "string" ? input.model.split("/")[0]
        : input.agent_type ? undefined : ctx.model?.provider;
    if (event.isError) {
      quarantine(provider, detectProviderOutage(textFromContent(event.content)), ctx);
      return;
    }
    if (event.toolName === "spawn_agent" && typeof input.task_name === "string" && provider) {
      const task = taskKey(input.task_name);
      children.set(task, provider);
      pi.appendEntry(entryType, { task, provider });
    }
  });
}
