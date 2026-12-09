import { describe, expect, test } from "bun:test";
import { completeHelper } from "../lib/model-policy.ts";
import { parseModelPolicy } from "../lib/model-settings.mjs";
import extension from "../extensions/model-policy.ts";

const primary = { provider: "openai-codex", id: "primary" };
const alternate = { provider: "anthropic", id: "alternate" };
const content = { messages: [] };
const ok = { stopReason: "stop", content: [{ type: "text", text: "[]" }] };
function harness() {
  const calls: string[] = [];
  const notices: string[] = [];
  const ctx = {
    model: primary, hasUI: true,
    scopedModels: [primary, alternate].map((model) => ({ model })),
    ui: { notify: (text: string) => notices.push(text) },
    sessionManager: { getEntries: () => [] },
    modelRegistry: {
      find: (provider: string, id: string) => [primary, alternate].find((m) => m.provider === provider && m.id === id),
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test", headers: {} }),
    },
  };
  const request = async (model: typeof primary) => { calls.push(`${model.provider}/${model.id}`); return ok; };
  return { ctx, request, calls, notices };
}

describe("shared helper policy", () => {
  test("defaults to the session without catalog selection", async () => {
    const h = harness();
    await completeHelper("answer", h.ctx as never, content, new AbortController().signal, { policy: {}, request: h.request as never });
    expect(h.calls).toEqual(["openai-codex/primary"]);
  });
  test("feature override replaces helper defaults", async () => {
    const h = harness();
    await completeHelper("answer", h.ctx as never, content, new AbortController().signal, {
      policy: { helpers: ["session"], overrides: { answer: ["anthropic/alternate"] } }, request: h.request as never,
    });
    expect(h.calls).toEqual(["anthropic/alternate"]);
  });
  test("disabled providers are skipped, not called", async () => {
    const h = harness();
    await completeHelper("answer", h.ctx as never, content, new AbortController().signal, {
      policy: { disabledProviders: ["anthropic"], helpers: ["anthropic/alternate", "session"] }, request: h.request as never,
    });
    expect(h.calls).toEqual(["openai-codex/primary"]);
    expect(h.notices[0]).toContain("fallback openai-codex/primary");
  });
  test("quota errors advance only through explicit candidates", async () => {
    const h = harness();
    const request = async (model) => {
      h.calls.push(model.provider);
      return model === primary ? { stopReason: "error", errorMessage: "quota exhausted" } : ok;
    };
    await completeHelper("answer", h.ctx as never, content, new AbortController().signal, {
      policy: { helpers: ["session", "anthropic/alternate"] }, request: request as never,
    });
    expect(h.calls).toEqual(["openai-codex", "anthropic"]);
    expect(h.notices[0]).toContain("quota exhausted");
  });
  test("exhaustion fails without implicit fallback", async () => {
    const h = harness();
    await expect(completeHelper("answer", h.ctx as never, content, new AbortController().signal, {
      policy: { disabledProviders: ["openai-codex"] }, request: h.request as never,
    })).rejects.toThrow("no configured model succeeded");
    expect(h.calls).toEqual([]);
  });
  test("missing models and missing auth use the configured fallback", async () => {
    const h = harness();
    h.ctx.modelRegistry.getApiKeyAndHeaders = async (model) => model === alternate
      ? { ok: false, error: "no auth" } : { ok: true, apiKey: "test" };
    await completeHelper("answer", h.ctx as never, content, new AbortController().signal, {
      policy: { helpers: ["missing/model", "anthropic/alternate", "session"] }, request: h.request as never,
    });
    expect(h.calls).toEqual(["openai-codex/primary"]);
    expect(h.notices[0]).toContain("no auth");
  });
  test("cancellation never advances to another model", async () => {
    const h = harness();
    await expect(completeHelper("answer", h.ctx as never, content, new AbortController().signal, {
      policy: { helpers: ["session", "anthropic/alternate"] },
      request: (async () => { h.calls.push("cancelled"); return { stopReason: "aborted" }; }) as never,
    })).rejects.toThrow("cancelled");
    expect(h.calls).toEqual(["cancelled"]);
  });
  test("cancellation during auth prevents starting a provider request", async () => {
    const h = harness();
    const controller = new AbortController();
    h.ctx.modelRegistry.getApiKeyAndHeaders = async () => {
      controller.abort();
      return { ok: true, apiKey: "test", headers: {} };
    };
    await expect(completeHelper("answer", h.ctx as never, content, controller.signal, {
      policy: {}, request: h.request as never,
    })).rejects.toThrow();
    expect(h.calls).toEqual([]);
  });
  test("cancellation racing with a successful response discards it", async () => {
    const h = harness();
    const controller = new AbortController();
    await expect(completeHelper("answer", h.ctx as never, content, controller.signal, {
      policy: { helpers: ["session", "anthropic/alternate"] },
      request: (async () => { h.calls.push("one request"); controller.abort(); return ok; }) as never,
    })).rejects.toThrow();
    expect(h.calls).toEqual(["one request"]);
  });
  test("passes provider-resolved environment, headers and endpoint", async () => {
    const h = harness();
    h.ctx.modelRegistry.getApiKeyAndHeaders = async () => ({
      ok: true, apiKey: "test", headers: { custom: "header" }, env: { SMOKE: "value" }, baseUrl: "http://127.0.0.1:9",
    });
    await completeHelper("answer", h.ctx as never, content, new AbortController().signal, {
      policy: {}, request: (async (model, _context, options) => {
        expect(model.baseUrl).toBe("http://127.0.0.1:9");
        expect(options.env).toEqual({ SMOKE: "value" });
        expect(options.headers).toEqual({ custom: "header" });
        return ok;
      }) as never,
    });
  });
  test("legacy memory helper settings remain inert for the answer consumer", async () => {
    const h = harness();
    const policy = parseModelPolicy({ helpers: ["session"], overrides: { memory: ["anthropic/alternate"] } });
    await completeHelper("answer", h.ctx as never, content, new AbortController().signal, { policy, request: h.request as never });
    expect(h.calls).toEqual(["openai-codex/primary"]);
    expect(h.ctx.model).toBe(primary);
  });
  test("malformed policy and misspelled overrides fail visibly", () => {
    expect(() => parseModelPolicy({ helpers: [] })).toThrow("nonempty");
    expect(() => parseModelPolicy({ helpers: ["bare-model"] })).toThrow("provider/model");
    expect(() => parseModelPolicy({ overrides: { typo: ["session"] } })).toThrow("Unknown");
    expect(() => parseModelPolicy({ typo: [] })).toThrow("Unknown");
    expect(() => parseModelPolicy({ disabledProviders: ["anthropic "] })).toThrow("provider names");
    expect(() => parseModelPolicy({ disabledProviders: ["openai-codex/model"] })).toThrow("provider names");
    expect(parseModelPolicy(undefined)).toEqual({});
  });
});

describe("automatic child guard", () => {
  test("blocks excluded spawns and resumptions without changing the main model", async () => {
    const h = harness();
    const handlers = new Map();
    const entries: unknown[] = [];
    extension({ on: (name, handler) => handlers.set(name, handler), appendEntry: (type, data) => entries.push({ type, data }) } as never,
      () => ({ disabledProviders: ["anthropic"] }));
    const call = (toolName, input) => handlers.get("tool_call")({ toolName, input }, h.ctx);
    expect(call("spawn_agent", { model: "anthropic/alternate" }).block).toBe(true);
    expect(call("spawn_agent", { task_name: "child", model: "openai-codex/primary" })).toBeUndefined();
    expect(call("spawn_agent", { agent_type: "unknown" }).block).toBe(true);
    expect(call("send_message", { target: "unrecorded" }).block).toBe(true);
    await handlers.get("tool_result")({ toolName: "spawn_agent", input: { task_name: "child", model: "openai-codex/primary" } }, h.ctx);
    expect(call("send_message", { target: "/child" })).toBeUndefined();
    expect(entries).toHaveLength(1);
    expect(h.ctx.model).toBe(primary);
    const options = { sections: { neighboring: "preserve this section" } };
    const event = { systemPrompt: "base", systemPromptOptions: options };
    expect(handlers.get("before_agent_start")(event, h.ctx)).toBeUndefined();
    const prompt = options.sections.model_policy;
    expect(prompt).toContain("Allowed scoped child choices: openai-codex/primary.");
    expect(options.sections.neighboring).toBe("preserve this section");
    expect(options).not.toHaveProperty("forceSystemPrompt");
    handlers.get("before_agent_start")(event, h.ctx);
    expect(options.sections.model_policy).toBe(prompt);
  });
});

test("provider probe warns once per failing provider and skips recent results", async () => {
  const { checkProviders } = await import("../extensions/model-policy.ts");
  const { mkdtempSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const cache = join(mkdtempSync(join(tmpdir(), "provider-check-")), "check.json");
  const model = (provider: string, id: string, input: number) => ({ provider, id, cost: { input } });
  const warnings: string[] = [];
  const probed: string[] = [];
  const ctx = {
    scopedModels: [model("anthropic", "opus", 15), model("anthropic", "sonnet", 3), model("openai-codex", "sol", 2), model("off", "x", 1)].map((m) => ({ model: m })),
    modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test" }) },
    ui: { notify: (message: string) => warnings.push(message) },
  };
  const request = async (m: { provider: string; id: string }) => {
    probed.push(`${m.provider}/${m.id}`);
    return m.provider === "anthropic" ? { stopReason: "error", errorMessage: "401 invalid key" } : { stopReason: "stop" };
  };
  await checkProviders(ctx as never, { disabledProviders: ["off"] }, cache, request as never);
  expect(probed.sort()).toEqual(["anthropic/sonnet", "openai-codex/sol"]);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("anthropic");
  expect(JSON.parse(readFileSync(cache, "utf8"))["openai-codex"].ok).toBe(true);
  probed.length = 0;
  await checkProviders(ctx as never, { disabledProviders: ["off"] }, cache, request as never);
  expect(probed).toEqual([]);
  expect(warnings).toHaveLength(1);
});

test("mid-session quota outages quarantine the failing provider for child spawns while transient errors do not", async () => {
  const { detectProviderOutage } = await import("../extensions/model-policy.ts");
  expect(detectProviderOutage("400 You have reached your specified API usage limits.")).toContain("quota");
  expect(detectProviderOutage("401 invalid_api_key")).toContain("auth");
  expect(detectProviderOutage("Request timed out.")).toBeUndefined();
  expect(detectProviderOutage("ECONNRESET")).toBeUndefined();

  const h = harness();
  const handlers = new Map();
  extension({ on: (name, handler) => handlers.set(name, handler), appendEntry: () => {} } as never, () => ({}));
  await handlers.get("tool_result")({ toolName: "spawn_agent", input: { task_name: "rev", model: "anthropic/alternate" }, isError: false }, h.ctx);
  expect(handlers.get("tool_call")({ toolName: "spawn_agent", input: { model: "anthropic/alternate" } }, h.ctx)).toBeUndefined();

  // Transient error does not quarantine
  handlers.get("message_end")({ message: { role: "assistant", provider: "anthropic", stopReason: "error", errorMessage: "Request timed out." } }, h.ctx);
  expect(handlers.get("tool_call")({ toolName: "spawn_agent", input: { model: "anthropic/alternate" } }, h.ctx)).toBeUndefined();

  // Successful subagent mentioning quota words in prose does not quarantine
  handlers.get("message_end")({
    message: {
      customType: "pi-codex-subagent-completion",
      content: `<subagent_notification>\n${JSON.stringify({ agent_name: "/rev", status: "completed", final_response: "Checked billing and usage limit handling." })}\n</subagent_notification>`,
    },
  }, h.ctx);
  expect(handlers.get("tool_call")({ toolName: "spawn_agent", input: { model: "anthropic/alternate" } }, h.ctx)).toBeUndefined();

  // Hard quota error in subagent completion (real agent_name format) quarantines anthropic
  handlers.get("message_end")({
    message: {
      customType: "pi-codex-subagent-completion",
      content: `<subagent_notification>\n${JSON.stringify({ agent_name: "/rev", status: "failed", error: "400 You have reached your specified API usage limits." })}\n</subagent_notification>`,
    },
  }, h.ctx);
  const blocked = handlers.get("tool_call")({ toolName: "spawn_agent", input: { model: "anthropic/alternate" } }, h.ctx);
  expect(blocked?.block).toBe(true);
  expect(blocked?.reason).toContain("quarantined");
  const event = { systemPrompt: "base", systemPromptOptions: { sections: {} as Record<string, string> } };
  handlers.get("before_agent_start")(event, h.ctx);
  expect(event.systemPromptOptions.sections.model_policy).toContain("Session-quarantined providers: anthropic");
  expect(event.systemPromptOptions.sections.model_policy).toContain("Allowed scoped child choices: openai-codex/primary.");
});

describe("per-main-model subagent pairs and /subagents command", () => {
  test("validates cxModels.subagents and updates settings.json atomically", async () => {
    const { updateSubagentSettings, readModelPolicy } = await import("../lib/model-settings.mjs");
    const { mkdtempSync, readFileSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");

    expect(parseModelPolicy({
      subagents: {
        default: { default: "session", reviewer: "claude-code/opus" },
        "google-vertex/gemini-4-neon": { explorer: "google-vertex/gemini-4-neon" },
      },
    }).subagents).toEqual({
      default: { default: "session", reviewer: "claude-code/opus" },
      "google-vertex/gemini-4-neon": { explorer: "google-vertex/gemini-4-neon" },
    });
    expect(() => parseModelPolicy({ subagents: { "bad-key": { default: "session" } } })).toThrow("provider/model");
    expect(() => parseModelPolicy({ subagents: { default: { "bad/slot": "session" } } })).toThrow("slot name");
    expect(() => parseModelPolicy({ subagents: { default: { explorer: "bare" } } })).toThrow("provider/model");

    const file = join(mkdtempSync(join(tmpdir(), "subagent-settings-")), "settings.json");
    writeFileSync(file, JSON.stringify({ theme: "dark", cxModels: { disabledProviders: ["anthropic"] } }));
    updateSubagentSettings(file, "google-vertex/gemini-4-neon", { explorer: "google-vertex/gemini-4-neon", reviewer: "claude-code/opus" });
    expect(readModelPolicy(file).subagents?.["google-vertex/gemini-4-neon"]).toEqual({
      explorer: "google-vertex/gemini-4-neon",
      reviewer: "claude-code/opus",
    });
    expect(JSON.parse(readFileSync(file, "utf8")).theme).toBe("dark");
    updateSubagentSettings(file, "google-vertex/gemini-4-neon", { explorer: null, reviewer: null });
    expect(readModelPolicy(file).subagents).toBeUndefined();
  });

  test("auto-fills omitted spawn_agent model from active pair and preserves explicit model arguments", () => {
    const gemini = { provider: "google-vertex", id: "gemini-4-neon" };
    const opus = { provider: "claude-code", id: "claude-opus-5-5" };
    const sol = { provider: "openai-codex", id: "gpt-6.2-sol" };
    const ctx = {
      model: gemini,
      hasUI: true,
      scopedModels: [gemini, opus, sol].map((model) => ({ model })),
      ui: { notify: () => {} },
      sessionManager: { getEntries: () => [], getBranch: () => [] },
    };
    const handlers = new Map();
    const policy = {
      disabledProviders: ["anthropic"],
      subagents: {
        "google-vertex/gemini-4-neon": { default: "session", reviewer: "claude-code/claude-opus-5-5" },
        "claude-code/claude-opus-5-5": { default: "session", reviewer: "openai-codex/gpt-6.2-sol" },
      },
    };
    extension({ on: (name, handler) => handlers.set(name, handler), appendEntry: () => {} } as never, () => policy);

    const explorerInput: Record<string, unknown> = { task_name: "exp", agent_type: "explorer" };
    expect(handlers.get("tool_call")({ toolName: "spawn_agent", input: explorerInput }, ctx)).toBeUndefined();
    expect(explorerInput.model).toBe("google-vertex/gemini-4-neon");

    const reviewerInput: Record<string, unknown> = { task_name: "rev", agent_type: "reviewer" };
    expect(handlers.get("tool_call")({ toolName: "spawn_agent", input: reviewerInput }, ctx)).toBeUndefined();
    expect(reviewerInput.model).toBe("claude-code/claude-opus-5-5");

    const explicitInput: Record<string, unknown> = { task_name: "adhoc", agent_type: "reviewer", model: "openai-codex/gpt-6.2-sol" };
    expect(handlers.get("tool_call")({ toolName: "spawn_agent", input: explicitInput }, ctx)).toBeUndefined();
    expect(explicitInput.model).toBe("openai-codex/gpt-6.2-sol");

    ctx.model = opus;
    const switchedReviewer: Record<string, unknown> = { task_name: "rev2", agent_type: "reviewer" };
    expect(handlers.get("tool_call")({ toolName: "spawn_agent", input: switchedReviewer }, ctx)).toBeUndefined();
    expect(switchedReviewer.model).toBe("openai-codex/gpt-6.2-sol");
  });

  test("/subagent-models panel cycles overrides, persists across resume, saves to settings.json, and resets", async () => {
    const { readModelPolicy } = await import("../lib/model-settings.mjs");
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");

    const file = join(mkdtempSync(join(tmpdir(), "subagents-cmd-")), "settings.json");
    writeFileSync(file, JSON.stringify({ cxModels: { disabledProviders: ["anthropic"] } }));

    const gemini = { provider: "google-vertex", id: "gemini-4-neon" };
    const opus = { provider: "claude-code", id: "claude-opus-5-5" };
    const sol = { provider: "openai-codex", id: "gpt-6.2-sol" };
    const entries: Array<{ type: string; customType: string; data: unknown }> = [];
    const handlers = new Map();
    const commands = new Map();
    let activeKeys: string[] = [];

    const ctx = {
      model: gemini,
      hasUI: true,
      scopedModels: [gemini, opus, sol].map((model) => ({ model })),
      ui: {
        notify: () => {},
        custom: async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => { render: (w: number) => string[]; handleInput: (d: string) => void }) => {
          const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
          let finished = false;
          const component = factory({ requestRender: () => {} }, theme, {}, () => { finished = true; });
          component.render(100);
          for (const key of activeKeys) {
            if (finished) break;
            component.handleInput(key);
            component.render(100);
          }
        },
      },
      sessionManager: { getEntries: () => entries, getBranch: () => entries },
    };

    const mockPi = {
      on: (name: string, handler: unknown) => handlers.set(name, handler),
      registerCommand: (name: string, spec: unknown) => commands.set(name, spec),
      appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
    };

    extension(mockPi as never, () => readModelPolicy(file), async () => {}, file);
    const cmd = commands.get("subagent-models");
    expect(cmd).toBeDefined();

    // Move down 3 slots (default -> explorer -> researcher -> reviewer), cycle twice (session -> gemini -> opus), close
    activeKeys = ["j", "j", "j", " ", " ", "q"];
    await cmd.handler("", ctx);

    const input: Record<string, unknown> = { task_name: "rev", agent_type: "reviewer" };
    expect(handlers.get("tool_call")({ toolName: "spawn_agent", input }, ctx)).toBeUndefined();
    expect(input.model).toBe("claude-code/claude-opus-5-5");

    const promptEvent = { systemPrompt: "base", systemPromptOptions: { sections: {} as Record<string, string> } };
    handlers.get("before_agent_start")(promptEvent, ctx);
    expect(promptEvent.systemPromptOptions.sections.model_policy).toContain("reviewer=claude-code/claude-opus-5-5 [session override]");

    // Resume restores session override
    handlers.get("session_start")({}, ctx);
    const resumedInput: Record<string, unknown> = { task_name: "rev2", agent_type: "reviewer" };
    expect(handlers.get("tool_call")({ toolName: "spawn_agent", input: resumedInput }, ctx)).toBeUndefined();
    expect(resumedInput.model).toBe("claude-code/claude-opus-5-5");

    // Save defaults with 's'
    activeKeys = ["s", "q"];
    await cmd.handler("", ctx);
    expect(readModelPolicy(file).subagents?.["google-vertex/gemini-4-neon"]?.reviewer).toBe("claude-code/claude-opus-5-5");

    // Temp override explorer then reset with 'r'
    activeKeys = ["j", " ", "r", "q"];
    await cmd.handler("", ctx);
    const afterReset: Record<string, unknown> = { task_name: "rev3", agent_type: "reviewer" };
    expect(handlers.get("tool_call")({ toolName: "spawn_agent", input: afterReset }, ctx)).toBeUndefined();
    expect(afterReset.model).toBe("claude-code/claude-opus-5-5");

    // Tab to edit another main model (opus) directly and verify saved pair
    activeKeys = ["\t", "j", "j", "j", " ", " ", " ", "q"];
    await cmd.handler("", ctx);
    expect(readModelPolicy(file).subagents?.["claude-code/claude-opus-5-5"]?.reviewer).toBe("openai-codex/gpt-6.2-sol");

    // Backspace on active model's saved reviewer removes it from settings.json
    activeKeys = ["j", "j", "j", "\x7f", "q"];
    await cmd.handler("", ctx);
    expect(readModelPolicy(file).subagents?.["google-vertex/gemini-4-neon"]?.reviewer).toBeUndefined();
  });

  test("default policy reader loads cxModels.subagents directly without stale module dependency", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const file = join(mkdtempSync(join(tmpdir(), "subagents-direct-")), "settings.json");
    writeFileSync(file, JSON.stringify({
      cxModels: {
        disabledProviders: ["anthropic"],
        overrides: { review: ["claude-code/claude-opus-5-5"] },
        subagents: { "google-vertex/gemini-4-neon": { default: "session", explorer: "google-vertex/gemini-4-neon" } },
      },
    }));
    const gemini = { provider: "google-vertex", id: "gemini-4-neon" };
    const opus = { provider: "claude-code", id: "claude-opus-5-5" };
    const ctx = {
      model: gemini,
      hasUI: true,
      scopedModels: [gemini, opus].map((model) => ({ model })),
      ui: { notify: () => {} },
      sessionManager: { getEntries: () => [], getBranch: () => [] },
    };
    const handlers = new Map();
    extension({ on: (name, handler) => handlers.set(name, handler), appendEntry: () => {} } as never, undefined, async () => {}, file);
    const input: Record<string, unknown> = { task_name: "exp", agent_type: "explorer" };
    expect(handlers.get("tool_call")({ toolName: "spawn_agent", input }, ctx)).toBeUndefined();
    expect(input.model).toBe("google-vertex/gemini-4-neon");
  });
});
