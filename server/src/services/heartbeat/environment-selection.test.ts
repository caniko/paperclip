import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agents, companies, createDb, deploymentResources, environments, environmentLeases, executionWorkspaces, heartbeatRuns, issues, projects, projectWorkspaces, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, type Db } from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { AtlasM3CheckoutBusyError, EnvironmentCapacityExhaustedError, environmentService } from "../environments.js";
import { executionWorkspaceService } from "../execution-workspaces.js";
import { instanceSettingsService } from "../instance-settings.js";
import { resolveSshAuthenticationBeforeRouting, selectHeartbeatEnvironment, selectHeartbeatOverflowEnvironmentId, type HeartbeatEnvironmentSelectionInput } from "./environment-selection.js";
import { acquireAtlasExecution, assertAtlasDispatch, assertAtlasEnvironment, assertAtlasWorktreePaths, atlasAdmissionForAgent, materializeAtlasTaskDirectory, pinnedAtlasT3Config, prepareAtlasScratch, prepareAtlasT3Target, resolveAtlasT3Workspace } from "./atlas-execution.js";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { atlasExecutionPolicy, type AtlasAdmission } from "../../deployment/runtime.js";
import type { Environment, EnvironmentLease } from "@paperclipai/shared";

vi.mock("../../deployment/runtime.js", async (original) => ({
  ...await original<typeof import("../../deployment/runtime.js")>(),
  atlasExecutionPolicy: vi.fn(() => null),
}));

it("checks the same Atlas OpenCode pins at declaration and final dispatch", () => {
  const binding: AtlasAdmission = {
    companyId: randomUUID(), agentId: randomUUID(), environmentId: randomUUID(), adapterType: "opencode_local",
    host: "127.0.0.1", port: 2222, username: "worker", hostKey: "ssh-ed25519 fixture", privateKeyCredential: "worker-key",
    workspaceClass: "copy-scratch", remoteWorkspacePath: "/worker/work", command: "/worker/opencode", sshExecutable: "/bin/ssh",
    standalone: true, model: "provider/model", variant: "high",
  };
  const config = { engine: "cli", command: binding.command, standalone: true, model: binding.model, variant: binding.variant };
  const agent = { id: binding.agentId, companyId: binding.companyId, adapterType: binding.adapterType,
    defaultEnvironmentId: binding.environmentId, adapterConfig: config, runtimeConfig: {} };
  const cwd = "/controller/scratch";
  const { host, port, username, remoteWorkspacePath: remoteCwd } = binding;
  const target = { kind: "remote", transport: "ssh", environmentId: binding.environmentId, leaseId: randomUUID(), remoteCwd,
    spec: { host, port, username, remoteCwd, remoteWorkspacePath: remoteCwd, workspaceRealizationMode: "copy",
      knownHosts: `[${host}]:${port} ${binding.hostKey}`, strictHostKeyChecking: true, privateKey: "fixture",
      atlas: { sshExecutable: binding.sshExecutable, scratchDir: cwd } },
  } as const satisfies AdapterExecutionTarget;
  vi.mocked(atlasExecutionPolicy).mockReturnValue({ admissions: [binding], home: "/controller", credentialFiles: {} });
  try {
    expect(atlasAdmissionForAgent(agent, agent.companyId)).toBe(binding);
    expect(() => assertAtlasDispatch(binding, target, { ...config, env: {} }, cwd)).not.toThrow();
    expect(() => assertAtlasDispatch(binding, { kind: "local", environmentId: binding.environmentId, leaseId: target.leaseId }, { ...config, env: {} }, cwd))
      .toThrow("Final Atlas dispatch");
    for (const change of [
      { command: undefined }, { command: "/other/opencode" }, { standalone: undefined }, { standalone: false },
      { model: undefined }, { model: "provider/other" }, { variant: undefined }, { variant: "low" },
      { managedService: true }, { managedAiConnection: true }, { extraArgs: [] }, { args: [] },
      { provider: "elsewhere" }, { config: {} }, { baseUrl: "http://example.invalid" }, { xdgConfigHome: "/elsewhere" },
      { instructionsFilePath: "/etc/passwd" }, { env: { OPENAI_API_KEY: "fixture" } },
    ]) {
      const drifted = { ...config, ...change };
      expect(() => atlasAdmissionForAgent({ ...agent, adapterConfig: drifted }, agent.companyId)).toThrow("No qualified Atlas");
      expect(() => assertAtlasDispatch(binding, target, drifted, cwd)).toThrow("Final Atlas dispatch");
    }
    expect(() => atlasAdmissionForAgent({ ...agent, adapterConfig: { ...config, env: {} } }, agent.companyId)).toThrow();
    expect(() => assertAtlasDispatch(binding, target, { ...config, env: [] }, cwd)).toThrow();
    for (const drifted of [
      { ...target, leaseId: null }, { ...target, environmentId: randomUUID() }, { ...target, remoteCwd: "/other" },
      { ...target, spec: { ...target.spec, knownHosts: "different" } },
      { ...target, spec: { ...target.spec, atlas: { ...target.spec.atlas, probe: true as const } } },
    ]) expect(() => assertAtlasDispatch(binding, drifted, config, cwd)).toThrow("Final Atlas dispatch");
  } finally {
    vi.mocked(atlasExecutionPolicy).mockReturnValue(null);
  }
});

it("checks the same Atlas Gemini agy pins at declaration and final dispatch", () => {
  const binding: AtlasAdmission = {
    companyId: randomUUID(), agentId: randomUUID(), environmentId: randomUUID(), adapterType: "gemini_local",
    host: "127.0.0.1", port: 2222, username: "worker", hostKey: "ssh-ed25519 fixture", privateKeyCredential: "worker-key",
    workspaceClass: "copy-scratch", remoteWorkspacePath: "/worker/work", command: "/worker/agy", sshExecutable: "/bin/ssh",
    cliFlavor: "agy", model: "gemini-4-neon-high",
  };
  const config = { engine: "cli", command: binding.command, cliFlavor: "agy", model: binding.model };
  const agent = { id: binding.agentId, companyId: binding.companyId, adapterType: binding.adapterType,
    defaultEnvironmentId: binding.environmentId, adapterConfig: config, runtimeConfig: {} };
  const cwd = "/controller/scratch";
  const { host, port, username, remoteWorkspacePath: remoteCwd } = binding;
  const target = { kind: "remote", transport: "ssh", environmentId: binding.environmentId, leaseId: randomUUID(), remoteCwd,
    spec: { host, port, username, remoteCwd, remoteWorkspacePath: remoteCwd, workspaceRealizationMode: "copy",
      knownHosts: `[${host}]:${port} ${binding.hostKey}`, strictHostKeyChecking: true, privateKey: "fixture",
      atlas: { sshExecutable: binding.sshExecutable, scratchDir: cwd } },
  } as const satisfies AdapterExecutionTarget;
  vi.mocked(atlasExecutionPolicy).mockReturnValue({ admissions: [binding], home: "/controller", credentialFiles: {} });
  try {
    expect(atlasAdmissionForAgent(agent, agent.companyId)).toBe(binding);
    expect(() => assertAtlasDispatch(binding, target, { ...config, env: {} }, cwd)).not.toThrow();
    expect(() => assertAtlasDispatch(binding, { kind: "local", environmentId: binding.environmentId, leaseId: target.leaseId }, { ...config, env: {} }, cwd))
      .toThrow("Final Atlas dispatch");
    for (const change of [
      { engine: "acp" }, { engine: undefined }, { command: undefined }, { command: "/other/agy" },
      { cliFlavor: undefined }, { cliFlavor: "gemini" }, { model: undefined }, { model: "gemini-3.8-flash" },
      { dangerouslySkipPermissions: true }, { dangerouslySkipPermissions: false }, { dangerouslySkipPermissions: "true" },
      { sandbox: true }, { extraArgs: [] }, { args: [] }, { agentCommand: "/other/acp" },
      { managedAiConnection: true }, { instructionsFilePath: "/etc/passwd" }, { cwd: "/elsewhere" },
      { env: { GEMINI_API_KEY: "fixture" } },
    ]) {
      const drifted = { ...config, ...change };
      expect(() => atlasAdmissionForAgent({ ...agent, adapterConfig: drifted }, agent.companyId)).toThrow("No qualified Atlas");
      expect(() => assertAtlasDispatch(binding, target, drifted, cwd)).toThrow("Final Atlas dispatch");
    }
    expect(() => atlasAdmissionForAgent({ ...agent, adapterConfig: { ...config, env: {} } }, agent.companyId)).toThrow();
    expect(() => assertAtlasDispatch(binding, target, { ...config, env: [] }, cwd)).toThrow();
    for (const drifted of [
      { ...target, leaseId: null }, { ...target, environmentId: randomUUID() }, { ...target, remoteCwd: "/other" },
      { ...target, spec: { ...target.spec, knownHosts: "different" } },
      { ...target, spec: { ...target.spec, atlas: { ...target.spec.atlas, probe: true as const } } },
      { ...target, spec: { ...target.spec, atlas: { ...target.spec.atlas, dangerouslySkipPermissions: true } } },
    ]) expect(() => assertAtlasDispatch(binding, drifted, config, cwd)).toThrow("Final Atlas dispatch");
    const allowSkipBinding: AtlasAdmission = { ...binding, dangerouslySkipPermissions: true };
    expect(() => assertAtlasDispatch(allowSkipBinding, target, { ...config, env: {} }, cwd)).toThrow("Final Atlas dispatch");
    expect(() => assertAtlasDispatch(
      allowSkipBinding,
      { ...target, spec: { ...target.spec, atlas: { ...target.spec.atlas, dangerouslySkipPermissions: true } } },
      { ...config, env: {} },
      cwd,
    )).not.toThrow();
  } finally {
    vi.mocked(atlasExecutionPolicy).mockReturnValue(null);
  }
});

it("pins instructions only in controller policy and rejects DB instructionsFilePath", async () => {
  const home = await mkdtemp(join(tmpdir(), "paperclip-atlas-pin-"));
  const instructionsFilePath = `/nix/store/${"a".repeat(32)}-paperclip-phemus-outreach.md`;
  const binding: AtlasAdmission = {
    companyId: randomUUID(), agentId: randomUUID(), environmentId: randomUUID(), adapterType: "claude_local",
    host: "127.0.0.1", port: 2222, username: "worker", hostKey: "ssh-ed25519 fixture", privateKeyCredential: "worker-key",
    workspaceClass: "copy-scratch", remoteWorkspacePath: "/worker/work", command: "/worker/claude", sshExecutable: "/bin/ssh",
    instructionsFilePath,
  };
  const config = { engine: "cli", command: binding.command };
  const agent = { id: binding.agentId, companyId: binding.companyId, adapterType: binding.adapterType,
    defaultEnvironmentId: binding.environmentId, adapterConfig: config, runtimeConfig: {} };
  const credential = join(home, "key");
  const policy = { home, credentialFiles: { "worker-key": credential } };
  try {
    await writeFile(credential, "fixture key", { mode: 0o600 });
    vi.mocked(atlasExecutionPolicy).mockReturnValue({ ...policy, admissions: [binding] });
    const admitted = atlasAdmissionForAgent(agent, agent.companyId);
    expect(admitted).toBe(binding);
    const target = { ...await prepareAtlasScratch(binding), leaseId: randomUUID() };
    const cwd = target.spec.atlas.scratchDir;
    expect(target.spec.atlas.instructionsFilePath).toBe(instructionsFilePath);
    expect(() => assertAtlasDispatch(binding, target, { ...config, env: {} }, cwd)).not.toThrow();
    expect(() => assertAtlasDispatch(binding, { kind: "local", environmentId: binding.environmentId, leaseId: target.leaseId }, { ...config, env: {} }, cwd))
      .toThrow("Final Atlas dispatch");

    for (const dbPath of [instructionsFilePath, "/etc/passwd", `/nix/store/${"b".repeat(32)}-different.md`]) {
      const driftedConfig = { ...config, instructionsFilePath: dbPath };
      expect(() => atlasAdmissionForAgent({ ...agent, adapterConfig: driftedConfig }, agent.companyId)).toThrow(expect.objectContaining({ status: 403 }));
      expect(() => assertAtlasDispatch(binding, target, driftedConfig, cwd)).toThrow(expect.objectContaining({ status: 403 }));
    }
    for (const driftedPath of [undefined, "/etc/passwd", `/nix/store/${"b".repeat(32)}-different.md`]) {
      const driftedTarget = { ...target, spec: { ...target.spec, atlas: { ...target.spec.atlas, instructionsFilePath: driftedPath } } };
      expect(() => assertAtlasDispatch(binding, driftedTarget, config, cwd)).toThrow(expect.objectContaining({ status: 403 }));
    }

    const unpinned = { ...binding, instructionsFilePath: undefined };
    vi.mocked(atlasExecutionPolicy).mockReturnValue({ ...policy, admissions: [unpinned] });
    const unpinnedTarget = { ...await prepareAtlasScratch(unpinned), leaseId: randomUUID() };
    expect(unpinnedTarget.spec.atlas).not.toHaveProperty("instructionsFilePath");
    expect(() => atlasAdmissionForAgent({ ...agent, adapterConfig: { ...config, instructionsFilePath } }, agent.companyId))
      .toThrow(expect.objectContaining({ status: 403 }));
    expect(() => assertAtlasDispatch(unpinned, target, config, cwd))
      .toThrow(expect.objectContaining({ status: 403 }));
  } finally {
    vi.mocked(atlasExecutionPolicy).mockReturnValue(null);
    await rm(home, { recursive: true, force: true });
  }
});

it("releases an Atlas slot if the actual acquired target differs before preparation", async () => {
  const binding: AtlasAdmission = {
    companyId: "company", agentId: "agent", environmentId: "environment", adapterType: "claude_local",
    host: "127.0.0.1", port: 2222, username: "worker", hostKey: "ssh-ed25519 fixture", privateKeyCredential: "worker-key",
    workspaceClass: "copy-scratch", remoteWorkspacePath: "/worker/work", command: "/worker/claude", sshExecutable: "/bin/ssh",
  };
  const environment: Environment = { id: binding.environmentId, name: "Atlas", description: null, metadata: null,
    createdAt: new Date(), updatedAt: new Date(), driver: "ssh", status: "active", envVars: {}, config: {
    host: binding.host, port: binding.port, username: binding.username, remoteWorkspacePath: binding.remoteWorkspacePath,
    knownHosts: `[${binding.host}]:${binding.port} ${binding.hostKey}`, strictHostKeyChecking: true,
    privateKeyCredential: binding.privateKeyCredential, workspaceRealizationMode: "copy",
  } };
  const getById = vi.fn<() => Promise<Environment | null>>()
    .mockResolvedValueOnce(environment).mockResolvedValueOnce({ ...environment, driver: "local" });
  const releaseLease = vi.fn(async () => null);
  await expect(acquireAtlasExecution({ binding, issueId: null, runId: "run", environments: {
    getById, acquireLease: vi.fn(async () => ({ id: "lease", environmentId: environment.id }) as EnvironmentLease), releaseLease,
  } })).rejects.toThrow("differs from the controller pin");
  expect(releaseLease).toHaveBeenCalledExactlyOnceWith("lease", "failed");
});

it.each([undefined, true, false])("enforces pinned SSH host auth at lease admission (%s)", async (useHostAuth) => {
  const binding: AtlasAdmission = {
    companyId: "company", agentId: "agent", environmentId: "environment", adapterType: "opencode_local",
    host: "127.0.0.1", port: 2222, username: "worker", hostKey: "ssh-ed25519 fixture", privateKeyCredential: "worker-key",
    workspaceClass: "copy-scratch", remoteWorkspacePath: "/worker/work", command: "/worker/opencode", sshExecutable: "/bin/ssh",
    model: "openai/gpt-5.4", variant: "high", standalone: true,
  };
  const environment: Environment = { id: binding.environmentId, name: "Atlas", description: null, metadata: null,
    createdAt: new Date(), updatedAt: new Date(), driver: "ssh", status: "active", envVars: {}, config: {
    host: binding.host, port: binding.port, username: binding.username, remoteWorkspacePath: binding.remoteWorkspacePath,
    knownHosts: `[${binding.host}]:${binding.port} ${binding.hostKey}`, strictHostKeyChecking: true,
    privateKeyCredential: binding.privateKeyCredential, ...(useHostAuth === undefined ? {} : { useHostAuth }),
  } };
  const now = new Date();
  const acquireLease = vi.fn(async (): Promise<EnvironmentLease> => ({
    id: "lease", companyId: binding.companyId, environmentId: binding.environmentId, heartbeatRunId: "run",
    provider: "ssh", status: "active", leasePolicy: "ephemeral", providerLeaseId: null,
    executionWorkspaceId: null, issueId: null, expiresAt: null, releasedAt: null, failureReason: null, cleanupStatus: null,
    acquiredAt: now, lastUsedAt: now, createdAt: now, updatedAt: now,
    metadata: { driver: "ssh", agentId: binding.agentId, remoteCwd: binding.remoteWorkspacePath },
  }));
  const run = acquireAtlasExecution({ binding, issueId: null, runId: "run", environments: {
    getById: async () => environment, acquireLease, releaseLease: vi.fn(async () => null),
  } });
  if (useHostAuth === false) {
    await expect(run).rejects.toThrow("differs from the controller pin");
    expect(acquireLease).not.toHaveBeenCalled();
  } else {
    await expect(run).resolves.toMatchObject({ environment: { id: binding.environmentId }, lease: { id: "lease" } });
  }
});

it("admits only the pinned M3 config and checks workspace containment again at dispatch", async () => {
  const home = await mkdtemp(join(tmpdir(), "paperclip-atlas-m3-"));
  const root = join(home, "work");
  const cwd = join(root, "nested");
  const outside = join(home, "work-sibling");
  const link = join(root, "escape");
  const binding: AtlasAdmission = {
    companyId: randomUUID(), agentId: randomUUID(), environmentId: randomUUID(), adapterType: "t3code_local",
    command: "/fixture/bin/m3", baseDir: join(home, "m3-native"), provider: "codex", model: "vendor/model",
    options: { fast: false, thought_level: "high" }, allowedWorkspaceRoots: [root],
    instructionsFilePath: `/nix/store/${"a".repeat(32)}-m3-agent.md`,
  };
  vi.mocked(atlasExecutionPolicy).mockReturnValue({ admissions: [binding], home, credentialFiles: {} });
  try {
    await mkdir(cwd, { recursive: true });
    await mkdir(outside);
    await symlink(outside, link);
    const saved = { ...pinnedAtlasT3Config(binding, { cwd, timeoutSec: 30, graceSec: 8 }),
      options: { thought_level: " high ", " fast ": "false" }, env: { M3CODE_BASE_DIR: binding.baseDir } };
    const canonical = await realpath(cwd);
    const config = pinnedAtlasT3Config(binding, saved, canonical);
    const agent = { id: binding.agentId, companyId: binding.companyId, adapterType: binding.adapterType,
      defaultEnvironmentId: binding.environmentId, adapterConfig: saved, runtimeConfig: {} };
    expect(atlasAdmissionForAgent(agent, binding.companyId)).toBe(binding);
    for (const change of [
      { command: "/bin/m3" }, { provider: "other" }, { model: "other" }, { args: [] }, { cwd: "relative" },
      { instructionsFilePath: undefined }, { options: { fast: "true", thought_level: "high" } },
      { enforcePinnedSession: true }, { allowedWorkspaceRoots: binding.allowedWorkspaceRoots },
      { env: { T3CODE_HOME: "/wrong" } }, { env: { OPENAI_API_KEY: "unexpected" } },
      { env: { T3CODE_SERVER_URL: "https://example.invalid" } },
    ]) expect(() => atlasAdmissionForAgent({ ...agent, adapterConfig: { ...saved, ...change } }, binding.companyId))
      .toThrow("No qualified Atlas");
    const noOptions = { ...binding, options: undefined };
    vi.mocked(atlasExecutionPolicy).mockReturnValue({ admissions: [noOptions], home, credentialFiles: {} });
    expect(atlasAdmissionForAgent({ ...agent, adapterConfig: { ...saved, options: {} } }, binding.companyId)).toBe(noOptions);

    const omp = { ...binding, provider: "ohmypi", model: "openai-codex/gpt-6.3-astra", options: { thinking: "medium" } };
    vi.mocked(atlasExecutionPolicy).mockReturnValue({ admissions: [omp], home, credentialFiles: {} });
    const withEffort = (effort: string) => atlasAdmissionForAgent({ ...agent,
      adapterConfig: { ...saved, provider: omp.provider, model: omp.model, options: undefined, effort },
    }, binding.companyId);
    expect(withEffort("medium")).toBe(omp);
    expect(() => withEffort("high")).toThrow("No qualified Atlas");

    const target = prepareAtlasT3Target(binding, cwd, "lease");
    assertAtlasDispatch(binding, target, config, canonical);
    expect(() => assertAtlasDispatch(binding, { ...target, environmentId: randomUUID() }, config, canonical)).toThrow("Final Atlas M3");
    expect(() => assertAtlasDispatch(binding, target, saved, canonical)).toThrow("Final Atlas M3");
    const rootAlias = join(home, "root-alias");
    await symlink(root, rootAlias);
    expect(prepareAtlasT3Target(binding, join(rootAlias, "nested"), "lease"))
      .toMatchObject({ workspaceRealization: { authoritativeRoot: canonical } });
    for (const refused of [outside, link, join(link, "missing"), join(root, "missing")]) {
      expect(() => prepareAtlasT3Target(binding, refused, "lease")).toThrow("allowed workspace root");
    }
    await rm(cwd, { recursive: true });
    await symlink(outside, cwd);
    expect(() => assertAtlasDispatch(binding, target, config, canonical)).toThrow("allowed workspace root");
  } finally {
    vi.mocked(atlasExecutionPolicy).mockReturnValue(null);
    await rm(home, { recursive: true, force: true });
  }
});

it.each([[undefined, 1], [4, 4], [100, 16], [0, 1]])(
  "uses the bounded local M3 reservation cap (%s → %s) and rejects environment drift",
  async (maxConcurrentRuns, expectedCap) => {
  const binding: AtlasAdmission = {
    companyId: randomUUID(), agentId: randomUUID(), environmentId: randomUUID(), adapterType: "t3code_local",
    command: "/fixture/bin/m3", baseDir: "/fixture/m3", provider: "codex", model: "model", allowedWorkspaceRoots: ["/fixture/work"],
  };
  const environment: Environment = { id: binding.environmentId, name: "Atlas M3", description: null, metadata: null,
    createdAt: new Date(), updatedAt: new Date(), driver: "local", status: "active", envVars: {},
    config: maxConcurrentRuns === undefined ? {} : { capacity: { maxConcurrentRuns } } };
  for (const invalid of [{ ...environment, id: randomUUID() }, { ...environment, driver: "ssh" as const }, { ...environment, status: "archived" as const }]) {
    expect(() => assertAtlasEnvironment(binding, invalid)).toThrow("differs from the controller pin");
  }
  const acquireLease = vi.fn(async () => ({ id: "lease", environmentId: environment.id }) as EnvironmentLease);
  const releaseLease = vi.fn(async () => null);
  const cwd = binding.allowedWorkspaceRoots[0]!;
  await expect(acquireAtlasExecution({ binding, issueId: null, runId: "run", environments: {
    acquireLease, releaseLease, getById: vi.fn().mockResolvedValue(environment),
  } })).rejects.toThrow("requires a selected checkout");
  await expect(acquireAtlasExecution({ binding, issueId: null, runId: "run",
    workspace: { issue: undefined, projectId: null, projectWorkspaceId: null, canonicalSourcePath: cwd, cwd, checkoutKey: cwd,
      strategy: "project_primary", worktreeParentDir: null, gitOwnerRoot: null, baseRef: null, branchTemplate: null },
    environments: {
    acquireLease, releaseLease, getById: vi.fn().mockResolvedValueOnce(environment)
      .mockResolvedValueOnce({ ...environment, envVars: { OPENAI_API_KEY: "unexpected" } }),
  } })).rejects.toThrow("differs from the controller pin");
  expect(acquireLease).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    companyId: binding.companyId, environmentId: binding.environmentId, provider: "local", leasePolicy: "ephemeral",
    maxConcurrentRuns: expectedCap,
    atlasM3Workspace: cwd,
    metadata: expect.objectContaining({ driver: "local", atlasM3: true, atlasM3Host: expect.any(String),
      agentId: binding.agentId, stopVerificationRequired: false, stopVerified: false }),
  }));
  expect(releaseLease).toHaveBeenCalledExactlyOnceWith("lease", "failed");
  },
);

const restoration = vi.hoisted(() => ({ removed: false }));
vi.mock("../git-workspace-restoration.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../git-workspace-restoration.js")>();
  return { ...actual, readGitCacheExpiration: (workspace: Parameters<typeof actual.readGitCacheExpiration>[0]) =>
    restoration.removed ? { workspaceRemoved: true } as ReturnType<typeof actual.readGitCacheExpiration> : actual.readGitCacheExpiration(workspace) };
});

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("heartbeat environment selection boundary", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "heartbeat-environment-selection-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "environment-selection");
    await mkdir(resolvePaperclipInstanceRoot(), { recursive: true });
    database = await startEmbeddedPostgresTestDatabase("heartbeat-environment-selection-");
    db = createDb(database.connectionString);
    await db.execute(sql`set client_min_messages = warning`);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
    vi.unstubAllEnvs();
    if (home) await rm(home, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await db.execute(sql`truncate table companies restart identity cascade`);
  });

  async function fixture() {
    const [company] = await db.insert(companies).values({ name: "Environment selection", issuePrefix: "ENV" }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Selecting agent", status: "running", adapterType: "process" }).returning();
    const [project] = await db.insert(projects).values({ companyId: company.id, name: "Project" }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company.id, projectId: project.id, title: "Select this environment", assigneeAgentId: agent.id }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, issueId: issue.id, scopeKind: "issue", status: "running", runtimeMode: "legacy" }).returning();
    const input: HeartbeatEnvironmentSelectionInput = {
      run, agent,
      task: { issueRef: issue, issueContext: issue, issueId: issue.id, executionProjectId: project.id, workspaceProjectContext: { hasWorkspace: false }, boundSourceWorkspace: null, hasSelectedWorkspaceSource: false, taskWorkspaceIntent: null, responsibleUserId: null, context: { issueId: issue.id } },
      policy: {
        trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        requestedExecutionWorkspaceMode: "shared_workspace", isolatedWorkspacesEnabled: true,
        projectExecutionWorkspacePolicy: null, issueExecutionWorkspaceSettings: null,
      },
      config: { config: {}, sourceWorkspaceConfig: {}, issueAssigneeOverrides: null },
      services: { environmentsSvc: environmentService(db), executionWorkspacesSvc: executionWorkspaceService(db), instanceSettings: instanceSettingsService(db), findSharedWorkspaceHolder: vi.fn(async () => null), findExecutionWorkspaceHolder: vi.fn(async () => null) },
    };
    return { input, issue, project };
  }

  it("admits a registered local issue workspace without accepting explicit or provider placement", async () => {
    const { input, issue, project } = await fixture();
    const environment = await environmentService(db).ensureLocalEnvironment(input.agent.companyId);
    const [source] = await db.insert(projectWorkspaces).values({ companyId: input.agent.companyId,
      projectId: project.id, name: "Source", cwd: home, sourceType: "local_path" }).returning();
    await db.update(issues).set({ projectWorkspaceId: source.id }).where(eq(issues.id, issue.id));
    input.task.issueRef!.projectWorkspaceId = source.id;
    input.task.workspaceProjectContext = { hasWorkspace: true };
    input.task.hasSelectedWorkspaceSource = true;
    const binding: AtlasAdmission = {
      adapterType: "t3code_local", companyId: input.agent.companyId, agentId: input.agent.id, environmentId: environment.id,
      command: "/bin/m3", baseDir: home, provider: "codex", model: "model", allowedWorkspaceRoots: [home],
    };
    input.agent = { ...input.agent, adapterType: binding.adapterType, defaultEnvironmentId: environment.id,
      adapterConfig: { command: binding.command, provider: binding.provider, model: binding.model } };
    vi.mocked(atlasExecutionPolicy).mockReturnValue({ admissions: [binding], home, credentialFiles: {} });
    try {
      await expect(selectHeartbeatEnvironment(db, input)).resolves.toMatchObject({ selectedEnvironmentId: environment.id });
      input.task.context.cwd = "/untrusted";
      await expect(selectHeartbeatEnvironment(db, input)).rejects.toThrow("without execution overrides");
      delete input.task.context.cwd;
      input.policy.projectExecutionWorkspacePolicy = { enabled: true, storageProviderPluginId: randomUUID() };
      await expect(selectHeartbeatEnvironment(db, input)).rejects.toThrow("without execution overrides");
    } finally {
      vi.mocked(atlasExecutionPolicy).mockReturnValue(null);
    }
  });

  it("rejects Atlas task_directory inside a Git checkout or with non-0700 prefix permissions", async () => {
    const tmpHome = await mkdtemp(join(tmpdir(), "paperclip-atlas-taskdir-"));
    const gitRoot = join(tmpHome, "git-repo");
    const nestedInGit = join(gitRoot, "sub");
    const cleanRoot = join(tmpHome, "clean-ops");
    const companyId = randomUUID();
    const issueId = randomUUID();
    try {
      await mkdir(nestedInGit, { recursive: true });
      await mkdir(cleanRoot, { recursive: true, mode: 0o700 });
      execFileSync("git", ["init", "-q", "--initial-branch=main", gitRoot], {
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
      });
      const bindingFor = (root: string) => ({
        companyId,
        agentId: randomUUID(),
        environmentId: randomUUID(),
        adapterType: "t3code_local" as const,
        product: "canicode" as const,
        command: "/fixture/bin/canicode",
        baseDir: join(tmpHome, "canicode"),
        provider: "codex",
        model: "vendor/model",
        allowedWorkspaceRoots: [root],
      });
      const canonicalGitSub = await realpath(nestedInGit);
      await expect(materializeAtlasTaskDirectory(bindingFor(canonicalGitSub), canonicalGitSub, issueId))
        .rejects.toThrow("cannot be placed inside a Git repository checkout");

      const canonicalClean = await realpath(cleanRoot);
      const badPrefix = join(canonicalClean, "isolated-tasks");
      await mkdir(badPrefix, { mode: 0o755 });
      await chmod(badPrefix, 0o755);
      await expect(materializeAtlasTaskDirectory(bindingFor(canonicalClean), canonicalClean, issueId))
        .rejects.toThrow("must have private (0700) permissions");

      await chmod(badPrefix, 0o500);
      await expect(materializeAtlasTaskDirectory(bindingFor(canonicalClean), canonicalClean, issueId))
        .rejects.toThrow("must have private (0700) permissions");

      await chmod(badPrefix, 0o700);
      const nestedGitCompany = join(badPrefix, companyId);
      await mkdir(nestedGitCompany, { mode: 0o700 });
      execFileSync("git", ["init", "-q", "--initial-branch=main", nestedGitCompany], {
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
      });
      await expect(materializeAtlasTaskDirectory(bindingFor(canonicalClean), canonicalClean, issueId))
        .rejects.toThrow("cannot be placed inside a Git repository checkout");
      await rm(nestedGitCompany, { recursive: true, force: true });

      const materialized = await materializeAtlasTaskDirectory(bindingFor(canonicalClean), canonicalClean, issueId);
      expect(materialized).toBe(join(canonicalClean, "isolated-tasks", companyId, issueId));
      expect((await lstat(materialized)).mode & 0o777).toBe(0o700);
    } finally {
      await rm(tmpHome, { recursive: true, force: true });
    }
  });

  it.each(["intake", "intake shared_workspace", "intake with project default", "disabled project isolation", "explicit project isolation",
    "operator_cwd", "projectWorkspaceId", "worktree", "isolated"] as const)(
    "admits task-directory intent only for Atlas Canicode intake (%s)", async (kind) => {
      const { input, issue, project } = await fixture();
      const companyId = input.agent.companyId;
      const environment = await environmentService(db).ensureLocalEnvironment();
      const root = await realpath(await mkdtemp(join(home, "atlas-intake-")));
      const binding: AtlasAdmission = {
        adapterType: "t3code_local", product: "canicode", companyId, agentId: input.agent.id, environmentId: environment.id,
        command: "/bin/canicode", baseDir: home, provider: "codex", model: "model", allowedWorkspaceRoots: [root],
      };
      input.agent = { ...input.agent, adapterType: binding.adapterType, defaultEnvironmentId: environment.id,
        adapterConfig: { command: binding.command, provider: binding.provider, model: binding.model } };
      vi.mocked(atlasExecutionPolicy).mockReturnValue({ admissions: [binding], home, credentialFiles: {} });
      try {
        const workspaceSelection = { version: 1 as const, source: kind === "operator_cwd" ? "operator_cwd" as const : "explicit" as const,
          selection: { kind: "task_directory" as const } };
        let projectWorkspaceId: string | null = null, executionWorkspaceId: string | null = null;
        if (kind === "intake with project default" || kind === "disabled project isolation" || kind === "explicit project isolation" ||
            kind === "projectWorkspaceId" || kind === "isolated" || kind === "worktree") {
          const cwd = join(root, "source");
          await mkdir(cwd);
          const [source] = await db.insert(projectWorkspaces).values({
            companyId, projectId: project.id, name: "Atlas source", cwd, sourceType: "local_path", isPrimary: true,
          }).returning();
          if (kind === "disabled project isolation" || kind === "explicit project isolation") {
            await db.update(projects).set({ executionWorkspacePolicy: {
              enabled: kind === "explicit project isolation", defaultMode: "isolated_workspace",
            } }).where(eq(projects.id, project.id));
          }
          if (kind === "projectWorkspaceId") projectWorkspaceId = source.id;
          if (kind === "isolated" || kind === "worktree") {
            const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
            execFileSync("git", ["init", "-q", cwd], { env: gitEnv });
            execFileSync("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
              "commit", "-qm", "Initial", "--allow-empty"], { env: gitEnv });
          }
          if (kind === "worktree") {
            const worktreePath = join(root, "worktree");
            execFileSync("git", ["-C", cwd, "worktree", "add", "-qb", "bound", worktreePath]);
            const [worktree] = await db.insert(executionWorkspaces).values({ companyId, projectId: project.id,
              projectWorkspaceId: source.id, sourceIssueId: issue.id, name: "Bound worktree", mode: "isolated_workspace",
              strategyType: "git_worktree", providerType: "git_worktree", cwd: worktreePath }).returning();
            executionWorkspaceId = worktree.id;
          }
        }
        const executionWorkspaceSettings = kind === "isolated"
          ? { mode: "isolated_workspace" as const }
          : kind === "intake shared_workspace"
            ? { mode: "shared_workspace" as const }
            : null;
        const [bound] = await db.update(issues).set({ workspaceSelection, projectWorkspaceId, executionWorkspaceId, executionWorkspaceSettings })
          .where(eq(issues.id, issue.id)).returning();
        Object.assign(input.task, { issueRef: bound, issueContext: bound, taskWorkspaceIntent: workspaceSelection,
          hasSelectedWorkspaceSource: projectWorkspaceId !== null });
        if (kind === "intake" || kind === "intake shared_workspace" || kind === "intake with project default" || kind === "disabled project isolation") {
          Object.assign(input.task, { executionProjectId: null, workspaceProjectContext: null });
          const expectedTaskDir = join(root, "isolated-tasks", companyId, issue.id);
          await expect(selectHeartbeatEnvironment(db, input)).resolves.toMatchObject({
            selectedEnvironmentId: environment.id,
            effectiveExecutionWorkspaceMode: "isolated_workspace",
            explicitTaskDirectory: true,
            atlasWorkspace: {
              cwd: expectedTaskDir,
              checkoutKey: expectedTaskDir,
              taskDirectory: true,
              projectWorkspaceId: null,
              strategy: "project_primary",
            },
          });
          if (kind === "intake") {
            const [otherIssue] = await db.insert(issues).values({
              companyId,
              title: "Second intake issue",
              workspaceSelection,
            }).returning();
            await expect(selectHeartbeatEnvironment(db, {
              ...input,
              task: { ...input.task, issueId: otherIssue!.id, issueRef: otherIssue!, issueContext: otherIssue! },
            })).rejects.toThrow("Task workspace run identity is unavailable");
            const [otherRun] = await db.insert(heartbeatRuns).values({
              companyId,
              agentId: input.agent.id,
              status: "running",
              responsibleUserId: input.task.responsibleUserId === "local-board" ? null : input.task.responsibleUserId,
              contextSnapshot: { issueId: otherIssue!.id },
            }).returning();
            const secondSelection = await selectHeartbeatEnvironment(db, {
              ...input,
              run: otherRun!,
              task: { ...input.task, issueId: otherIssue!.id, issueRef: otherIssue!, issueContext: otherIssue! },
            });
            expect(secondSelection.atlasWorkspace?.cwd).toBe(join(root, "isolated-tasks", companyId, otherIssue!.id));
            expect(secondSelection.atlasWorkspace?.cwd).not.toBe(expectedTaskDir);
          }
        } else if (kind === "explicit project isolation") {
          await expect(selectHeartbeatEnvironment(db, input)).rejects.toThrow("explicit isolated workspace policy");
        } else {
          await expect(selectHeartbeatEnvironment(db, input)).rejects.toThrow("without execution overrides");
        }
      } finally {
        vi.mocked(atlasExecutionPolicy).mockReturnValue(null);
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("atomically serializes canonical aliases across distinct Atlas M3 agents with spare slots", async () => {
    const { input, issue, project } = await fixture();
    const service = environmentService(db);
    const environment = await service.ensureLocalEnvironment();
    await db.update(environments).set({ config: { capacity: { maxConcurrentRuns: 4 } } }).where(eq(environments.id, environment.id));
    const sourcePath = join(home, "serialized");
    const alias = join(home, "serialized-alias");
    const otherPath = join(home, "independent");
    await mkdir(sourcePath);
    await mkdir(otherPath);
    await symlink(sourcePath, alias);
    await db.update(projects).set({ executionWorkspacePolicy: { enabled: true, sharedWorkspaceConcurrency: "allow" } })
      .where(eq(projects.id, project.id));
    const companyId = input.agent.companyId;
    const [source, aliasSource, other] = await db.insert(projectWorkspaces).values(
      [sourcePath, alias, otherPath].map((cwd, index) => ({ companyId, projectId: project.id, name: `Source ${index}`, cwd, sourceType: "local_path" as const })),
    ).returning();
    const [agent] = await db.insert(agents).values({ companyId, name: "Second Atlas agent", adapterType: "t3code_local" }).returning();
    const [aliasIssue, otherIssue] = await db.insert(issues).values([
      { companyId, projectId: project.id, projectWorkspaceId: aliasSource!.id, title: "Alias" },
      { companyId, projectId: project.id, projectWorkspaceId: other!.id, title: "Independent" },
    ]).returning();
    await db.update(issues).set({ projectWorkspaceId: source!.id }).where(eq(issues.id, issue.id));
    const binding = {
      adapterType: "t3code_local", companyId, agentId: input.agent.id, environmentId: environment.id,
      command: "/bin/m3", baseDir: home, provider: "codex", model: "model", allowedWorkspaceRoots: [home],
    } as const;
    const reserve = async (target: typeof issue, agentId: string) => {
      const admission = { ...binding, agentId };
      const { identity } = await resolveAtlasT3Workspace(db, admission, target.id, executionWorkspaceService(db));
      return acquireAtlasExecution({ environments: service, binding: admission, runId: null, issueId: target.id, workspace: identity });
    };
    const results = await Promise.allSettled([reserve(issue, input.agent.id), reserve(aliasIssue!, agent!.id)]);
    const [held] = results.flatMap(result => result.status === "fulfilled" ? [result.value.lease] : []);
    expect(results.filter(result => result.status === "rejected")).toEqual([
      expect.objectContaining({ reason: expect.any(AtlasM3CheckoutBusyError) }),
    ]);
    expect(held?.metadata).toMatchObject({ atlasM3WorkspacePath: await realpath(sourcePath) });
    await expect(reserve(otherIssue!, agent!.id)).resolves.toMatchObject({ lease: { status: "active" } });
    await db.update(environmentLeases).set({
      metadata: sql`${environmentLeases.metadata} || '{"stopVerificationRequired":true,"stopVerified":false,"atlasM3WorkspaceSerial":false}'::jsonb`,
    }).where(eq(environmentLeases.id, held!.id));
    expect(await service.releaseLease(held!.id)).toBeNull();
    await expect(reserve(aliasIssue!, agent!.id)).rejects.toBeInstanceOf(AtlasM3CheckoutBusyError);
    await db.update(environmentLeases).set({
      metadata: sql`${environmentLeases.metadata} || '{"stopVerified":true}'::jsonb`,
    }).where(eq(environmentLeases.id, held!.id));
    expect(await service.releaseLease(held!.id)).toMatchObject({ status: "released" });
    await expect(reserve(aliasIssue!, agent!.id)).resolves.toMatchObject({ lease: { status: "active" } });
  });

  it("rechecks the assignment, owner and issue-specific destination before allowing scoped Canicode work", async () => {
    const { input, issue, project } = await fixture();
    const { companyId, id: agentId } = input.agent;
    const root = await mkdtemp(join(home, "assigned-"));
    const source = join(root, "repo"), parent = join(root, "assigned");
    const branch = `paperclip-${issue.id}`, cwd = join(parent, branch);
    const options = { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } };
    execFileSync("git", ["init", "-q", source], options);
    execFileSync("git", ["-C", source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
      "commit", "-qm", "Initial", "--allow-empty"], options);
    const [workspace] = await db.insert(projectWorkspaces).values({ companyId, projectId: project.id,
      name: "Assigned source", cwd: source, sourceType: "local_path", isPrimary: true }).returning();
    const scope = { projectId: project.id, issueIds: [issue.id], source, parent };
    const binding = {
      adapterType: "t3code_local", companyId, agentId, environmentId: randomUUID(), product: "canicode",
      command: "/bin/canicode", baseDir: home, provider: "ohmypi", model: "model", allowedWorkspaceRoots: [root],
      assignedWorktrees: scope,
    } as const;
    const resolve = (assignedWorktrees = scope) => resolveAtlasT3Workspace(
      db, { ...binding, assignedWorktrees }, issue.id, executionWorkspaceService(db));
    await db.update(issues).set({ status: "in_progress", projectWorkspaceId: workspace.id }).where(eq(issues.id, issue.id));
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    try {
      await expect(resolve()).rejects.toThrow("isolated Git source");
      await db.update(projects).set({ executionWorkspacePolicy: {
        enabled: true, defaultMode: "isolated_workspace", workspaceStrategy: { type: "git_worktree", worktreeParentDir: parent },
      } }).where(eq(projects.id, project.id));
      await expect(resolve()).resolves.toMatchObject({ identity: { branchTemplate: branch, worktreeParentDir: parent } });
      await expect(resolve({ ...scope, issueIds: [randomUUID()] })).rejects.toThrow("current commissioned assignment");
      await expect(resolve({ ...scope, projectId: randomUUID() })).rejects.toThrow("current commissioned assignment");
      await expect(resolve({ ...scope, source: root })).rejects.toThrow("isolated Git source");
      await expect(resolve({ ...scope, parent: root })).rejects.toThrow("commissioned worktree path");
      await expect(assertAtlasWorktreePaths(binding, source, join(parent, "other"), issue.id)).rejects.toThrow("destination");
      await expect(assertAtlasWorktreePaths(binding, source, cwd, issue.id)).resolves.toBe(cwd);
      execFileSync("git", ["-C", source, "worktree", "add", "-qb", branch, cwd], options);
      const [tree] = await db.insert(executionWorkspaces).values({ companyId, projectId: project.id, projectWorkspaceId: workspace.id,
        sourceIssueId: issue.id, name: branch, mode: "isolated_workspace", strategyType: "git_worktree", providerType: "git_worktree", cwd }).returning();
      await db.update(issues).set({ executionWorkspaceId: tree.id }).where(eq(issues.id, issue.id));
      await expect(resolve()).resolves.toMatchObject({ identity: { cwd, strategy: "git_worktree" } });
      await db.update(executionWorkspaces).set({ sourceIssueId: null }).where(eq(executionWorkspaces.id, tree.id));
      await expect(resolve()).rejects.toThrow("does not belong to this assignment");
      await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, issue.id));
      await expect(resolve()).rejects.toThrow("current commissioned assignment");
    } finally {
      await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    }
  });

  it.each([false, true])("admits only current Canicode tips and preserves a bound issue's pin (scoped: %s)", async (scoped) => {
    const { input, issue, project } = await fixture();
    const { companyId, id: agentId } = input.agent;
    const root = await realpath(await mkdtemp(join(home, "pinned-")));
    const source = join(root, "repo"), parent = join(root, "assigned");
    const branch = `paperclip-${issue.id}`, cwd = join(parent, branch);
    const git = (...args: string[]) => execFileSync("git", args, {
      cwd: source, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
    }).trim();
    const commit = (message: string) => {
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", message, "--allow-empty");
      return git("rev-parse", "HEAD");
    };
    await mkdir(source);
    git("init", "-q", "--initial-branch=main");
    const main = commit("Main");
    git("update-ref", "refs/remotes/origin/main", main);
    const other = commit("Unrelated tip");
    git("update-ref", "refs/remotes/origin/auto/other", other);
    git("update-ref", "refs/remotes/upstream/auto/canicode-other", other);
    const pr = commit("Canicode PR");
    const prRef = "refs/remotes/origin/auto/canicode-review";
    const [workspace] = await db.insert(projectWorkspaces).values({
      companyId, projectId: project.id, name: "Source", cwd: source, sourceType: "local_path", repoRef: "origin/main",
    }).returning();
    await db.update(projects).set({ executionWorkspacePolicy: {
      enabled: true, defaultMode: "isolated_workspace", workspaceStrategy: { type: "git_worktree", worktreeParentDir: parent },
    } }).where(eq(projects.id, project.id));
    const binding = {
      adapterType: "t3code_local", companyId, agentId, environmentId: randomUUID(), product: "canicode",
      command: "/bin/canicode", baseDir: home, provider: "ohmypi", model: "model", allowedWorkspaceRoots: [root],
      ...(scoped ? { assignedWorktrees: { projectId: project.id, issueIds: [issue.id], source, parent } } : {}),
    } as const;
    const pin = (baseRef: string) => db.update(issues).set({
      status: "in_progress", projectWorkspaceId: workspace.id,
      executionWorkspaceSettings: { mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree", baseRef } },
    }).where(eq(issues.id, issue.id));
    const resolve = () => resolveAtlasT3Workspace(db, binding, issue.id, executionWorkspaceService(db));
    const denied = "Atlas M3 permits only its controller-allowed workspace without execution overrides";
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    try {
      await pin(main);
      await expect(resolve()).resolves.toMatchObject({ identity: { baseRef: main } });
      git("update-ref", prRef, pr);
      for (const invalid of [other, "origin/auto/canicode-review", "--all"]) {
        await pin(invalid);
        await expect(resolve()).rejects.toThrow(denied);
      }
      await pin(pr);
      await expect(resolve()).resolves.toMatchObject({ identity: { baseRef: pr } });
      git("update-ref", "-d", prRef);
      await expect(resolve()).rejects.toThrow(denied);

      git("worktree", "add", "-qb", branch, cwd, pr);
      const [tree] = await db.insert(executionWorkspaces).values({
        companyId, projectId: project.id, projectWorkspaceId: workspace.id, sourceIssueId: issue.id, name: branch,
        mode: "isolated_workspace", strategyType: "git_worktree", providerType: "git_worktree", cwd, baseRef: pr,
      }).returning();
      await db.update(issues).set({ executionWorkspaceId: tree.id }).where(eq(issues.id, issue.id));
      await expect(resolve()).resolves.toMatchObject({ identity: { cwd, baseRef: pr } });
      await pin(main);
      await expect(resolve()).rejects.toThrow(denied);
      await pin(pr);
      await db.update(executionWorkspaces).set({ sourceIssueId: null }).where(eq(executionWorkspaces.id, tree.id));
      await expect(resolve()).rejects.toThrow(scoped ? "does not belong to this assignment" : denied);
    } finally {
      await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    }
  });

  it("resolves the worktree parent against the Git owner and rejects an out-of-root owner before lease reservation", async () => {
    const { input, issue, project } = await fixture();
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    const companyId = input.agent.companyId;
    const root = await mkdtemp(join(home, "relative-parent-"));
    const allowed = join(root, "allowed");
    const owner = join(allowed, "owner");
    const linked = join(allowed, "nested", "linked");
    const outsideOwner = join(root, "outside-owner");
    const outsideLinked = join(allowed, "outside-linked");
    await mkdir(join(allowed, "nested"), { recursive: true });
    const gitOptions = { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } };
    for (const [repo, wt] of [[owner, linked], [outsideOwner, outsideLinked]] as const) {
      execFileSync("git", ["init", "-q", "--initial-branch=main", repo], gitOptions);
      execFileSync("git", ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
        "commit", "-qm", "Initial", "--allow-empty"], gitOptions);
      execFileSync("git", ["-C", repo, "worktree", "add", "-qb", "linked", wt], gitOptions);
    }
    const [source] = await db.insert(projectWorkspaces).values({ companyId, projectId: project.id,
      name: "Linked source", cwd: linked, sourceType: "local_path" }).returning();
    const [outsideSource] = await db.insert(projectWorkspaces).values({ companyId, projectId: project.id,
      name: "Outside-owner linked source", cwd: outsideLinked, sourceType: "local_path" }).returning();
    await db.update(issues).set({ projectWorkspaceId: source!.id }).where(eq(issues.id, issue.id));
    const setParent = (worktreeParentDir: string) => db.update(projects).set({ executionWorkspacePolicy: {
      enabled: true, defaultMode: "isolated_workspace", workspaceStrategy: { type: "git_worktree", worktreeParentDir },
    } }).where(eq(projects.id, project.id));
    const binding = {
      adapterType: "t3code_local", companyId, agentId: input.agent.id, environmentId: randomUUID(),
      command: "/bin/m3", baseDir: home, provider: "codex", model: "model", allowedWorkspaceRoots: [allowed],
    } as const;
    const resolve = () => resolveAtlasT3Workspace(db, binding, issue.id, executionWorkspaceService(db));
    try {
      await setParent("managed");
      await expect(resolve()).resolves.toMatchObject({ identity: { worktreeParentDir: join(owner, "managed") } });
      await setParent("../../outside");
      await expect(resolve()).rejects.toThrow("inside an allowed workspace root");
      await db.update(issues).set({ projectWorkspaceId: outsideSource!.id }).where(eq(issues.id, issue.id));
      await setParent("../allowed/managed");
      await expect(resolve()).rejects.toThrow("inside an allowed workspace root");
    } finally {
      await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    }
  });

  it("denies Atlas implicit/local, unmanaged, stale, foreign and overridden bindings before selecting workspace or local/overflow state", async () => {
    const { input } = await fixture();
    const binding: AtlasAdmission = {
      companyId: input.agent.companyId, agentId: input.agent.id, environmentId: randomUUID(), adapterType: "claude_local",
      host: "127.0.0.1", port: 2222, username: "worker", hostKey: "ssh-ed25519 fixture", privateKeyCredential: "worker-key",
      workspaceClass: "copy-scratch", remoteWorkspacePath: "/worker/work", command: "/worker/claude", sshExecutable: "/bin/ssh",
    };
    const getById = vi.fn(async () => null);
    const ensureLocalEnvironment = vi.fn(async () => { throw new Error("unexpected local environment or overflow"); });
    const getStoredById = vi.fn(async () => { throw new Error("unexpected workspace lookup"); });
    const qualified = { ...input, agent: { ...input.agent, adapterType: "claude_local" as const,
      defaultEnvironmentId: binding.environmentId, adapterConfig: { engine: "cli", command: binding.command }, runtimeConfig: {} },
      services: { ...input.services, environmentsSvc: { ...input.services.environmentsSvc, getById, ensureLocalEnvironment },
        executionWorkspacesSvc: { ...input.services.executionWorkspacesSvc, getStoredById } } };
    vi.mocked(atlasExecutionPolicy).mockReturnValue({ admissions: [binding], home, credentialFiles: {} });
    try {
      for (const agent of [
        { ...qualified.agent, defaultEnvironmentId: null }, { ...qualified.agent, defaultEnvironmentId: randomUUID() },
        { ...qualified.agent, id: randomUUID() }, { ...qualified.agent, companyId: randomUUID() },
        { ...qualified.agent, adapterType: "process" as const },
        { ...qualified.agent, adapterConfig: { ...qualified.agent.adapterConfig, env: { ANTHROPIC_API_KEY: "fixture" } } },
        { ...qualified.agent, runtimeConfig: { fallbackEnvironmentIds: [randomUUID()] } },
      ]) await expect(selectHeartbeatEnvironment(db, { ...qualified, agent })).rejects.toThrow("No qualified Atlas");
      await expect(selectHeartbeatEnvironment(db, { ...qualified, run: { ...qualified.run, runtimeMode: "native" } })).rejects.toThrow("controller-selected scratch");
      expect(getById).not.toHaveBeenCalled();
      await expect(selectHeartbeatEnvironment(db, qualified)).rejects.toThrow("environment is unavailable");
      expect(getById).toHaveBeenCalledExactlyOnceWith(binding.environmentId);
      expect(getStoredById).not.toHaveBeenCalled();
      expect(ensureLocalEnvironment).not.toHaveBeenCalled();
    } finally { vi.mocked(atlasExecutionPolicy).mockReturnValue(null); }
  });

  describe("agent environment overflow", () => {
    async function overflowFixture() {
      const { input, issue } = await fixture();
      const local = await environmentService(db).ensureLocalEnvironment(input.agent.companyId);
      await db.update(environments).set({ config: { capacity: { maxConcurrentRuns: 1 } } }).where(eq(environments.id, local.id));
      const [remote] = await db.insert(environments).values({ name: `Overflow host ${randomUUID()}`, driver: "ssh", status: "active",
        config: { host: "overflow.invalid", port: 22, username: "agent", remoteWorkspacePath: "/srv/work" } }).returning();
      input.agent.defaultEnvironmentId = local.id;
      input.agent.runtimeConfig = { fallbackEnvironmentIds: [remote.id] };
      const lease = (environmentId: string, values: Partial<typeof environmentLeases.$inferInsert> = {}) =>
        db.insert(environmentLeases).values({ companyId: input.agent.companyId, environmentId, status: "active", ...values });
      return { input, issue, local, remote, lease };
    }

    it("overflows only while the agent default is full", async () => {
      const { input, local, remote, lease } = await overflowFixture();
      expect((await selectHeartbeatEnvironment(db, input)).selectedEnvironmentId).toBe(local.id);
      await lease(local.id);
      expect((await selectHeartbeatEnvironment(db, input)).selectedEnvironmentId).toBe(remote.id);
    });

    it("routes credentials for the chosen overflow host before preparing its workspace", async () => {
      const { input, issue, local, remote, lease } = await overflowFixture();
      const { environmentsSvc, instanceSettings } = input.services;
      await lease(local.id);
      const authenticate = () => resolveSshAuthenticationBeforeRouting({
        agentDefaultEnvironmentId: local.id, lowTrustIssueEnvironmentId: null, environmentsSvc, instanceSettings,
        resolveAgentEnvironmentId: async primaryEnvironmentId => {
          const selectedEnvironmentId = await selectHeartbeatOverflowEnvironmentId(db, {
            primaryEnvironmentId, run: input.run, agent: input.agent, issueId: issue.id,
            wasIssueAssignee: true, getEnvironment: environmentsSvc.getById,
          });
          input.config.overflowPlacement = { primaryEnvironmentId, selectedEnvironmentId };
          return selectedEnvironmentId;
        },
      });
      await expect(authenticate()).resolves.toBe("host");
      expect((await selectHeartbeatEnvironment(db, input)).selectedEnvironmentId).toBe(remote.id);
      await db.update(environments).set({ config: { ...remote.config, useHostAuth: false } }).where(eq(environments.id, remote.id));
      await expect(authenticate()).resolves.toBe("managed");
    });

    it("shares a deployment-declared local host but refuses a foreign declared SSH fallback", async () => {
      const { input, local, remote, lease } = await overflowFixture();
      const [owner] = await db.insert(companies).values({ name: "Environment owner", issuePrefix: "OWN" }).returning();
      await db.insert(deploymentResources).values([local, remote].map(environment => ({
        owner: "fixture", kind: "environment", key: environment.id,
        resourceId: environment.id, companyId: owner.id, fields: {},
      })));
      try {
        expect((await selectHeartbeatEnvironment(db, input)).selectedEnvironmentId).toBe(local.id);
        const environmentsSvc = environmentService(db);
        const acquire = (environmentId: string) => environmentsSvc.acquireLease({
          companyId: input.agent.companyId, environmentId, assertCompanyBinding: true,
        });
        await expect(acquire(remote.id)).rejects.toMatchObject({ status: 403 });
        await expect(acquire(local.id)).resolves.toMatchObject({ environmentId: local.id });
        await lease(local.id);
        await expect(selectHeartbeatEnvironment(db, input)).rejects.toMatchObject({ capacityEnvironmentId: local.id });
      } finally {
        await db.delete(deploymentResources).where(eq(deploymentResources.companyId, owner.id));
      }
    });

    it("does not overflow placements that do not come from the agent default", async () => {
      const { input, local, lease } = await overflowFixture();
      await lease(local.id);
      input.agent.defaultEnvironmentId = null;
      expect((await selectHeartbeatEnvironment(db, input)).selectedEnvironmentId).toBe(local.id);
    });

    it("defers while every candidate is full and admits once a slot frees", async () => {
      const { input, local, remote, lease } = await overflowFixture();
      await db.update(environments).set({ config: { ...remote.config, capacity: { maxConcurrentRuns: 1 } } }).where(eq(environments.id, remote.id));
      await lease(local.id);
      const [held] = await lease(remote.id).returning();
      await expect(selectHeartbeatEnvironment(db, input)).rejects.toMatchObject({ name: "WorkspaceBusyDeferral", capacityEnvironmentId: local.id });
      await db.update(environmentLeases).set({ status: "released" }).where(eq(environmentLeases.id, held!.id));
      expect((await selectHeartbeatEnvironment(db, input)).selectedEnvironmentId).toBe(remote.id);
    });

    it("lets only one concurrent run lease take the last slot", async () => {
      const { input, local } = await overflowFixture();
      const take = () => environmentService(db).acquireLease({ companyId: input.agent.companyId, environmentId: local.id, maxConcurrentRuns: 1 });
      const results = await Promise.allSettled([take(), take()]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: expect.any(EnvironmentCapacityExhaustedError) });
    });

    it("reacquires a same-run lease without charging its slot twice", async () => {
      const { input, issue, remote } = await overflowFixture();
      const environmentsSvc = environmentService(db);
      const scope = {
        companyId: input.agent.companyId, environmentId: remote.id, issueId: issue.id,
        heartbeatRunId: input.run.id, providerLeaseId: "same-lease",
        leasePolicy: "reuse_by_environment" as const, metadata: { agentId: input.agent.id },
        assertCompanyBinding: true, maxConcurrentRuns: 1,
      };
      const lease = await environmentsSvc.acquireLease(scope);
      await expect(environmentsSvc.acquireLease({ ...scope, reusesReusableLeaseId: lease.id }))
        .resolves.toMatchObject({ id: lease.id, status: "active" });
      await expect(environmentsSvc.acquireLease(scope)).rejects.toBeInstanceOf(EnvironmentCapacityExhaustedError);
      await environmentsSvc.releaseLease(lease.id);
      await expect(environmentsSvc.acquireLease(scope)).resolves.toMatchObject({ status: "active" });
    });

    it("returns an issue session to the host that last ran it", async () => {
      const { input, issue, remote, lease } = await overflowFixture();
      await lease(remote.id, { status: "released", issueId: issue.id, metadata: { agentId: input.agent.id } });
      expect((await selectHeartbeatEnvironment(db, input)).selectedEnvironmentId).toBe(remote.id);
    });
  });
});
