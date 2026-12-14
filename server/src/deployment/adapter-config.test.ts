import { describe, expect, it } from "vitest";
import { validateDeclaredAdapterConfig } from "./adapter-config.js";

describe("native declaration adapter contracts", () => {
  it.each(["gemini", "agy"])("accepts the Gemini %s CLI config and a runtime credential binding", cliFlavor => {
    expect(() => validateDeclaredAdapterConfig("gemini_local", {
      engine: "cli", cliFlavor, model: "gemini-3.8-flash", cwd: "/workspace", command: cliFlavor,
      dangerouslySkipPermissions: false,
      timeoutSec: 90, graceSec: 5, instructionsFilePath: "/workspace/AGENTS.md", env: { MODE: "test" }, extraArgs: ["--debug"],
    }, { "env.GEMINI_API_KEY": "gemini" })).not.toThrow();
  });

  it("uses the Atlas admission's permissions and requires a separate explicit choice on local Gemini", () => {
    const config = { engine: "cli", cliFlavor: "agy" };
    expect(() => validateDeclaredAdapterConfig("gemini_local", config, {})).toThrow("explicit dangerouslySkipPermissions");
    const pinned = { atlasGemini: true };
    expect(() => validateDeclaredAdapterConfig("gemini_local", config, {}, pinned)).not.toThrow();
    expect(() => validateDeclaredAdapterConfig("gemini_local", { ...config, dangerouslySkipPermissions: true }, {}, pinned))
      .toThrow("takes its permission policy from the admission");
  });

  it.each([true, false])("rejects Codex adapter useHostAuth=%s", useHostAuth => {
    expect(() => validateDeclaredAdapterConfig("codex_local", {
      engine: "cli", dangerouslyBypassApprovalsAndSandbox: false, useHostAuth,
    }, {})).toThrow("Invalid declared adapter configuration");
  });
  it("accepts structured process arguments and environment credential bindings", () => {
    expect(() => validateDeclaredAdapterConfig("process", {
      command: "/run/current-system/sw/bin/worker", args: ["--once"], env: { MODE: "test" },
    }, { "env.WORKER_TOKEN": "worker" })).not.toThrow();
  });

  it("accepts OpenCode's native configuration without replacing personal permissions", () => {
    expect(() => validateDeclaredAdapterConfig("opencode_local", {
      command: "opencode", model: "openai/gpt-5.4", cwd: "/workspace",
      dangerouslySkipPermissions: false, timeoutSec: 900, graceSec: 20,
      extraArgs: [], env: {
        MODE: "test",
        PAPERCLIP_OPENCODE_PROVIDERS: JSON.stringify({
          gateway: { options: { baseURL: "https://gateway.example.test/v1", apiKey: "{env:OPENAI_API_KEY}" } },
        }),
      },
    }, { "env.OPENAI_API_KEY": "provider" })).not.toThrow();
  });

  it("requires an explicit OpenCode permission choice", () => {
    expect(() => validateDeclaredAdapterConfig("opencode_local", {}, {})).toThrow();
  });

  const standaloneOpenCode = {
    standalone: true, engine: "cli", command: "/worker/opencode",
    model: "openrouter/openai/gpt-5.4", variant: "high",
    dangerouslySkipPermissions: false, timeoutSec: 900,
  };

  it("accepts a standalone OpenCode CLI declaration with Atlas-compatible pins", () => {
    expect(() => validateDeclaredAdapterConfig("opencode_local", standaloneOpenCode, {})).not.toThrow();
  });

  it("accepts explicit standalone opt-out without changing the legacy contract", () => {
    expect(() => validateDeclaredAdapterConfig("opencode_local", {
      standalone: false, managedService: true, dangerouslySkipPermissions: false,
    }, {})).not.toThrow();
  });

  it.each([
    ["server engine", { engine: "server" }],
    ["unknown engine", { engine: "foo" }],
    ["missing engine", { engine: undefined }],
    ["non-boolean standalone", { standalone: "true" }],
    ["missing standalone", { standalone: undefined }],
    ["disabled standalone", { standalone: false }],
    ["missing command", { command: undefined }],
    ["relative command", { command: "opencode" }],
    ["missing model", { model: undefined }],
    ["empty model", { model: "" }],
    ["model suffix conflicting with the variant", { model: "provider/model#high" }],
    ["missing variant", { variant: undefined }],
    ["empty variant", { variant: "" }],
    ["blank variant", { variant: " " }],
    ["missing permission choice", { dangerouslySkipPermissions: undefined }],
    ["managed service", { managedService: true }],
    ["managed AI connection", { managedAiConnection: true }],
    ["server URL", { baseUrl: "http://example.invalid" }],
    ["server token", { serverToken: "fixture" }],
    ["extra CLI arguments", { extraArgs: [] }],
    ["environment override", { env: {} }],
    ["unknown key", { unexpected: true }],
  ] as const)("rejects standalone OpenCode with %s", (_label, overrides) => {
    expect(() => validateDeclaredAdapterConfig("opencode_local", { ...standaloneOpenCode, ...overrides }, {}))
      .toThrow("Invalid declared adapter configuration");
  });

  it("rejects standalone OpenCode credential bindings that would add an adapter env", () => {
    expect(() => validateDeclaredAdapterConfig("opencode_local", standaloneOpenCode, { "env.OPENAI_API_KEY": "provider" }))
      .toThrow("Unsupported or reserved adapter credential binding");
  });

  it("declares managed OpenCode without overriding the personal backend", () => {
    expect(() => validateDeclaredAdapterConfig("opencode_local", {
      managedService: true, dangerouslySkipPermissions: false, model: "openai/gpt-6.1-sol", cwd: "/workspace",
    }, {})).not.toThrow();
    for (const overrides of [{ dangerouslySkipPermissions: true }, { env: { HOME: "/other" } }, { extraArgs: ["--standalone"] }]) {
      expect(() => validateDeclaredAdapterConfig("opencode_local", {
        managedService: true, dangerouslySkipPermissions: false, ...overrides,
      }, {})).toThrow();
    }
  });

  it("accepts Claude Code's CLI engine with an explicit permission choice", () => {
    expect(() => validateDeclaredAdapterConfig("claude_local", {
      engine: "cli", command: "claude", model: "claude-opus-5-5", cwd: "/workspace",
      dangerouslySkipPermissions: false, extraArgs: ["--allowedTools", "mcp__open-pencil"],
      timeoutSec: 900, graceSec: 20, maxTurnsPerRun: 40,
    }, {})).not.toThrow();
    expect(() => validateDeclaredAdapterConfig("claude_local", {
      engine: "cli", dangerouslySkipPermissions: false,
    }, { "env.CLAUDE_CODE_OAUTH_TOKEN": "claude-oauth" })).not.toThrow();
  });

  it("accepts Codex's CLI engine with an explicit approvals-and-sandbox choice", () => {
    expect(() => validateDeclaredAdapterConfig("codex_local", {
      engine: "cli", command: "codex", model: "gpt-6.1-sol", modelReasoningEffort: "high",
      dangerouslyBypassApprovalsAndSandbox: false, timeoutSec: 900, graceSec: 20,
    }, {})).not.toThrow();
  });

  it("accepts T3 Code threads with provider and model together", () => {
    expect(() => validateDeclaredAdapterConfig("t3code_local", {
      command: "t3", provider: "claudeAgent", model: "claude-opus-5-5", timeoutSec: 900, graceSec: 20,
    }, {})).not.toThrow();
    expect(() => validateDeclaredAdapterConfig("t3code_local", { command: "t3" }, {})).not.toThrow();
  });

  it("accepts Canix M3 declarations with typed provider options", () => {
    expect(() => validateDeclaredAdapterConfig("t3code_local", {
      command: "/run/current-system/sw/bin/m3", provider: "codex", model: "vendor/gpt-5.5",
      env: { M3CODE_BASE_DIR: "/var/lib/m3code-native" },
      options: { " thought_level ": " high ", fast: "false" },
    }, {})).not.toThrow();
    expect(() => validateDeclaredAdapterConfig("t3code_local", { options: {} }, {})).not.toThrow();
  });

  it("accepts OMP Astra effort levels and rejects ambiguous or unsupported selections", () => {
    const astra = { provider: "ohmypi", model: "openai-codex/gpt-6.3-astra" };
    for (const effort of ["off", "auto", "low", "medium", "high", "xhigh", "max"]) {
      expect(() => validateDeclaredAdapterConfig("t3code_local", { ...astra, effort }, {})).not.toThrow();
    }
    for (const config of [
      { effort: "high" }, { ...astra, effort: "minimal" }, { ...astra, effort: "persistent" },
      { ...astra, effort: "high", options: { " thinking ": "medium" } },
      { ...astra, model: "antigravity/gemini-4-neon", effort: "max" },
    ]) expect(() => validateDeclaredAdapterConfig("t3code_local", config, {})).toThrow("Invalid declared");
  });

  it.each([
    { options: { fast: "  " } }, { options: { fast: "a\0b" } }, { options: { "bad/key": true } },
    { options: { fast: 1 } }, { options: { fast: true, " fast ": false } },
    { provider: undefined }, { model: undefined }, { provider: " ", model: " " },
    { enforcePinnedSession: true }, { allowedWorkspaceRoots: ["/srv/workspace"] },
  ])("rejects malformed or incomplete M3 declarations (%j)", (overrides) => {
    expect(() => validateDeclaredAdapterConfig("t3code_local", {
      provider: "codex", model: "gpt-5.5", options: { fast: true }, ...overrides,
    }, {})).toThrow("Invalid declared adapter configuration");
  });

  it("accepts structured HTTP and Hermes payloads without using form field types", () => {
    expect(() => validateDeclaredAdapterConfig("http", {
      url: "https://worker.example.test/invoke", headers: { Accept: "application/json" },
      payloadTemplate: { task: { labels: ["test"] } }, timeoutMs: 1000,
    }, {})).not.toThrow();
    expect(() => validateDeclaredAdapterConfig("hermes_gateway", {
      apiBaseUrl: "https://worker.example.test", headers: { "X-Worker": "test" },
      payloadTemplate: { instructions: "Follow the task" }, pollIntervalMs: 500,
    }, { apiKey: "gateway" })).not.toThrow();
  });

  it("accepts the remote Stop and recovery fixture's explicit job lifetime", () => {
    for (const waitForJobs of [true, false]) {
      expect(() => validateDeclaredAdapterConfig("hermes_gateway", {
        apiBaseUrl: "http://worker:8642", paperclipApiUrl: "http://controller:3115",
        dangerouslyAllowInsecureRemoteHttp: true, waitForJobs,
      }, { apiKey: "gateway" })).not.toThrow();
    }
  });

  it.each([
    ["process", { command: "worker", args: "--once" }, {}],
    ["process", { command: "worker", timeoutSec: -1 }, {}],
    ["http", { url: "file:///etc/passwd" }, {}],
    ["http", { url: "https://worker.test", timeoutSec: 10 }, {}],
    ["hermes_gateway", { apiBaseUrl: "https://worker.test", apiKey: "inline-secret" }, {}],
    ["hermes_gateway", { apiBaseUrl: "https://worker.test" }, {}],
    ["hermes_gateway", { apiBaseUrl: "https://worker.test" }, { instructions: "secret" }],
    ["hermes_gateway", { apiBaseUrl: "https://worker.test", waitForJobs: "true" }, { apiKey: "gateway" }],
    ["hermes_gateway", { apiBaseUrl: "https://worker.test", waitForJobs: 1 }, { apiKey: "gateway" }],
    ["process", { command: "worker", env: { WORKER_TOKEN: "inline" } }, { "env.WORKER_TOKEN": "worker" }],
    ["process", { command: "worker" }, { "env.NODE_OPTIONS": "worker" }],
    ["process", { command: "worker" }, { "env.PAPERCLIP_API_KEY": "worker" }],
    ["opencode_local", { dangerouslySkipPermissions: "false" }, {}],
    ["opencode_local", { timeoutSec: -1 }, {}],
    ["opencode_local", { extraArgs: "--auto" }, {}],
    ["opencode_local", { apiBaseUrl: "https://worker.test" }, {}],
    ["opencode_local", { dangerouslySkipPermissions: false }, { apiKey: "provider" }],
    ["opencode_local", { dangerouslySkipPermissions: false }, { "env.NODE_OPTIONS": "provider" }],
    ["opencode_local", { dangerouslySkipPermissions: false }, { "env.PAPERCLIP_API_KEY": "provider" }],
    ["opencode_local", { dangerouslySkipPermissions: false, env: { OPENAI_API_KEY: "inline" } }, { "env.OPENAI_API_KEY": "provider" }],
    ["opencode_local", { dangerouslySkipPermissions: false, env: { OPENAI_API_KEY: "inline" } }, {}],
    ["process", { command: "worker", env: { GITHUB_TOKEN: "inline" } }, {}],
    ["opencode_local", { dangerouslySkipPermissions: false, env: {
      PAPERCLIP_OPENCODE_PROVIDERS: JSON.stringify({ gateway: { options: { apiKey: "sk-inline" } } }),
    } }, {}],
    ["opencode_local", { dangerouslySkipPermissions: false, env: {
      PAPERCLIP_OPENCODE_PROVIDERS: JSON.stringify({ gateway: { options: { headers: { Authorization: "Bearer sk-inline" } } } }),
    } }, {}],
    ["claude_local", { command: "claude", dangerouslySkipPermissions: false }, {}],
    ["claude_local", { engine: "acp", dangerouslySkipPermissions: false }, {}],
    ["claude_local", { engine: "auto", dangerouslySkipPermissions: false }, {}],
    ["claude_local", { engine: "cli" }, {}],
    ["claude_local", { engine: "cli", dangerouslySkipPermissions: false, chrome: true }, {}],
    ["claude_local", { engine: "cli", dangerouslySkipPermissions: false, filesystemScope: "workspace" }, {}],
    ["claude_local", { engine: "cli", dangerouslySkipPermissions: false, maxTurnsPerRun: 1.5 }, {}],
    ["claude_local", { engine: "cli", dangerouslySkipPermissions: false, env: { ANTHROPIC_API_KEY: "inline" } }, {}],
    ["claude_local", { engine: "cli", dangerouslySkipPermissions: false }, { apiKey: "provider" }],
    ["claude_local", { engine: "cli", dangerouslySkipPermissions: false }, { "env.PAPERCLIP_API_KEY": "provider" }],
    ["claude_local", { engine: "cli", dangerouslySkipPermissions: false, env: { CLAUDE_CODE_OAUTH_TOKEN: "x" } }, { "env.CLAUDE_CODE_OAUTH_TOKEN": "claude-oauth" }],
    ["codex_local", { dangerouslyBypassApprovalsAndSandbox: false }, {}],
    ["codex_local", { engine: "acp", dangerouslyBypassApprovalsAndSandbox: false }, {}],
    ["codex_local", { engine: "cli" }, {}],
    ["codex_local", { engine: "cli", dangerouslyBypassApprovalsAndSandbox: false, networkScope: "open" }, {}],
    ["codex_local", { engine: "cli", dangerouslyBypassApprovalsAndSandbox: false, env: { OPENAI_API_KEY: "inline" } }, {}],
    ["codex_local", { engine: "cli", dangerouslyBypassApprovalsAndSandbox: false }, { "env.OPENAI_API_KEY": "provider" }],
    ["codex_local", { engine: "cli", dangerouslyBypassApprovalsAndSandbox: false, useHostAuth: "true" }, {}],
    ["gemini_local", { engine: "acp", cliFlavor: "gemini", dangerouslySkipPermissions: false }, {}],
    ["gemini_local", { engine: "cli", cliFlavor: "unsupported", dangerouslySkipPermissions: false }, {}],
    ["gemini_local", { engine: "cli", timeoutSec: -1, dangerouslySkipPermissions: false }, {}],
    ["gemini_local", { engine: "cli", env: { GEMINI_API_KEY: "inline" }, dangerouslySkipPermissions: false }, {}],
    ["gemini_local", { engine: "cli", env: { MODEL_SETTINGS: '{"nested":{"token":"inline"}}' }, dangerouslySkipPermissions: false }, {}],
    ["gemini_local", { engine: "cli", env: { MODE: "test" }, dangerouslySkipPermissions: false }, { "env.MODE": "conflict" }],
    ["gemini_local", { engine: "cli", dangerouslySkipPermissions: false }, { "env.PAPERCLIP_AGENT_JWT_SECRET": "reserved" }],
    ["t3code_local", { provider: "claudeAgent" }, {}],
    ["t3code_local", { model: "claude-opus-5-5" }, {}],
    ["t3code_local", { command: "t3", worktree: "main" }, {}],
    ["t3code_local", { command: "t3" }, { "env.ANTHROPIC_API_KEY": "provider" }],
    ["invented_remote", {}, {}],
  ] as const)("rejects unsupported, malformed, inline-secret or conflicting %s configuration", (type, config, credentials) => {
    expect(() => validateDeclaredAdapterConfig(type, config, credentials)).toThrow();
  });
});
