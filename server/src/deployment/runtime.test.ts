import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync } from "node:fs";
import { atlasExecutionPolicy, deploymentDescriptorSchema, deploymentEnvironment, deploymentServerCredential, isAtlasT3CodeAdmission, loadDeploymentDescriptor, readCredential, validateDeploymentConfig } from "./runtime.js";
import { atlasSignedAdmissionConfig, pinnedAtlasT3Config, prepareAtlasT3Target } from "../services/heartbeat/atlas-execution.js";
import { testEnvironment } from "@paperclipai/adapter-t3code-local/server";
import { getManagedInstanceConfig } from "../services/managed-config.js";
import { isCloudManagedInstance } from "../services/cloud-instance.js";
import { managedPluginEnabledCompanies, managedPluginWorkerEnvGrant } from "../services/managed-plugin-worker-env.js";
import { createLocalAgentJwt, verifyLocalAgentJwt } from "../agent-auth-jwt.js";
import { loadConfig } from "../config.js";
import { resolveDecisionSigningSecret } from "../services/decision-signing.js";
import { resolveToolActionSigningSecret } from "../services/tool-content-guards.js";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

function privateKeyPem(type: "ed25519" | "x25519") {
  const { privateKey } = type === "ed25519" ? generateKeyPairSync("ed25519") : generateKeyPairSync("x25519");
  return privateKey.export({ type: "pkcs8", format: "pem" });
}
describe("declarative startup credentials", () => {
  it("reads multiline credentials literally without executing or exposing them", () => {
    const d = mkdtempSync(join(tmpdir(), "paperclip-credential-")); dirs.push(d);
    const file = join(d, "secret");
    const value = "$(touch /never-execute)\nsecond='quoted'\n";
    writeFileSync(file, value, { mode: 0o600 });
    expect(readCredential(file)).toBe(value);
    const env = deploymentEnvironment({ version: 1, home: d, instance: "one", configFile: "/config.json", credentialFiles: {}, serverCredentials: { auth: file } }, {
      PATH: "/bin", DATABASE_URL: "bad", HOST: "0.0.0.0", PAPERCLIP_CONFIG: "/wrong", BETTER_AUTH_SECRET: "bad", UNRELATED_KEY: "bad",
      XDG_CONFIG_HOME: "/home/operator/.config", XDG_DATA_HOME: "/home/operator/.local/share",
      XDG_STATE_HOME: "/home/operator/.local/state", XDG_CACHE_HOME: "/home/operator/.cache", XDG_RUNTIME_DIR: "/run/user/1000",
    });
    expect(env.BETTER_AUTH_SECRET).toBeUndefined();
    expect(JSON.stringify(env)).not.toContain(value.trimEnd());
    expect(env.PAPERCLIP_CONFIG).toBe("/config.json");
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.HOST).toBeUndefined();
    expect(env.UNRELATED_KEY).toBeUndefined();
    expect(env).toMatchObject({ XDG_CONFIG_HOME: "/home/operator/.config", XDG_DATA_HOME: "/home/operator/.local/share",
      XDG_STATE_HOME: "/home/operator/.local/state", XDG_CACHE_HOME: "/home/operator/.cache", XDG_RUNTIME_DIR: "/run/user/1000" });
  });
  it("uses protected external database and signing credentials without an embedded descriptor", () => {
    const d = mkdtempSync(join(tmpdir(), "paperclip-credential-")); dirs.push(d);
    const configFile = join(d, "config.json");
    const descriptorFile = join(d, "descriptor.json");
    writeFileSync(configFile, JSON.stringify({
      $meta: { version: 1, updatedAt: new Date().toISOString(), source: "configure" },
      database: { mode: "postgres" },
      server: {}, logging: { mode: "file" }, telemetry: { enabled: false },
    }));
    const serverCredentials = {
      auth: join(d, "auth"), database: join(d, "database"), migration: join(d, "migration"),
      decisionSigning: join(d, "decision"), toolActionSigning: join(d, "tool"), agentJwt: join(d, "jwt"),
    };
    for (const [key, file] of Object.entries(serverCredentials)) {
      writeFileSync(file, `disposable-${key}-credential-fixture-at-least-32\n`, { mode: 0o400 });
    }
    writeFileSync(descriptorFile, JSON.stringify({ version: 1, home: d, instance: "one", configFile, serverCredentials }));
    const descriptor = loadDeploymentDescriptor(descriptorFile);
    expect(descriptor.embedded).toBeUndefined();
    const env = deploymentEnvironment(descriptor, {
      DATABASE_URL: "ambient", DATABASE_MIGRATION_URL: "ambient",
      PAPERCLIP_DECISION_SIGNING_SECRET: "ambient", PAPERCLIP_TOOL_ACTION_SIGNING_SECRET: "ambient", PAPERCLIP_AGENT_JWT_SECRET: "ambient",
    });
    const child = spawnSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"],
      { env, encoding: "utf8" });
    expect(child.status).toBe(0);
    for (const name of ["DATABASE_URL", "DATABASE_MIGRATION_URL", "PAPERCLIP_DECISION_SIGNING_SECRET",
      "PAPERCLIP_TOOL_ACTION_SIGNING_SECRET", "PAPERCLIP_AGENT_JWT_SECRET", "BETTER_AUTH_SECRET"]) {
      expect(JSON.parse(child.stdout)).not.toHaveProperty(name);
    }
    expect(child.stdout).not.toContain("credential-fixture");
    try {
      vi.stubEnv("PAPERCLIP_DECLARATIVE", "true");
      expect(loadConfig(null)).toMatchObject({
        databaseUrl: "disposable-database-credential-fixture-at-least-32",
        databaseMigrationUrl: "disposable-migration-credential-fixture-at-least-32",
      });
      expect(resolveDecisionSigningSecret()).toBe("disposable-decisionSigning-credential-fixture-at-least-32");
      expect(resolveToolActionSigningSecret()).toBe("disposable-toolActionSigning-credential-fixture-at-least-32");
    } finally {
      vi.unstubAllEnvs();
    }
    chmodSync(serverCredentials.agentJwt, 0o644);
    expect(() => deploymentEnvironment(descriptor, {})).toThrow("publicly readable");
  });

  it.each([
    ["auth", "Authentication"],
    ["agentJwt", "Agent JWT"],
    ["decisionSigning", "Decision"],
    ["toolActionSigning", "Tool action"],
  ] as const)("checks the trimmed minimum for %s", (credential, label) => {
    const home = mkdtempSync(join(tmpdir(), "paperclip-signing-preflight-")); dirs.push(home);
    const file = join(home, "signing-key");
    const descriptor = { version: 1 as const, home, instance: "one", configFile: "/config.json",
      credentialFiles: {}, serverCredentials: { [credential]: file } };
    writeFileSync(file, `   ${"a".repeat(29)}`, { mode: 0o600 });
    expect(() => deploymentEnvironment(descriptor, {})).toThrow(`${label} signing secret must contain at least 32 characters`);
    const secret = "a".repeat(32);
    writeFileSync(file, `  ${secret}\n`);
    deploymentEnvironment(descriptor, {});
    try {
      vi.stubEnv("PAPERCLIP_DECLARATIVE", "true");
      expect(deploymentServerCredential(credential)).toBe(credential === "auth" ? `  ${secret}` : secret);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("signs with the trimmed controller-only JWT secret without exposing it to a child", () => {
    const home = mkdtempSync(join(tmpdir(), "paperclip-jwt-isolation-")); dirs.push(home);
    const agentJwt = join(home, "jwt"), auth = join(home, "auth");
    const secret = "dedicated-agent-jwt-secret-fixture";
    writeFileSync(agentJwt, `  ${secret}\n`, { mode: 0o600 });
    writeFileSync(auth, "authentication-secret-distinct-from-jwt", { mode: 0o600 });
    const env = deploymentEnvironment({ version: 1, home, instance: "one", configFile: "/config.json",
      credentialFiles: {}, serverCredentials: { agentJwt, auth } }, { PAPERCLIP_AGENT_JWT_SECRET: "ambient" });
    const child = spawnSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"],
      { env, encoding: "utf8" });
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout)).not.toHaveProperty("PAPERCLIP_AGENT_JWT_SECRET");
    expect(child.stdout).not.toContain(secret);
    const tokenInputs = ["agent", "company", "codex_local", "run"] as const;
    try {
      vi.stubEnv("PAPERCLIP_DECLARATIVE", "true");
      vi.stubEnv("BETTER_AUTH_SECRET", "ambient-auth-secret");
      vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", undefined);
      const dedicated = createLocalAgentJwt(...tokenInputs)!;
      expect(verifyLocalAgentJwt(dedicated)).toMatchObject({ sub: "agent" });
      vi.stubEnv("PAPERCLIP_DECLARATIVE", undefined);
      expect(verifyLocalAgentJwt(dedicated)).toBeNull();
      vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", secret);
      expect(verifyLocalAgentJwt(dedicated)).toMatchObject({ sub: "agent" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("takes managed JSON from the descriptor and forwards only approved operational environment", () => {
    const d = mkdtempSync(join(tmpdir(), "paperclip-managed-config-")); dirs.push(d);
    const managedConfigFile = join(d, "managed.json");
    const companyId = "01c386b4-02a5-4071-9e07-bea5d4f2824d";
    const raw = JSON.stringify({ v: 1, mode: "cloud", catalogVersion: "fixture",
      features: { enableStatusCards: true }, plugins: { autoInstall: ["kubernetes"],
        workerEnv: { kubernetes: ["FIXTURE_NOTE"] }, enabledCompanies: { kubernetes: [companyId] } },
    });
    writeFileSync(managedConfigFile, raw);
    const base = { version: 1, home: d, instance: "one", configFile: "/unused", managedConfigFile };
    for (const name of ["NODE_OPTIONS", "PAPERCLIP_MANAGED_CONFIG", "PAPERCLIP_DECLARATIVE_MANAGED_CONFIG",
      "PAPERCLIP_AGENT_JWT_SECRET", "MY_API_KEY_FILE", "LOGIN_SECRET_CUSTOM_SUFFIX", "AWS_SECRET_ACCESS_KEY",
      "AWS_ACCESS_KEY_ID", "AWS_SESSION_TOKEN", "DATABASE_URL", "DATABASE_URL_READONLY", "BETTER_AUTH_TRUSTED_ORIGINS",
      "S3_ACCESS_KEY_ID", "GIT_CONFIG_ACCESS_KEYS", "ACCESS_KEY",
      "GIT_CONFIG_SECRET", "GIT_CONFIG_TOKEN", "GIT_CONFIG_KEY_FOO", "GIT_CONFIG_VALUE_FOO",
      "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_NOSYSTEM", "MY_KEY_ID",
      "SESSION_COOKIE", "SESSION_COOKIE_JAR", "PAPERCLIP_WORKSPACE_COOKIE_NAME", "MY_KEY_FILE", "PAPERCLIP_UNKNOWN",
      "MY_PASSWORD_FILE", "MY_CREDENTIAL_FILE", "MY_TOKEN_CACHE",
      "PORT", "HOST", "PAPERCLIP_BIND", "PAPERCLIP_BIND_HOST", "PAPERCLIP_PORT", "PAPERCLIP_WORKSPACE_API_KEY"]) {
      expect(deploymentDescriptorSchema.safeParse({ ...base, extraEnv: [name] }).success).toBe(false);
    }
    const approved = Object.fromEntries([
      "PAPERCLIP_SERVER_METRICS", "PAPERCLIP_GIT_RESTORE_POINTS_ENABLED", "PAPERCLIP_GIT_RESTORE_POINT_POLICY",
      "PAPERCLIP_WORKSPACE_REAPER_COOLDOWN_DAYS", "PAPERCLIP_GIT_CACHE_EXPIRATION_ENABLED",
      "PAPERCLIP_GIT_BASE_EXPIRATION_ENABLED", "PAPERCLIP_SKILL_VERSION_RETENTION_ENABLED",
      "PAPERCLIP_NATIVE_HARNESS_BACKUP_EXPIRATION_ENABLED", "PAPERCLIP_TASK_DIRECTORY_RETENTION_ENABLED",
      "HEARTBEAT_SCHEDULER_ENABLED", "PAPERCLIP_AUTH_RATE_LIMIT_ENABLED", "PAPERCLIP_ENABLE_COMPANY_DELETION",
      "PAPERCLIP_LOG_LEVEL",
      "PAPERCLIP_CHAT_WEBHOOK_PUBLIC_URL", "PAPERCLIP_HIDDEN_SETTINGS", "PAPERCLIP_SETTING_DEFAULTS",
      "TRUST_PROXY", "GNUPGHOME", "EXTRA_NOTE",
      "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0",
      "PAPERCLIP_SECRETS_AWS_DEPLOYMENT_ID", "PAPERCLIP_SECRETS_AWS_KMS_KEY_ID", "AWS_REGION",
    ].map(key => [key, "fixture"]));
    const ambientOnly = deploymentEnvironment(deploymentDescriptorSchema.parse(base), approved);
    for (const key of Object.keys(approved)) expect(ambientOnly).not.toHaveProperty(key);
    const descriptor = deploymentDescriptorSchema.parse({ ...base, extraEnv: Object.keys(approved) });
    const env = deploymentEnvironment(descriptor, {
      ...approved, PAPERCLIP_MANAGED_CONFIG: "ambient", PAPERCLIP_AGENT_JWT_SECRET: "ambient",
      PAPERCLIP_WORKSPACE_API_KEY: "ambient", NODE_OPTIONS: "ambient", UNRELATED: "ambient",
    });
    expect(env).toMatchObject({ ...approved, PAPERCLIP_DECLARATIVE_MANAGED_CONFIG: raw });
    expect(isCloudManagedInstance(env)).toBe(false);
    expect(getManagedInstanceConfig(env)).toMatchObject({ features: { enableStatusCards: true }, plugins: { autoInstall: ["kubernetes"] } });
    expect(managedPluginWorkerEnvGrant("paperclip.kubernetes-sandbox-provider", env)).toEqual(["FIXTURE_NOTE"]);
    expect(managedPluginEnabledCompanies("paperclip.kubernetes-sandbox-provider", env)).toEqual([companyId]);
    expect(Object.values(env)).not.toContain("ambient");
    writeFileSync(managedConfigFile, "invalid, possibly sensitive contents");
    expect(() => deploymentEnvironment(descriptor, {})).toThrow("does not match the managed config contract");
  });
  it("rejects app and migration connection credentials for embedded PostgreSQL", () => {
    const home = mkdtempSync(join(tmpdir(), "paperclip-embedded-descriptor-")); dirs.push(home);
    const configFile = join(home, "config.json"), file = join(home, "deployment.json");
    writeFileSync(configFile, JSON.stringify({
      $meta: { version: 1, updatedAt: new Date().toISOString(), source: "configure" },
      database: { mode: "embedded-postgres" }, server: {}, logging: { mode: "file" }, telemetry: { enabled: false },
    }));
    const descriptor = { version: 1, home, instance: "one", configFile,
      embedded: { user: "paperclip", database: "paperclip", passwordFile: join(home, "password") } };
    for (const credential of ["database", "migration"]) {
      writeFileSync(file, JSON.stringify({ ...descriptor, serverCredentials: { auth: join(home, "auth"), [credential]: join(home, credential) } }));
      expect(() => loadDeploymentDescriptor(file)).toThrow("cannot declare external database or migration credentials");
    }
  });
  it("pins the agent API URL from the descriptor and ignores the ambient one", () => {
    const d = mkdtempSync(join(tmpdir(), "paperclip-credential-")); dirs.push(d);
    const file = join(d, "secret"); writeFileSync(file, "x".repeat(32), { mode: 0o600 });
    const base = { version: 1 as const, home: d, instance: "one", configFile: "/config.json", credentialFiles: {}, serverCredentials: { auth: file } };
    expect(deploymentEnvironment({ ...base, apiUrl: "http://127.0.0.1:3117" }, { PAPERCLIP_API_URL: "https://elsewhere.example" }).PAPERCLIP_API_URL).toBe("http://127.0.0.1:3117");
    expect(deploymentEnvironment(base, { PAPERCLIP_API_URL: "https://elsewhere.example" }).PAPERCLIP_API_URL).toBeUndefined();
  });
  it("refuses public credentials with redacted errors", () => {
    const d = mkdtempSync(join(tmpdir(), "paperclip-credential-")); dirs.push(d);
    const file = join(d, "secret"); writeFileSync(file, "do-not-print", { mode: 0o644 });
    chmodSync(file, 0o644);
    expect(() => readCredential(file)).toThrow("publicly readable");
    try { readCredential(file); } catch (e) { expect(String(e)).not.toContain("do-not-print"); }
  });
  it("rejects unknown config fields instead of silently preserving typos", () => {
    expect(() => validateDeploymentConfig({ server: { porrt: 3100 } })).toThrow("server.porrt");
  });
  it("requires an explicit, strict Atlas admission policy, including for a closed Board", () => {
    const descriptor = { version: 1, home: "/var/lib/paperclip", instance: "one", configFile: "/config.json", executionProfile: "atlas-ssh" };
    for (const policy of [undefined, {}, { admissions: null }, { admissions: [{}] }, { admissions: [], fallback: "local" }]) {
      expect(deploymentDescriptorSchema.safeParse({ ...descriptor, atlasExecutionPolicy: policy }).success).toBe(false);
    }
    expect(deploymentDescriptorSchema.safeParse({ ...descriptor, atlasExecutionPolicy: { admissions: [] } }).success).toBe(true);
    expect(deploymentDescriptorSchema.safeParse({ ...descriptor, executionProfile: "trusted-local" }).success).toBe(true);
    expect(deploymentDescriptorSchema.safeParse({ ...descriptor, executionProfile: "remote-only" }).success).toBe(true);
  });

  it("keeps the separate Atlas M3 and Canicode signing keys in controller policy, not the child environment", () => {
    const home = mkdtempSync(join(tmpdir(), "paperclip-m3-key-")); dirs.push(home);
    const base = { version: 1 as const, home: "/var/lib/paperclip", instance: "one", configFile: "/config.json",
      credentialFiles: {}, serverCredentials: {} };
    const policy = { admissions: [], m3AdmissionPrivateKeyFile: join(home, "m3-signing-key"),
      canicodeAdmissionPrivateKeyFile: join(home, "canicode-signing-key") };
    const inherited = { PAPERCLIP_M3_ADMISSION_PRIVATE_KEY_FILE: "/run/paperclip/alternate-key",
      PAPERCLIP_CANICODE_ADMISSION_PRIVATE_KEY_FILE: "/run/paperclip/alternate-canicode-key" };
    const descriptor = { ...base, executionProfile: "atlas-ssh" as const, atlasExecutionPolicy: policy };
    for (const key of ["m3AdmissionPrivateKeyFile", "canicodeAdmissionPrivateKeyFile"] as const) {
      for (const bad of ["relative.pem", "/nix/store", "/nix/store/signing-key"]) {
        expect(deploymentDescriptorSchema.safeParse({ ...descriptor, atlasExecutionPolicy: { ...policy, [key]: bad } }).success)
          .toBe(false);
      }
    }
    const preflight = () => deploymentEnvironment(deploymentDescriptorSchema.parse(descriptor), inherited);
    expect(preflight).toThrow("protected Ed25519 admission private key");
    writeFileSync(policy.m3AdmissionPrivateKeyFile, "not a private key", { mode: 0o600 });
    writeFileSync(policy.canicodeAdmissionPrivateKeyFile, privateKeyPem("ed25519"), { mode: 0o600 });
    expect(preflight).toThrow("protected Ed25519 admission private key");
    writeFileSync(policy.m3AdmissionPrivateKeyFile, privateKeyPem("x25519"));
    expect(preflight).toThrow("protected Ed25519 admission private key");
    writeFileSync(policy.m3AdmissionPrivateKeyFile, privateKeyPem("ed25519"));
    chmodSync(policy.m3AdmissionPrivateKeyFile, 0o640);
    expect(preflight).toThrow("protected Ed25519 admission private key");
    chmodSync(policy.m3AdmissionPrivateKeyFile, 0o600);
    chmodSync(policy.canicodeAdmissionPrivateKeyFile, 0o640);
    expect(preflight).toThrow("protected Ed25519 admission private key");
    chmodSync(policy.canicodeAdmissionPrivateKeyFile, 0o600);
    try {
      const env = preflight();
      for (const key of Object.keys(inherited)) expect(env).not.toHaveProperty(key);
      expect(atlasExecutionPolicy()).toMatchObject(policy);
      deploymentEnvironment({ ...descriptor, atlasExecutionPolicy: { admissions: [] } }, inherited);
      expect(atlasExecutionPolicy()?.m3AdmissionPrivateKeyFile).toBeUndefined();
      expect(atlasExecutionPolicy()?.canicodeAdmissionPrivateKeyFile).toBeUndefined();
    } finally {
      deploymentEnvironment(base, {});
    }
  });

  it("admits only explicit, strictly pinned Atlas OpenCode bindings", () => {
    const descriptor = { version: 1, home: "/var/lib/paperclip", instance: "one", configFile: "/config.json",
      executionProfile: "atlas-ssh", credentialFiles: { worker: "/run/paperclip/key" } };
    const binding = {
      companyId: "01c386b4-02a5-4071-9e07-bea5d4f2824d", agentId: "978d03ab-e5da-44f8-9b88-2f614bf5f047",
      environmentId: "91b06dd5-36df-45f8-94aa-d63c03436aeb", workspaceClass: "copy-scratch",
      command: "/worker/opencode", sshExecutable: "/bin/ssh", remoteWorkspacePath: "/worker/scratch",
      host: "::1", port: 2222, username: "worker", privateKeyCredential: "worker",
      hostKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${"A".repeat(43)}`,
      adapterType: "opencode_local", standalone: true, model: "openrouter/provider/model:fast", variant: "high",
    };
    const accepts = (...admissions: unknown[]) =>
      deploymentDescriptorSchema.safeParse({ ...descriptor, atlasExecutionPolicy: { admissions } }).success;
    expect(accepts(binding)).toBe(true);
    const instructionsFilePath = `/nix/store/${"a".repeat(32)}-paperclip-phemus-outreach.md`;
    expect(accepts({ ...binding, instructionsFilePath })).toBe(true);
    expect(accepts({ ...binding, instructionsFilePath: `/nix/store/${"a".repeat(32)}-paperclip-v1=2?ok.md` })).toBe(true);
    for (const invalid of [
      "/etc/passwd", "instructions.md", instructionsFilePath.slice(1),
      `${instructionsFilePath}/child.md`, `/nix/store/../store/${instructionsFilePath.split("/").at(-1)}`,
      instructionsFilePath.replace("a".repeat(32), "e".repeat(32)),
    ]) expect(accepts({ ...binding, instructionsFilePath: invalid }), invalid).toBe(false);
    for (const change of [
      { standalone: undefined }, { standalone: false }, { model: undefined }, { model: "bare" }, { model: "/model" },
      { model: "provider/" }, { model: "provider/model\n" }, { model: "provider/model#low" }, { variant: undefined },
      { variant: "" }, { variant: "high medium" }, { variant: "high#low" }, { variant: "high\u007f" },
      { managedService: true }, { extraArgs: [] },
      { env: {} }, { adapterType: "claude_local" }, { privateKeyCredential: "unbound" }, { host: "192.0.2.1" },
      { command: "/worker/../opencode" }, { username: "root" }, { hostKey: `${binding.hostKey} comment` },
    ]) expect(accepts({ ...binding, ...change }), JSON.stringify(change)).toBe(false);
    expect(accepts(binding, binding)).toBe(false);
  });

  it("admits only explicit, strictly pinned Atlas Gemini agy bindings", () => {
    const descriptor = { version: 1, home: "/var/lib/paperclip", instance: "one", configFile: "/config.json",
      executionProfile: "atlas-ssh", credentialFiles: { worker: "/run/paperclip/key" } };
    const binding = {
      companyId: "01c386b4-02a5-4071-9e07-bea5d4f2824d", agentId: "978d03ab-e5da-44f8-9b88-2f614bf5f047",
      environmentId: "91b06dd5-36df-45f8-94aa-d63c03436aeb", workspaceClass: "copy-scratch",
      command: "/worker/agy", sshExecutable: "/bin/ssh", remoteWorkspacePath: "/worker/scratch",
      host: "127.0.0.1", port: 2222, username: "worker", privateKeyCredential: "worker",
      hostKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${"A".repeat(43)}`,
      adapterType: "gemini_local", cliFlavor: "agy", model: "gemini-4-neon-high",
    };
    const accepts = (...admissions: unknown[]) =>
      deploymentDescriptorSchema.safeParse({ ...descriptor, atlasExecutionPolicy: { admissions } }).success;
    expect(accepts(binding)).toBe(true);
    expect(accepts({ ...binding, dangerouslySkipPermissions: false })).toBe(true);
    expect(accepts({ ...binding, dangerouslySkipPermissions: true })).toBe(true);
    for (const change of [
      { dangerouslySkipPermissions: "true" }, { dangerouslySkipPermissions: null },
      { cliFlavor: undefined }, { cliFlavor: "gemini" }, { cliFlavor: "acp" },
      { model: undefined }, { model: "auto" }, { model: "claude-opus-5-5-max" },
      { model: "-gemini-4-neon-high" }, { model: "google/gemini-4-neon-high" },
      { model: "gemini-4-neon-high#high" }, { model: "gemini-4-neon-high\n" },
      { model: `gemini-${"a".repeat(130)}` },
      { standalone: true }, { variant: "high" }, { sandbox: true }, { extraArgs: [] },
      { env: {} }, { adapterType: "claude_local" }, { privateKeyCredential: "unbound" },
      { host: "192.0.2.1" }, { command: "/worker/../agy" }, { username: "root" },
    ]) expect(accepts({ ...binding, ...change }), JSON.stringify(change)).toBe(false);
    expect(accepts(binding, binding)).toBe(false);
  });

  it("allows local M3 and SSH admissions together without waiving the SSH credential", () => {
    const descriptor = { version: 1, home: "/var/lib/paperclip", instance: "one", configFile: "/config.json", executionProfile: "atlas-ssh" };
    const identity = {
      companyId: "01c386b4-02a5-4071-9e07-bea5d4f2824d", agentId: "978d03ab-e5da-44f8-9b88-2f614bf5f047",
      environmentId: "91b06dd5-36df-45f8-94aa-d63c03436aeb",
    };
    const m3 = {
      ...identity, adapterType: "t3code_local", command: "/opt/m3/bin/m3", baseDir: "/var/lib/m3",
      provider: "codex", model: "vendor/gpt-5.5", options: { fast: true, thought_level: "high" },
      allowedWorkspaceRoots: ["/srv/workspace"],
    };
    const ssh = {
      ...identity, agentId: "5fd7a6a4-7e54-4970-830d-0a57b457dc87", adapterType: "claude_local", workspaceClass: "copy-scratch",
      command: "/worker/claude", sshExecutable: "/bin/ssh", remoteWorkspacePath: "/worker/scratch",
      host: "127.0.0.1", port: 2222, username: "worker", privateKeyCredential: "worker",
      hostKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${"A".repeat(43)}`,
    };
    const m3AdmissionPrivateKeyFile = "/run/paperclip/m3-signing-key";
    const accepts = (admissions: unknown[], credentialFiles = {}, key: string | null = m3AdmissionPrivateKeyFile) =>
      deploymentDescriptorSchema.safeParse({ ...descriptor, atlasExecutionPolicy: { admissions, m3AdmissionPrivateKeyFile: key ?? undefined }, credentialFiles }).success;
    expect(accepts([m3], {}, null)).toBe(false);
    expect(accepts([ssh], { worker: "/run/paperclip/key" }, null)).toBe(true);
    expect(accepts([m3])).toBe(true);
    expect(accepts([m3, ssh])).toBe(false);
    expect(accepts([m3, ssh], { worker: "/run/paperclip/key" })).toBe(true);
    expect(accepts([m3, { ...ssh, privateKeyCredential: undefined }], { worker: "/run/paperclip/key" })).toBe(false);
    const normalized = deploymentDescriptorSchema.parse({
      ...descriptor, atlasExecutionPolicy: { m3AdmissionPrivateKeyFile, admissions: [{ ...m3, options: { " fast ": " true ", thought_level: " high " } }] },
    }).atlasExecutionPolicy!.admissions[0];
    expect(normalized).toMatchObject({ options: { fast: true, thought_level: "high" } });
    expect(accepts([{ ...m3, command: "/opt/canicode/C2.EXE", product: "canicode" }])).toBe(false);
    const assignedWorktrees = {
      projectId: "37627663-6988-49d5-9725-9415a706e492", issueIds: ["a7518376-0038-4d53-a165-58fb26d7783f"],
      source: "/srv/workspace/source", parent: "/srv/workspace/assigned",
    };
    expect(accepts([{ ...m3, assignedWorktrees }])).toBe(false);
    expect(deploymentDescriptorSchema.safeParse({
      ...descriptor,
      atlasExecutionPolicy: {
        admissions: [{ ...m3, command: "/opt/canicode/C2.EXE", product: "canicode", assignedWorktrees }],
        canicodeAdmissionPrivateKeyFile: "/run/paperclip/canicode-signing-key",
      },
    }).success).toBe(true);
    for (const change of [
      { environmentId: "local" }, { host: "127.0.0.1" }, { privateKeyCredential: "worker" }, { baseDir: "relative" },
      { baseDir: "/nix/store" }, { provider: "codex fast" }, { model: "-fast" }, { model: "vendor/" }, { model: "model#high" },
      { options: { "bad=key": true } }, { options: { fast: 1 } }, { options: { fast: "" } }, { allowedWorkspaceRoots: [] },
      { options: { fast: " " } }, { options: { fast: "no\0nul" } }, { options: { fast: true, " fast ": false } },
      { allowedWorkspaceRoots: ["/"] }, { allowedWorkspaceRoots: ["/srv/../etc"] }, { allowedWorkspaceRoots: ["/nix/store/foo"] },
      { instructionsFilePath: "/tmp/agent.md" },
      { product: "canicode" }, { canicodeEnvironmentId: "canicode-daemon" },
    ]) expect(accepts([{ ...m3, ...change }]), JSON.stringify(change)).toBe(false);
  });

  it("pins live Atlas workspace roots even if the configured alias is retargeted", () => {
    const home = mkdtempSync(join(tmpdir(), "paperclip-atlas-policy-"));
    dirs.push(home);
    const original = join(home, "original"), outside = join(home, "outside"), alias = join(home, "alias");
    mkdirSync(original); mkdirSync(outside); symlinkSync(original, alias);
    const auth = join(home, "auth");
    writeFileSync(auth, "x".repeat(32), { mode: 0o600 });
    const launcher = join(home, "m3");
    writeFileSync(launcher, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const base = { version: 1 as const, home, instance: "one", configFile: "/config.json", credentialFiles: {}, serverCredentials: { auth } };
    const descriptor = deploymentDescriptorSchema.parse({
      ...base, executionProfile: "atlas-ssh", atlasExecutionPolicy: { m3AdmissionPrivateKeyFile: join(home, "signing-key"), admissions: [{
        companyId: "01c386b4-02a5-4071-9e07-bea5d4f2824d", agentId: "978d03ab-e5da-44f8-9b88-2f614bf5f047",
        environmentId: "91b06dd5-36df-45f8-94aa-d63c03436aeb", adapterType: "t3code_local",
        command: launcher, baseDir: home, provider: "codex", model: "vendor/model", allowedWorkspaceRoots: [alias],
      }] },
    });
    writeFileSync(join(home, "signing-key"), privateKeyPem("ed25519"), { mode: 0o600 });
    try {
      deploymentEnvironment(descriptor, {});
      const admission = atlasExecutionPolicy()?.admissions[0];
      if (!admission || !isAtlasT3CodeAdmission(admission)) throw new Error("Missing live M3 admission");
      expect(admission.allowedWorkspaceRoots).toEqual([realpathSync(original)]);
      unlinkSync(alias); symlinkSync(outside, alias);
      expect(prepareAtlasT3Target(admission, original, "lease").workspaceRealization.authoritativeRoot).toBe(realpathSync(original));
      expect(() => prepareAtlasT3Target(admission, alias, "lease")).toThrow("allowed workspace root");
      unlinkSync(alias);
      expect(() => deploymentEnvironment(descriptor, {})).toThrow(/ENOENT/);
    } finally {
      deploymentEnvironment(base, {});
    }
  });

  it("starts with an unavailable Canicode launcher and fails only that binding at probe time", async () => {
    const home = mkdtempSync(join(tmpdir(), "paperclip-atlas-unavailable-"));
    dirs.push(home);
    const workspace = join(home, "workspace"), m3 = join(home, "m3"), canicode = join(home, "canicode");
    const key = join(home, "admission.pem");
    mkdirSync(workspace);
    writeFileSync(m3, "#!/bin/sh\nprintf '[]\\n'\n", { mode: 0o700 });
    writeFileSync(key, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const base = { version: 1 as const, home, instance: "one", configFile: "/config.json", credentialFiles: {}, serverCredentials: {} };
    const common = { companyId: "01c386b4-02a5-4071-9e07-bea5d4f2824d", environmentId: "91b06dd5-36df-45f8-94aa-d63c03436aeb",
      adapterType: "t3code_local", baseDir: home, provider: "ohmypi", model: "openai-codex/gpt-6.2-sol", allowedWorkspaceRoots: [workspace] };
    try {
      deploymentEnvironment(deploymentDescriptorSchema.parse({
        ...base, executionProfile: "atlas-ssh", atlasExecutionPolicy: {
          admissions: [{ ...common, command: canicode, agentId: "978d03ab-e5da-44f8-9b88-2f614bf5f047" },
            { ...common, command: m3, agentId: "5fd7a6a4-7e54-4970-830d-0a57b457dc87" }],
          m3AdmissionPrivateKeyFile: key, canicodeAdmissionPrivateKeyFile: key,
        },
      }), {});
      const bindings = atlasExecutionPolicy()!.admissions.filter(isAtlasT3CodeAdmission);
      expect(bindings.map(binding => binding.command)).toEqual([canicode, m3]);
      const results = await Promise.all(bindings.map(binding => testEnvironment({
        companyId: binding.companyId, adapterType: "t3code_local",
        config: { ...pinnedAtlasT3Config(binding, {}, workspace), ...atlasSignedAdmissionConfig(binding) },
      })));
      expect(results).toMatchObject([
        { status: "fail", checks: [{ code: "t3code_admission_unverified", message: "Admission launcher must be a regular executable file" }] },
        { status: "pass" },
      ]);
    } finally {
      deploymentEnvironment(base, {});
    }
  });
});
