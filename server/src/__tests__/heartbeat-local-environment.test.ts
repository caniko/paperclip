import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { mkdir, mkdtemp, realpath, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  projects,
  projectWorkspaces,
} from "@paperclipai/db";
import * as m3 from "@paperclipai/adapter-t3code-local/server";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { agentEnvironmentTestService } from "../services/agent-environment-test.js";
import * as deployment from "../deployment/runtime.js";
import * as environmentServices from "../services/environments.js";
import * as atlas from "../services/heartbeat/atlas-execution.js";
import { canicodeCapacity } from "../services/heartbeat/canicode-readiness.js";
import { recheckHeldAtlasM3Lease, settleEnvironmentRunLease } from "../services/environment-run-lease-settlement.js";
import { executionWorkspaceService } from "../services/execution-workspaces.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { resolveGitOwnerRepoRoot } from "../services/workspace-runtime.js";
import { OWNABLE_KINDS } from "../services/recovery/ownership-registry.js";
import * as adapters from "../adapters/index.js";
import * as router from "../services/ai-connection-router.js";
import * as secrets from "../services/secrets.js";
import * as workspaces from "../services/heartbeat/workspace-preparation.js";
import { verifyLocalAgentJwt } from "../agent-auth-jwt.js";
import * as usageReceipts from "../services/usage-receipts.js";
import { logger } from "../middleware/logger.js";
import { errorHandler } from "../middleware/index.js";
import { agentRoutes } from "../routes/agents.js";
import { PROCESS_IDENTITY_RECORDED, recordedLocalExecutionStopped } from "../services/native-local-process-stop.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres heartbeat environment tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

async function waitForRunToFinish(
  heartbeat: ReturnType<typeof heartbeatService>,
  runId: string,
  timeoutMs = 5_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await heartbeat.getRun(runId);
    if (run && !["queued", "running"].includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return await heartbeat.getRun(runId);
}

async function waitForRunLeasesToRelease(
  db: ReturnType<typeof createDb>,
  runId: string,
  timeoutMs = 5_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const leases = await db
      .select()
      .from(environmentLeases)
      .where(eq(environmentLeases.heartbeatRunId, runId));
    if (leases.length > 0 && leases.every((lease) => lease.status !== "active")) return leases;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return await db
    .select()
    .from(environmentLeases)
    .where(eq(environmentLeases.heartbeatRunId, runId));
}

describeEmbeddedPostgres("heartbeat local environment lifecycle", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let previousAgentJwtSecret: string | undefined;

  beforeAll(async () => {
    previousAgentJwtSecret = process.env.PAPERCLIP_AGENT_JWT_SECRET;
    process.env.PAPERCLIP_AGENT_JWT_SECRET = "heartbeat-local-environment-test-secret";
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-local-environment-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 20_000);

  afterEach(async () => {
    // A run reaches its terminal status before finalizeRun finishes writing
    // its trailing lifecycle events and side effects (see the comment on
    // drainActiveRunExecutions in heartbeat.ts). Drain those in-flight writes
    // before the TRUNCATE below, or a write that lands after the company row
    // is gone violates heartbeat_run_events' foreign key.
    await heartbeat.drainActiveRunExecutions();
    await db.execute(sql.raw(`
      TRUNCATE TABLE
        "environment_leases",
        "environments",
        "activity_log",
        "heartbeat_run_events",
        "heartbeat_runs",
        "agent_wakeup_requests",
        "agent_runtime_state",
        "company_skills",
        "agents",
        "companies"
      RESTART IDENTITY CASCADE
    `));
  });

  afterAll(async () => {
    // Same reasoning as the afterEach drain: closing the embedded database
    // while a run's finalize work is still in flight lets a queued write hit
    // a socket that cleanup() already tore down.
    await heartbeat.drainActiveRunExecutions();
    await tempDb?.cleanup();
    if (previousAgentJwtSecret === undefined) {
      delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
    } else {
      process.env.PAPERCLIP_AGENT_JWT_SECRET = previousAgentJwtSecret;
    }
  });

  it.each(["claude_local", "opencode_local", "gemini_local"] as const)(
    "denies Atlas %s queue resume if the saved binding changes during lease acquisition", async (adapterType) => {
    const companyId = randomUUID(), agentId = randomUUID(), environmentId = randomUUID();
    const common = {
      companyId, agentId, environmentId, workspaceClass: "copy-scratch",
      command: `/fixture/${adapterType}`, sshExecutable: "/fixture/ssh", host: "127.0.0.1", port: 2222,
      username: "worker", remoteWorkspacePath: "/fixture/workspace", privateKeyCredential: "atlas-key",
      hostKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${"A".repeat(43)}`,
    } as const;
    const openCodePins = { standalone: true, model: "openai/gpt-4.1", variant: "high" } as const;
    const geminiPins = { cliFlavor: "agy", model: "gemini-4-neon-high" } as const;
    const binding: deployment.AtlasAdmission = adapterType === "opencode_local"
      ? { ...common, adapterType, ...openCodePins }
      : adapterType === "gemini_local"
        ? { ...common, adapterType, ...geminiPins }
        : { ...common, adapterType };
    await db.insert(companies).values({ id: companyId, name: "Atlas resume fixture", issuePrefix: "ATLR",
      defaultResponsibleUserId: "responsible-user" });
    const { host, port, username, remoteWorkspacePath, privateKeyCredential, hostKey, command } = binding;
    await db.insert(environments).values({ id: environmentId, name: "Atlas worker", driver: "ssh", status: "active",
      config: { host, port, username, remoteWorkspacePath, privateKeyCredential,
        knownHosts: `[${host}]:${port} ${hostKey}`, strictHostKeyChecking: true } });
    await db.insert(agents).values({ id: agentId, companyId, name: "Resumed agent", status: "idle",
      adapterType,
      adapterConfig: {
        engine: "cli",
        command,
        ...(adapterType === "opencode_local" ? openCodePins : adapterType === "gemini_local" ? geminiPins : {}),
      },
      defaultEnvironmentId: environmentId });
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "queued", runtimeMode: "legacy",
      invocationSource: "on_demand", runnerProfileJson: { nativeExecutionInput: { model: "historical" } },
      contextSnapshot: { aiRouterSelection: { poolId: randomUUID() } } }).returning();

    vi.spyOn(deployment, "atlasExecutionPolicy").mockReturnValue({ admissions: [binding], home: "/unused", credentialFiles: {} });
    const service = environmentServices.environmentService(db);
    const realAcquire = service.acquireLease;
    const acquire = vi.spyOn(service, "acquireLease").mockImplementation(async (input) => {
      const lease = await realAcquire(input);
      await db.update(agents).set(adapterType === "opencode_local"
        ? { adapterConfig: { engine: "cli", command, ...openCodePins, variant: "low" } }
        : adapterType === "gemini_local"
          ? { adapterConfig: { engine: "cli", command, ...geminiPins, model: "gemini-3.8-flash" } }
          : { defaultEnvironmentId: null }).where(eq(agents.id, agentId));
      return lease;
    });
    const route = vi.spyOn(router, "aiConnectionRouterService").mockImplementation(() => { throw new Error("Unexpected provider routing"); });
    const prepareWorkspace = vi.spyOn(workspaces, "prepareHeartbeatWorkspace").mockRejectedValue(new Error("Unexpected workspace preparation"));
    const prepareScratch = vi.spyOn(atlas, "prepareAtlasScratch");
    const credential = vi.spyOn(deployment, "readCredential").mockImplementation(() => { throw new Error("Unexpected credential read"); });
    const probe = vi.spyOn(adapters.requireServerAdapter(adapterType), "testEnvironment").mockRejectedValue(new Error("Unexpected adapter probe"));
    const realSecrets = secrets.secretService;
    const resolveAdapterConfigForRuntime = vi.fn().mockRejectedValue(new Error("Unexpected adapter secret resolution"));
    const resolveEnvBindings = vi.fn().mockRejectedValue(new Error("Unexpected environment secret resolution"));
    vi.spyOn(secrets, "secretService").mockImplementation((...args) => ({
      ...realSecrets(...args), resolveAdapterConfigForRuntime, resolveEnvBindings,
    }));
    const realFactory = environmentServices.environmentService;
    vi.spyOn(environmentServices, "environmentService").mockImplementation((...args) => args[0] === db ? service : realFactory(...args));
    const resumed = heartbeatService(db);
    try {
      await resumed.resumeQueuedRunsForAgent(companyId, agentId);
      expect(await waitForRunToFinish(resumed, run.id)).toMatchObject({ status: "failed", error: "No qualified Atlas agent execution binding" });
      expect(acquire).toHaveBeenCalledTimes(1);
      expect(await waitForRunLeasesToRelease(db, run.id)).toEqual([expect.objectContaining({ status: "failed" })]);
      for (const sideEffect of [route, prepareWorkspace, prepareScratch, credential, probe, resolveAdapterConfigForRuntime, resolveEnvBindings]) {
        expect(sideEffect).not.toHaveBeenCalled();
      }
    } finally {
      await resumed.drainActiveRunExecutions();
      vi.restoreAllMocks();
    }
  });

  it.each([false, true])("releases the saved Atlas OpenCode probe lease (binding drift: %s)", async (bindingDrift) => {
    const companyId = randomUUID(), agentId = randomUUID(), environmentId = randomUUID();
    const binding: deployment.AtlasAdmission = {
      companyId, agentId, environmentId, adapterType: "opencode_local", workspaceClass: "copy-scratch",
      command: "/fixture/opencode", standalone: true, model: "openai/gpt-4.1", variant: "high",
      sshExecutable: "/fixture/ssh", host: "127.0.0.1", port: 2222,
      username: "worker", remoteWorkspacePath: "/fixture/workspace", privateKeyCredential: "atlas-key",
      hostKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${"A".repeat(43)}`,
    };
    await db.insert(companies).values({ id: companyId, name: "Atlas probe fixture", issuePrefix: bindingDrift ? "ATLD" : "ATLP" });
    const { host, port, username, remoteWorkspacePath, privateKeyCredential, hostKey, command, standalone, model, variant } = binding;
    await db.insert(environments).values({ id: environmentId, name: "Atlas worker", driver: "ssh", status: "active",
      config: { host, port, username, remoteWorkspacePath, privateKeyCredential,
        knownHosts: `[${host}]:${port} ${hostKey}`, strictHostKeyChecking: true } });
    const adapterConfig = { engine: "cli", command, standalone, model, variant };
    const [agent] = await db.insert(agents).values({ id: agentId, companyId, name: "Saved agent", status: "idle",
      adapterType: binding.adapterType, adapterConfig, defaultEnvironmentId: environmentId }).returning();
    const home = await mkdtemp(join(tmpdir(), "paperclip-atlas-probe-"));
    const credential = join(home, "worker-key");
    try {
      await writeFile(credential, "fixture-key", { mode: 0o600 });
      vi.spyOn(deployment, "atlasExecutionPolicy").mockReturnValue({ admissions: [binding], home,
        credentialFiles: { [privateKeyCredential]: credential } });
      const report = { adapterType: binding.adapterType, status: "pass" as const, checks: [], testedAt: new Date().toISOString() };
      const openCodeProbe = vi.spyOn(adapters.requireServerAdapter("opencode_local"), "testEnvironment").mockResolvedValue(report);
      const claudeProbe = vi.spyOn(adapters.requireServerAdapter("claude_local"), "testEnvironment");
      const readCredential = vi.spyOn(deployment, "readCredential");
      if (bindingDrift) {
        const realFactory = environmentServices.environmentService;
        const service = realFactory(db);
        const realAcquire = service.acquireLease;
        vi.spyOn(service, "acquireLease").mockImplementationOnce(async (input) => {
          const lease = await realAcquire(input);
          await db.update(agents).set({ adapterConfig: { ...adapterConfig, variant: "low" } }).where(eq(agents.id, agentId));
          return lease;
        });
        vi.spyOn(environmentServices, "environmentService").mockImplementation((...args) => args[0] === db ? service : realFactory(...args));
        await expect(agentEnvironmentTestService(db).testAtlasEnvironment(agent!)).rejects.toThrow("No qualified Atlas agent execution binding");
        expect(readCredential).not.toHaveBeenCalled();
        expect(openCodeProbe).not.toHaveBeenCalled();
      } else {
        expect(await agentEnvironmentTestService(db).testAtlasEnvironment(agent!)).toEqual(report);
        expect(readCredential).toHaveBeenCalledExactlyOnceWith(credential);
      }
      const [lease] = await db.select().from(environmentLeases).where(eq(environmentLeases.environmentId, environmentId));
      expect(lease).toMatchObject({ status: "released", provider: "ssh", heartbeatRunId: null });
      if (!bindingDrift) {
        expect(openCodeProbe).toHaveBeenCalledExactlyOnceWith({
          companyId, adapterType: binding.adapterType, config: adapterConfig, environmentName: "Atlas worker",
          executionTarget: expect.objectContaining({ environmentId, leaseId: lease!.id, transport: "ssh",
            spec: expect.objectContaining({ atlas: expect.objectContaining({ probe: true, sshExecutable: binding.sshExecutable }) }) }),
        });
        expect(await readdir(join(home, "atlas-quarantine"))).toEqual([]);
      }
      expect(claudeProbe).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      await rm(home, { recursive: true, force: true });
    }
  });

  it.each(["regular", "missing", "symlink"] as const)(
    "validates pinned Atlas instructions before acquiring a probe lease (%s)",
    async (kind) => {
      const companyId = randomUUID(), agentId = randomUUID(), environmentId = randomUUID();
      const home = await mkdtemp(join(tmpdir(), "paperclip-atlas-probe-pin-"));
      const credential = join(home, "worker-key");
      const regularFile = join(home, "instructions.md");
      const instructionsFilePath = kind === "regular" ? regularFile : join(home, kind);
      const binding: deployment.AtlasAdmission = {
        companyId, agentId, environmentId, adapterType: "opencode_local", workspaceClass: "copy-scratch",
        command: "/fixture/opencode", standalone: true, model: "openai/gpt-4.1", variant: "high",
        sshExecutable: "/fixture/ssh", host: "127.0.0.1", port: 2222,
        username: "worker", remoteWorkspacePath: "/fixture/workspace", privateKeyCredential: "atlas-key",
        hostKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${"A".repeat(43)}`,
        instructionsFilePath,
      };
      try {
        await writeFile(credential, "fixture-key", { mode: 0o600 });
        await writeFile(regularFile, "Pinned probe policy.\n", "utf8");
        if (kind === "symlink") await symlink(regularFile, instructionsFilePath);
        await db.insert(companies).values({ id: companyId, name: `Atlas pin ${kind}`, issuePrefix: `P${kind.slice(0, 3).toUpperCase()}` });
        const { host, port, username, remoteWorkspacePath, privateKeyCredential, hostKey, command, standalone, model, variant } = binding;
        await db.insert(environments).values({ id: environmentId, name: `Atlas worker ${kind}`, driver: "ssh", status: "active",
          config: { host, port, username, remoteWorkspacePath, privateKeyCredential,
            knownHosts: `[${host}]:${port} ${hostKey}`, strictHostKeyChecking: true } });
        const adapterConfig = { engine: "cli", command, standalone, model, variant };
        const [agent] = await db.insert(agents).values({ id: agentId, companyId, name: "Saved agent", status: "idle",
          adapterType: binding.adapterType, adapterConfig, defaultEnvironmentId: environmentId }).returning();
        vi.spyOn(deployment, "atlasExecutionPolicy").mockReturnValue({ admissions: [binding], home,
          credentialFiles: { [privateKeyCredential]: credential } });
        const report = { adapterType: binding.adapterType, status: "pass" as const, checks: [], testedAt: new Date().toISOString() };
        const openCodeProbe = vi.spyOn(adapters.requireServerAdapter("opencode_local"), "testEnvironment").mockResolvedValue(report);
        const readCredential = vi.spyOn(deployment, "readCredential");

        if (kind !== "regular") {
          await expect(agentEnvironmentTestService(db).testAtlasEnvironment(agent!))
            .rejects.toThrow(kind === "missing" ? "ENOENT" : "not a regular file");
          expect(readCredential).not.toHaveBeenCalled();
          expect(openCodeProbe).not.toHaveBeenCalled();
          expect(await db.select().from(environmentLeases).where(eq(environmentLeases.environmentId, environmentId))).toEqual([]);
        } else {
          expect(await agentEnvironmentTestService(db).testAtlasEnvironment(agent!)).toEqual(report);
          expect(openCodeProbe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            executionTarget: expect.objectContaining({
              spec: expect.objectContaining({
                atlas: expect.objectContaining({ probe: true, instructionsFilePath }),
              }),
            }),
          }));
          const [lease] = await db.select().from(environmentLeases).where(eq(environmentLeases.environmentId, environmentId));
          expect(lease).toMatchObject({ status: "released", provider: "ssh", heartbeatRunId: null });
        }
      } finally {
        vi.restoreAllMocks();
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  it("serializes the root and a subdirectory of one Git checkout under the same key", async () => {
    const home = await mkdtemp(join(tmpdir(), "paperclip-atlas-m3-checkout-key-"));
    try {
      const repo = join(home, "repo \r");
      execFileSync("git", ["init", "-q", repo]);
      const sibling = join(home, "repo");
      execFileSync("git", ["init", "-q", sibling]);
      expect(await resolveGitOwnerRepoRoot(repo)).toBe(await realpath(repo));
      expect(await resolveGitOwnerRepoRoot(sibling)).toBe(await realpath(sibling));
      const subdir = join(repo, "subdir");
      await mkdir(subdir);
      const [company] = await db.insert(companies).values({ name: "Atlas M3", issuePrefix: "CHK" }).returning();
      const companyId = company!.id;
      const [project] = await db.insert(projects).values({ companyId, name: "M3 Project" }).returning();
      const svc = environmentServices.environmentService(db);
      const { id: environmentId } = await svc.ensureLocalEnvironment();
      await db.update(environments).set({ config: { capacity: { maxConcurrentRuns: 4 } } }).where(eq(environments.id, environmentId));
      const results = await Promise.allSettled([repo, subdir].map(async (cwd) => {
        const [agent] = await db.insert(agents).values({ companyId, name: cwd, adapterType: "t3code_local" }).returning();
        const [source] = await db.insert(projectWorkspaces).values({ companyId, projectId: project!.id,
          name: cwd, cwd, sourceType: "local_path" }).returning();
        const [issue] = await db.insert(issues).values({ companyId, projectId: project!.id,
          projectWorkspaceId: source!.id, title: cwd }).returning();
        const binding: deployment.AtlasT3CodeAdmission = { companyId, agentId: agent!.id, environmentId,
          adapterType: "t3code_local", command: join(home, "m3"), baseDir: home, provider: "codex",
          model: "model", allowedWorkspaceRoots: [home] };
        const { identity } = await atlas.resolveAtlasT3Workspace(db, binding, issue!.id, executionWorkspaceService(db));
        return atlas.acquireAtlasExecution({ environments: svc, binding, runId: null, issueId: issue!.id, workspace: identity });
      }));
      expect(results.filter(result => result.status === "rejected")).toEqual([
        expect.objectContaining({ reason: expect.any(environmentServices.AtlasM3CheckoutBusyError) }),
      ]);
      expect(results.filter(result => result.status === "fulfilled")).toEqual([
        expect.objectContaining({ value: expect.objectContaining({ lease: expect.objectContaining({
          metadata: expect.objectContaining({ atlasM3WorkspacePath: await realpath(repo) }),
        }) }) }),
      ]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it.each(["claim released", "binding changed", "issue bound", "capacity exhausted"] as const)(
    "rechecks a wake that contends with a foreign company's lease (%s)",
    async (change) => {
      const home = await mkdtemp(join(tmpdir(), "paperclip-atlas-foreign-checkout-"));
      try {
        const responsibleUserId = randomUUID();
        await db.insert(authUsers).values({
          id: responsibleUserId, name: "Waiter operator", email: `${responsibleUserId}@example.test`,
          createdAt: new Date(), updatedAt: new Date(),
        });
        const [owner, waiter] = await db.insert(companies).values([
          { name: "Foreign owner", issuePrefix: "FOR" },
          { name: "Waiter", issuePrefix: "WAI", defaultResponsibleUserId: responsibleUserId },
        ]).returning();
        await db.insert(companyMemberships).values({
          companyId: waiter!.id, principalType: "user", principalId: responsibleUserId, membershipRole: "owner",
        });
        const svc = environmentServices.environmentService(db);
        const { id: environmentId } = await svc.ensureLocalEnvironment();
        const capacityExhausted = change === "capacity exhausted";
        const singleSlot = capacityExhausted || change === "claim released";
        await db.update(environments).set({ config: { capacity: { maxConcurrentRuns: singleSlot ? 1 : 4 } } })
          .where(eq(environments.id, environmentId));
        const command = join(home, "m3");
        const options = { thought_level: "high", fast: false };
        const [ownerAgent, waiterAgent] = await db.insert(agents).values([
          { companyId: owner!.id, name: "Foreign agent", adapterType: "t3code_local" },
          { companyId: waiter!.id, name: "Waiting agent", adapterType: "t3code_local", status: "idle",
            defaultEnvironmentId: environmentId, adapterConfig: { command, provider: "codex", model: "model", options } },
        ]).returning();
        const [foreignIssue] = await db.insert(issues).values({ companyId: owner!.id, title: "Foreign task" }).returning();
        const old = new Date(Date.now() - 24 * 60 * 60_000);
        const [foreignRun] = await db.insert(heartbeatRuns).values({
          companyId: owner!.id, agentId: ownerAgent!.id, issueId: foreignIssue!.id,
          invocationSource: "on_demand", status: "failed", startedAt: old, finishedAt: old,
        }).returning();
        const receipt = { command: "/foreign/m3", baseDir: "/foreign/native", threadId: "foreign-thread", runId: "foreign-daemon-run" };
        const [incumbent] = await db.insert(environmentLeases).values({
          companyId: owner!.id, environmentId, heartbeatRunId: foreignRun!.id, issueId: foreignIssue!.id,
          status: "active", provider: "local", leasePolicy: "ephemeral", lastUsedAt: old,
          metadata: { atlasM3: true, atlasM3WorkspacePath: capacityExhausted ? "/another-checkout" : await realpath(home), stopVerificationRequired: true,
            stopVerified: false, atlasM3StopReceipt: receipt },
        }).returning();
        if (singleSlot) {
          expect(await canicodeCapacity(db, environmentId)).toEqual({ total: 1, available: 0 });
          await expect(svc.acquireLease({
            companyId: waiter!.id, environmentId, maxConcurrentRuns: 1, atlasM3Workspace: await realpath(home),
          })).rejects.toBeInstanceOf(capacityExhausted
            ? environmentServices.EnvironmentCapacityExhaustedError
            : environmentServices.AtlasM3CheckoutBusyError);
        }
        const binding: deployment.AtlasT3CodeAdmission = { companyId: waiter!.id, agentId: waiterAgent!.id, environmentId,
          adapterType: "t3code_local", command, baseDir: home, provider: "codex",
          model: "model", options, allowedWorkspaceRoots: [home] };
        const policy = vi.spyOn(deployment, "atlasExecutionPolicy").mockReturnValue({ admissions: [binding], home, credentialFiles: {} });

        let issueId: string | null = null;
        if (change === "issue bound") {
          const [project] = await db.insert(projects).values({ companyId: waiter!.id, name: "Waiter project" }).returning();
          const [source] = await db.insert(projectWorkspaces).values({
            companyId: waiter!.id, projectId: project!.id, name: "Shared root", cwd: home, sourceType: "local_path",
          }).returning();
          const [issue] = await db.insert(issues).values({
            companyId: waiter!.id, projectId: project!.id, projectWorkspaceId: source!.id,
            assigneeAgentId: waiterAgent!.id, title: "Waiting task",
          }).returning();
          issueId = issue!.id;
        }
        const queued = await heartbeat.invoke(waiterAgent!.id, "on_demand", issueId ? { issueId } : {}, "manual");
        const finished = await waitForRunToFinish(heartbeat, queued!.id);
        expect(finished).toMatchObject({
          status: "cancelled",
          error: capacityExhausted ? `Environment ${environmentId} has no free run slot` : "Atlas M3 checkout is busy",
        });
        await heartbeat.drainActiveRunExecutions();
        const [retry] = await db.select().from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.companyId, waiter!.id), eq(heartbeatRuns.status, "scheduled_retry")));
        expect(retry).toMatchObject({ issueId, scheduledRetryReason: "workspace_busy" });
        if (capacityExhausted) {
          expect(finished).toMatchObject({
            resultJson: { workspaceBusy: { capacityEnvironmentId: environmentId } },
          });
          expect(retry!.contextSnapshot).not.toHaveProperty("workspaceBusyWait");
          return;
        }
        const checkAt = new Date(retry!.scheduledRetryAt!.getTime() + 60 * 60_000);
        expect((await heartbeat.promoteDueScheduledRetries(checkAt)).runIds).not.toContain(retry!.id);
        const parked = await heartbeat.getRun(retry!.id);
        expect(parked?.status).toBe("scheduled_retry");
        expect(new Date(parked!.scheduledRetryAt!).getTime()).toBeGreaterThan(checkAt.getTime());
        const waiterRuns = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, waiter!.id));
        expect(waiterRuns).toHaveLength(2);
        const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.companyId, waiter!.id));
        const visible = JSON.stringify({ waiterRuns, events });
        for (const foreign of [owner!.id, incumbent!.id, foreignRun!.id, foreignIssue!.id, ...Object.values(receipt)]) {
          expect(visible).not.toContain(foreign);
        }
        expect(await svc.getLeaseById(incumbent!.id)).toMatchObject({ status: "active", metadata: incumbent!.metadata });

        if (change === "claim released" || change === "issue bound") {
          await db.update(environmentLeases).set({ status: "released" }).where(eq(environmentLeases.id, incumbent!.id));
        } else {
          const replacement = join(home, "new-checkout");
          await mkdir(replacement);
          policy.mockReturnValue({ admissions: [{ ...binding, allowedWorkspaceRoots: [replacement] }], home, credentialFiles: {} });
        }
        const nextCheck = new Date(new Date(parked!.scheduledRetryAt!).getTime() + 1_000);
        expect((await heartbeat.promoteDueScheduledRetries(nextCheck)).runIds).toContain(retry!.id);
      } finally {
        vi.restoreAllMocks();
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { stopVerified: false },
    { stopVerificationRequired: true },
    { stopVerified: true },
    { stopVerificationRequired: false },
    { stopVerificationRequired: false, stopVerified: "false" },
    {},
  ])("diagnoses a legacy Atlas M3 hold with incomplete stop metadata (%j)", async (stopMetadata) => {
    const [company] = await db.insert(companies).values({ name: "Legacy Atlas M3", issuePrefix: "LAT" }).returning();
    const companyId = company!.id;
    const [agent] = await db.insert(agents).values({ companyId, name: "Legacy agent", adapterType: "t3code_local" }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent!.id, invocationSource: "on_demand", status: "failed", finishedAt: new Date(),
    }).returning();
    const svc = environmentServices.environmentService(db);
    const { id: environmentId } = await svc.ensureLocalEnvironment();
    const metadata = { atlasM3: true, atlasM3Host: hostname(), ...stopMetadata,
      atlasM3StopReceipt: { command: "/legacy/m3", baseDir: "/legacy/native", threadId: "legacy-thread", runId: "legacy-run" } };
    const [lease] = await db.insert(environmentLeases).values({
      companyId, environmentId, heartbeatRunId: run!.id, status: "active", provider: "local", leasePolicy: "ephemeral", metadata,
    }).returning();
    const verify = vi.spyOn(m3, "inspectPinnedThread").mockResolvedValue(null);
    const warnings = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      expect(await recheckHeldAtlasM3Lease(db, lease!)).toBe(false);
      expect(warnings).toHaveBeenCalledWith({ leaseId: lease!.id, reason: "missing_receipt" }, "Atlas M3 checkout lease retained");
      warnings.mockClear();
      expect(await heartbeat.sweepOrphanedActiveLeases({ leaseId: lease!.id, backoffMs: 0 })).toEqual({ recovered: 0 });
      expect(warnings).toHaveBeenCalledWith({ leaseId: lease!.id, reason: "missing_receipt" }, "Atlas M3 checkout lease retained");
      const [record] = await OWNABLE_KINDS.find(kind => kind.id === "environment_run_lease_active")!.listForRuns!(db, [run!.id]);
      expect(await settleEnvironmentRunLease(db, record!, { now: new Date(), proof: { verdict: "gone", reason: "pid_dead" } }))
        .toEqual({ settled: false, reason: "t3code_stop_unverified" });
      expect(await svc.releaseLease(lease!.id)).toBeNull();
      expect(verify).not.toHaveBeenCalled();
      expect(await svc.getLeaseById(lease!.id)).toMatchObject({ status: "active", releasedAt: null, metadata });
    } finally {
      warnings.mockRestore();
      verify.mockRestore();
    }
  });

  it.each(["intake", "project", "worktree", "fake-worktree", "foreign-worktree", "wrong-back-pointer", "preparation-worktree-drift", "dispatch-worktree-drift",
    "fresh-worktree", "fresh-worktree-hold", "fresh-worktree-contention", "fresh-worktree-parent-retarget", "default-isolation", "operator-branch", "worktree-escape", "binding-change",
    "fresh-worktree-registered-collision", "fresh-worktree-registered-capacity", "fresh-worktree-capacity-collision", "fresh-worktree-capacity-exhausted",
    "destination-filter", "primary-branch", "repo-ref", "repo-ref-drift",
    "dispatch-binding-change", "dispatch-policy-change", "override", "missing", "escape", "remote", "unverified",
    "missing-daemon-run-id", "waiting", "timeout", "cancelled", "token-refresh", "canicode-waiting", "canicode-missing-key",
    "c2-early-stop", "canicode-stop-spawn-race", "canicode-recovered-stop", "canicode-recover-lease", "canicode-recover-queued",
    "canicode-refused-start", "canicode-fresh-continuation", "canicode-pinned-base", "canicode-foreign-base",
    "canicode-undrained", "canicode-late-stop", "canicode-launcher-other-checkout", "canicode-launcher-disappears"] as const)(
    "dispatches the Atlas daemon only on its pinned local workspace (%s)", async (kind) => {
    const companyId = randomUUID(), agentId = randomUUID();
    const home = await mkdtemp(join(tmpdir(), "paperclip-atlas-m3-run-"));
    const spawnRace = kind === "canicode-stop-spawn-race";
    const earlyStop = kind === "c2-early-stop" || spawnRace;
    const recoveredStop = kind === "canicode-recovered-stop";
    const recoveryViaPromotion = kind === "canicode-recover-lease";
    const refusedStart = kind === "canicode-refused-start";
    const recoverLease = recoveryViaPromotion || kind === "canicode-recover-queued" || refusedStart;
    const undrained = kind === "canicode-undrained";
    const lateStop = kind === "canicode-late-stop";
    const canicode = earlyStop || kind.startsWith("canicode-");
    const product = canicode ? "canicode" : "m3";
    const bin = await mkdtemp(join(tmpdir(), "paperclip-atlas-fixture-launcher-"));
    const baseDir = recoverLease ? join(bin, "daemon") : join(home, "native");
    const launcherRoot = recoverLease ? join(baseDir, "runtime") : bin;
    const command = join(launcherRoot, earlyStop ? "c2" : product);
    const foreignLauncher = kind === "canicode-launcher-other-checkout";
    const missingLauncher = kind === "canicode-launcher-disappears";
    const issueWorkspace = join(home, "project");
    const heldWorktree = kind === "fresh-worktree-hold";
    const retargetParent = kind === "fresh-worktree-parent-retarget";
    const registeredCollision = kind === "fresh-worktree-registered-collision";
    const registeredCapacity = kind === "fresh-worktree-registered-capacity";
    const registeredContention = registeredCollision || registeredCapacity;
    const claimContention = kind === "fresh-worktree-contention" || retargetParent || registeredCollision;
    const capacityCollision = kind === "fresh-worktree-capacity-collision" || registeredCapacity;
    const capacityExhausted = kind === "fresh-worktree-capacity-exhausted";
    const singleSlot = capacityCollision || capacityExhausted;
    const defaultIsolation = kind === "default-isolation" || retargetParent;
    const explicitStrategy = kind === "fresh-worktree";
    const pinnedBase = kind === "canicode-pinned-base" || kind === "canicode-foreign-base";
    const repoRef = pinnedBase || kind === "repo-ref" || kind === "repo-ref-drift";
    const destinationFilter = kind === "destination-filter";
    const primaryBranch = kind === "primary-branch";
    const freshContinuation = kind === "canicode-fresh-continuation";
    const isolated = freshContinuation || explicitStrategy || kind === "worktree-escape" || heldWorktree || claimContention || defaultIsolation || singleSlot ||
      repoRef || destinationFilter || primaryBranch;
    const worktreeDrift = kind === "preparation-worktree-drift" || kind === "dispatch-worktree-drift";
    const fakeBinding = kind === "fake-worktree" || kind === "foreign-worktree" || kind === "wrong-back-pointer";
    const boundWorktree = kind === "worktree" || fakeBinding || worktreeDrift;
    const dispatchDrift = kind === "dispatch-binding-change" || kind === "dispatch-policy-change" || kind === "dispatch-worktree-drift";
    const refused = dispatchDrift || worktreeDrift || fakeBinding || destinationFilter || primaryBranch || kind === "repo-ref-drift" || kind === "canicode-foreign-base" ||
      ["operator-branch", "missing", "escape", "remote", "binding-change", "worktree-escape", "override"].includes(kind);
    const missingDaemonRunId = kind === "missing-daemon-run-id";
    const waiting = kind === "waiting" || kind === "canicode-waiting" || heldWorktree || undrained;
    const unverified = waiting || missingDaemonRunId || recoverLease || ["unverified", "timeout", "cancelled"].includes(kind);
    const hangs = earlyStop || kind === "timeout" || kind === "cancelled";
    const worktreePath = join(home, "worktree");
    const worktreeParentDir = defaultIsolation ? join(issueWorkspace, ".paperclip", "worktrees") : join(home, "managed-worktrees");
    const helperMarker = join(home, "unexpected-git-helper");
    let headBefore: Buffer | undefined;
    const alias = join(home, "project-alias");
    const registration = join(home, "registered");
    const m3AdmissionPrivateKeyFile = join(home, "m3-admission.pem");
    const canicodeAdmissionPrivateKeyFile = join(home, "canicode-admission.pem");
    const invocationPath = join(home, "invocation.json");
    let daemonIdle = lateStop || freshContinuation || pinnedBase;
    const admittedRunId = canicode ? "canicode-admitted-run" : "m3-run";
    let daemonQueued = recoverLease;
    let pendingBackgroundTasks = earlyStop || recoveredStop || undrained || recoverLease ? 1 : 0;
    let postStopPolls = 0;
    let onUndrainedStopPoll: (() => void) | undefined;
    let daemonRunId = admittedRunId;
    let admissionRequired = true;
    let fingerprint: string | null = null;
    let receiptAvailable = recoveredStop;
    let receiptPruned = false;
    let projectReads = 0;
    const receiptSeen = Promise.withResolvers<void>();
    const accountingEntered = Promise.withResolvers<Record<string, unknown> | null>();
    const releaseAccounting = Promise.withResolvers<void>();
    const lateAbort = Promise.withResolvers<void>();
    const waitingToSpawn = Promise.withResolvers<void>();
    const allowSpawn = Promise.withResolvers<void>();
    const spawned = Promise.withResolvers<NonNullable<ReturnType<typeof adapters.runningProcesses.get>>>();
    const mutations: unknown[] = [];
    const receiptRequests: unknown[] = [];
    const drainRequests: unknown[] = [];
    const http = createServer(async (req, res) => {
      if (req.url !== "/api/projects" || req.headers.authorization !== "Bearer fixture-native-token") return res.writeHead(401).end();
      const workspaceRoot = await readFile(registration, "utf8").catch(() => null);
      if (missingLauncher && ++projectReads === 2) await rename(command, join(launcherRoot, "removed"));
      res.end(JSON.stringify({ projects: workspaceRoot ? [{ id: "verified-project", workspaceRoot, updatedAt: "2026-12-01T00:00:00Z" }] : [] }));
    });
    const ws = new WebSocketServer({ server: http });
    ws.on("connection", (socket) => socket.on("message", (data) => {
      const { id, tag, payload } = JSON.parse(data.toString());
      let exit;
      if (tag === "orchestration.dispatchCommand") {
        mutations.push(payload);
        if (canicode && payload.threadId === "m3-thread" && payload.type === "queued-run.cancel" &&
            payload.runId === daemonRunId && daemonQueued) {
          daemonQueued = false;
          if (recoveryViaPromotion) {
            // Promotion wins immediately before the daemon handles queued cancellation.
            exit = { _tag: "Failure", cause: [{ _tag: "Fail", error: { message: "run already promoted" } }] };
          } else {
            daemonIdle = true;
            pendingBackgroundTasks = 0;
            exit = { _tag: "Success", value: { sequence: 1 } };
          }
        } else if (canicode && payload.threadId === "m3-thread" && payload.type === "thread.stop" &&
            payload.expectedRunId === daemonRunId && (earlyStop || recoveredStop || recoverLease || undrained)) {
          daemonIdle = true;
          if (!undrained) pendingBackgroundTasks = 0;
          exit = { _tag: "Success", value: { sequence: 1 } };
        } else {
          exit = { _tag: "Failure", cause: [{ _tag: "Fail", error: { message: "stop unavailable" } }] };
        }
      } else {
        let value;
        if (tag === "orchestration.getPaperclipAdmissionReceipt") {
          receiptRequests.push(payload);
          value = { found: receiptAvailable, threadId: receiptAvailable ? "m3-thread" : null,
            admittedRunId: receiptAvailable && !receiptPruned ? admittedRunId : null };
        } else if (tag === "orchestration.getPaperclipAdmissionStatus") {
          value = { admissionRequired, publicKeyFingerprint: fingerprint };
        } else if (tag === "orchestration.getPaperclipRunDrainState") {
          drainRequests.push(payload);
          const present = payload.threadId === "m3-thread" && payload.admittedRunId === daemonRunId;
          value = { threadExists: true, projectId: "verified-project", worktreePath: null,
            admittedRunPresent: present, admittedRunStatus: daemonQueued ? "queued"
              : daemonIdle ? "completed" : waiting ? "waiting" : "running",
            admittedRunQueueHeld: daemonQueued, drained: present && daemonIdle && pendingBackgroundTasks === 0,
            pendingBackgroundTaskCount: pendingBackgroundTasks, liveFamilyThreadCount: 0 };
        } else {
          value = { thread: { id: "m3-thread", projectId: "verified-project", worktreePath: null },
            runs: [{ id: daemonRunId, status: unverified && !daemonIdle && !missingDaemonRunId ? (waiting ? "waiting" : "running") : "completed" }],
            providerTurns: [], providerThreads: [], turnItems: [],
            subagents: waiting && !daemonIdle ? [{ status: "running" }] : [] };
        }
        exit = { _tag: "Success", value };
      }
      socket.send(JSON.stringify({ _tag: "Exit", requestId: id, exit }));
      if (undrained && daemonIdle && tag === "orchestration.getPaperclipRunDrainState" && pendingBackgroundTasks > 0) {
        postStopPolls++;
        onUndrainedStopPoll?.();
      }
    }));
    const listening = Promise.withResolvers<void>();
    http.listen(0, "127.0.0.1", listening.resolve);
    await listening.promise;
    try {
      const instance = instanceSettingsService(db);
      const m3Keys = generateKeyPairSync("ed25519");
      await writeFile(m3AdmissionPrivateKeyFile, m3Keys.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
      let signingPublicKey = m3Keys.publicKey;
      if (canicode && kind !== "canicode-missing-key") {
        const canicodeKeys = generateKeyPairSync("ed25519");
        signingPublicKey = canicodeKeys.publicKey;
        fingerprint = createHash("sha256").update(signingPublicKey.export({ type: "spki", format: "der" })).digest("hex");
        await writeFile(canicodeAdmissionPrivateKeyFile, canicodeKeys.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
      }
      const publicKey = signingPublicKey.export({ type: "spki", format: "pem" });
      if (isolated || kind === "operator-branch" || kind === "dispatch-policy-change") {
        await instance.updateExperimental({ enableIsolatedWorkspaces: true, enableIsolatedWorkspacesByDefault: defaultIsolation });
      }
      const port = (http.address() as AddressInfo).port;
      await mkdir(join(baseDir, "userdata"), { recursive: true });
      await writeFile(join(baseDir, "userdata", canicode ? "server.json" : "server-runtime.json"), JSON.stringify({
        version: 1, startedAt: "2026-12-01T00:00:00Z", pid: process.pid, port, origin: `http://127.0.0.1:${port}`,
      }));
      await mkdir(launcherRoot, { recursive: true });
      await writeFile(command, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const envKeys = ${JSON.stringify(canicode ? ["CANICODE_HOME"] : ["M3CODE_BASE_DIR", "T3CODE_HOME", "M3CODE_HOME"])};
const env = envKeys.map(key => process.env[key]);
if (JSON.stringify(env) !== JSON.stringify(${JSON.stringify(canicode ? [baseDir] : [baseDir, baseDir, join(baseDir, "m3")])})) process.exit(91);
if (args[0] === "--version") console.log("M3 fixture");
else if (args[0] === "auth") {
  if (args[2] === "issue") console.log(JSON.stringify({ sessionId: "fixture-native-session", token: "fixture-native-token" }));
}
else if (args[0] === "project" && args[1] === "add") {
  fs.writeFileSync(${JSON.stringify(registration)}, args[2]);
}
else if (args[1] === "list") console.log("[]");
else {
  if (process.cwd() !== fs.readFileSync(${JSON.stringify(registration)}, "utf8")) process.exit(92);
  const admissionIndex = args.indexOf("--admission");
  if (admissionIndex === -1 || args.includes("--tag")) process.exit(95);
  const [payload, signature] = fs.readFileSync(args[admissionIndex + 1], "utf8").split(".");
  if (!require("node:crypto").verify(null, Buffer.from(${JSON.stringify(`${product}-paperclip-launch-v1.`)} + payload),
      ${JSON.stringify(publicKey)}, Buffer.from(signature, "base64url"))) process.exit(96);
  const admission = JSON.parse(Buffer.from(payload, "base64url"));
  const prompt = fs.readFileSync(0, "utf8");
  const tokenPath = prompt.match(/^PAPERCLIP_API_KEY_FILE=(.+)$/m)?.[1];
  if (!tokenPath) process.exit(93);
  const token = fs.readFileSync(tokenPath, "utf8");
  if (prompt.includes(token)) process.exit(94);
  // Keep the claims for assertions, not the credential.
  fs.writeFileSync(${JSON.stringify(invocationPath)}, JSON.stringify({ cwd: process.cwd(), args, tokenPath, admission, claims: JSON.parse(Buffer.from(token.split(".")[1], "base64url")) }));
  if (${earlyStop}) {
    console.log(JSON.stringify({ event: "admitted", threadId: "m3-thread", runId: ${JSON.stringify(admittedRunId)}, admittedRunId: ${JSON.stringify(admittedRunId)} }));
    require("node:net").createServer().listen(0, "127.0.0.1");
    return;
  }
  if (${recoveredStop || recoverLease}) process.exit(1);
  console.log(JSON.stringify({ threadId: "m3-thread", runId: ${JSON.stringify(missingDaemonRunId ? null : canicode ? "canicode-later-run" : admittedRunId)},
    ...${JSON.stringify(canicode ? { admittedRunId } : {})},
    status: ${JSON.stringify(waiting ? "waiting" : unverified && !missingDaemonRunId && !undrained ? "running" : "completed")}, reply: "ok", error: null }));
  if (${JSON.stringify(hangs)}) require("node:net").createServer().listen(0, "127.0.0.1");
  if (${JSON.stringify(unverified && !missingDaemonRunId && !undrained)}) process.exitCode = ${waiting ? 2 : 1};
}
`, { mode: 0o700 });
      const responsibleUserId = randomUUID();
      await db.insert(authUsers).values({ id: responsibleUserId, name: "Atlas operator",
        email: `${responsibleUserId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
      await db.insert(companies).values({ id: companyId, name: "Atlas M3", issuePrefix: "ATLM",
        defaultResponsibleUserId: responsibleUserId });
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: responsibleUserId,
        membershipRole: "owner" });
      const board = () => {
        const app = express();
        app.use(express.json(), (req, _res, next) => {
          req.actor = { type: "board", userId: responsibleUserId, companyIds: [companyId], source: "session", isInstanceAdmin: false };
          next();
        });
        app.use("/api", agentRoutes(db));
        app.use(errorHandler);
        return request(app);
      };
      const environmentsSvc = environmentServices.environmentService(db);
      const { id: environmentId } = await environmentsSvc.ensureLocalEnvironment();
      if (heldWorktree || claimContention || singleSlot) {
        await db.update(environments).set({ config: { capacity: { maxConcurrentRuns: singleSlot ? 1 : 4 } } }).where(eq(environments.id, environmentId));
      }
      const binding: deployment.AtlasAdmission = {
        companyId, agentId, environmentId, adapterType: "t3code_local", command, baseDir,
        ...(canicode ? { canicodeEnvironmentId: "canicode-instance", provider: "ohmypi", model: "openai-codex/gpt-6.2-sol", options: { thinking: "medium" } }
          : { provider: "codex", model: "vendor/model", options: { thought_level: "high", fast: false } }),
        allowedWorkspaceRoots: [await realpath(home)],
      };
      const [agent] = await db.insert(agents).values({ id: agentId, companyId, name: "M3 agent", status: "idle",
        adapterType: binding.adapterType, adapterConfig: { command, provider: binding.provider, model: binding.model, options: binding.options,
          ...(hangs || recoverLease ? { timeoutSec: kind === "timeout" ? 1 : 15, graceSec: 1 } : {}) },
        defaultEnvironmentId: environmentId }).returning();
      let issueId: string | undefined;
      if (kind === "project" || boundWorktree || isolated || refused) {
        await mkdir(issueWorkspace);
        const sourcePath = kind === "fresh-worktree" ? join(issueWorkspace, "subdir") : issueWorkspace;
        if (sourcePath !== issueWorkspace) await mkdir(sourcePath);
        await symlink(kind === "escape" ? tmpdir() : kind === "missing" ? join(home, "missing") : sourcePath, alias);
        const [project] = await db.insert(projects).values({ companyId, name: "M3 Project", executionWorkspacePolicy: defaultIsolation ? null : {
          enabled: true, defaultMode: isolated ? "isolated_workspace" : "shared_workspace",
          workspaceStrategy: isolated ? { type: "git_worktree",
            ...(explicitStrategy ? { worktreeParentDir: "../managed-worktrees", baseRef: "fixture-base", branchTemplate: "atlas-{{issue.identifier}}" }
              : { worktreeParentDir, ...(destinationFilter || primaryBranch ? { branchTemplate: "atlas-{{issue.identifier}}" } : {}) }) }
            : { type: "project_primary" },
        } }).returning();
        const [source] = await db.insert(projectWorkspaces).values({ companyId, projectId: project!.id,
          name: "Registered root", cwd: alias, sourceType: kind === "remote" ? "remote_managed" : "local_path",
          isPrimary: true, repoRef: repoRef ? "fixture-base" : null }).returning();
        const [issue] = await db.insert(issues).values({ companyId, projectId: project!.id, projectWorkspaceId: source!.id,
          workspaceSelection: kind === "operator-branch" ? { version: 1, source: "project",
            selection: { kind: "configured_source", projectWorkspaceId: source!.id, mode: "shared" } }
            : isolated && !defaultIsolation ? { version: 1, source: "project",
              selection: { kind: "configured_source", projectWorkspaceId: source!.id, mode: "managed_isolated" } } : null,
          executionWorkspaceSettings: kind === "override" ? { mode: "shared_workspace", workspaceStrategy: { type: "project_primary", cwd: home } }
            : isolated && !defaultIsolation ? { mode: "isolated_workspace" }
              : defaultIsolation || kind === "operator-branch" || kind === "dispatch-policy-change" ? null : { mode: "shared_workspace" },
          identifier: "ATLM-1", title: "Work in the registered workspace", assigneeAgentId: agentId }).returning();
        issueId = issue!.id;
        if (kind === "operator-branch") {
          await db.update(projects).set({ executionWorkspacePolicy: {
            enabled: true, defaultMode: "operator_branch", workspaceStrategy: { type: "project_primary" },
          } }).where(eq(projects.id, project!.id));
        }
        const gitOptions = { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } };
        const init = (cwd: string) => {
          execFileSync("git", ["init", "-q", "--initial-branch=main", cwd], gitOptions);
          commit(cwd, "Initial");
        };
        const commit = (cwd: string, message: string) => execFileSync("git", ["-C", cwd, "-c", "user.name=Fixture",
          "-c", "user.email=fixture@example.test", "commit", "-qm", message, "--allow-empty"], gitOptions);
        if (boundWorktree || isolated || kind === "dispatch-policy-change") init(issueWorkspace);
        if (repoRef || primaryBranch) {
          execFileSync("git", ["-C", issueWorkspace, "tag", "fixture-base"], gitOptions);
          commit(issueWorkspace, "After base");
        }
        if (pinnedBase) {
          const ref = kind === "canicode-pinned-base" ? "fixture-base" : "HEAD";
          const baseRef = execFileSync("git", ["-C", issueWorkspace, "rev-parse", ref], gitOptions).toString().trim();
          await db.update(issues).set({ workspaceSelection: null, executionWorkspaceSettings: {
            mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree", baseRef },
          } }).where(eq(issues.id, issueId));
        }
        if (primaryBranch) {
          execFileSync("git", ["-C", issueWorkspace, "update-ref", "refs/remotes/origin/main", "main"], gitOptions);
          execFileSync("git", ["-C", issueWorkspace, "checkout", "-qb", "atlas-ATLM-1", "fixture-base"], gitOptions);
          headBefore = execFileSync("git", ["-C", issueWorkspace, "rev-parse", "HEAD"], gitOptions);
          await db.update(projects).set({ executionWorkspacePolicy: {
            enabled: true, defaultMode: "isolated_workspace",
            workspaceStrategy: { type: "git_worktree", worktreeParentDir, baseRef: "origin/main", branchTemplate: "atlas-{{issue.identifier}}" },
          } }).where(eq(projects.id, project!.id));
        }
        if (destinationFilter) {
          await writeFile(join(issueWorkspace, ".gitattributes"), "filtered filter=atlas-fixture\n");
          await writeFile(join(issueWorkspace, "filtered"), "tracked\n");
          execFileSync("git", ["-C", issueWorkspace, "add", ".gitattributes", "filtered"], gitOptions);
          commit(issueWorkspace, "Add filtered file");
          const filter = join(home, "filter");
          await writeFile(filter, `#!/bin/sh\nprintf called > '${helperMarker}'\ncat\n`, { mode: 0o700 });
          const filterConfig = join(home, "filter.config");
          execFileSync("git", ["config", "--file", filterConfig, "filter.atlas-fixture.smudge", filter], gitOptions);
          execFileSync("git", ["-C", issueWorkspace, "config",
            `includeIf.gitdir:${issueWorkspace}/.git/worktrees/atlas-ATLM-1.path`, filterConfig], gitOptions);
        }
        if (kind === "repo-ref-drift") {
          const prepare = workspaces.prepareHeartbeatWorkspace;
          vi.spyOn(workspaces, "prepareHeartbeatWorkspace").mockImplementationOnce(async (workspaceDb, input) => {
            await db.update(projectWorkspaces).set({ repoRef: "main" }).where(eq(projectWorkspaces.id, source!.id));
            return prepare(workspaceDb, input);
          });
        }
        if (explicitStrategy) {
          execFileSync("git", ["-C", issueWorkspace, "tag", "fixture-base"], gitOptions);
          commit(issueWorkspace, "After base");
          const hooks = join(home, "hooks");
          await mkdir(hooks);
          const hook = join(hooks, "post-checkout");
          await writeFile(hook, `#!/bin/sh\nprintf called > '${helperMarker}'\n`, { mode: 0o700 });
          execFileSync("git", ["-C", issueWorkspace, "config", "core.hooksPath", hooks], gitOptions);
          execFileSync("git", ["-C", issueWorkspace, "config", "core.fsmonitor", hook], gitOptions);
          vi.stubEnv("GIT_CONFIG_PARAMETERS", "not-a-valid-config-parameter");
        }
        if (boundWorktree) {
          if (kind === "fake-worktree") await mkdir(worktreePath);
          else {
            const owner = kind === "foreign-worktree" ? join(home, "other-repo") : issueWorkspace;
            if (owner !== issueWorkspace) init(owner);
            execFileSync("git", ["-C", owner, "worktree", "add", "-qb", "bound", worktreePath], gitOptions);
            if (kind === "wrong-back-pointer") {
              const other = join(home, "other-worktree");
              execFileSync("git", ["-C", owner, "worktree", "add", "-qb", "other", other], gitOptions);
              await writeFile(join(worktreePath, ".git"), await readFile(join(other, ".git")));
            }
          }
          const [worktree] = await db.insert(executionWorkspaces).values({ companyId, projectId: project!.id,
            projectWorkspaceId: source!.id, sourceIssueId: issueId, name: "Registered worktree",
            mode: "isolated_workspace", strategyType: "git_worktree", providerType: "git_worktree", cwd: worktreePath }).returning();
          await db.update(issues).set({ executionWorkspaceId: worktree!.id,
            workspaceSelection: { version: 1, source: "explicit", selection: { kind: "existing", workspaceId: worktree!.id } },
            executionWorkspacePreference: "reuse_existing", executionWorkspaceSettings: { mode: "reuse_existing", workspaceStrategy: { type: "git_worktree" } },
          }).where(eq(issues.id, issueId));
        }
        if (kind === "worktree-escape") await symlink(tmpdir(), worktreeParentDir);
        if (worktreeDrift) {
          const prepare = workspaces.prepareHeartbeatWorkspace;
          vi.spyOn(workspaces, "prepareHeartbeatWorkspace").mockImplementationOnce(async (workspaceDb, input) => {
            const prepared = dispatchDrift ? await prepare(workspaceDb, input) : null;
            await rm(join(worktreePath, ".git"));
            return prepared ?? prepare(workspaceDb, input);
          });
        }
        if (kind === "binding-change" || kind === "dispatch-binding-change") {
          const [replacement] = await db.insert(projectWorkspaces).values({ companyId, projectId: project!.id,
            name: "Replacement", cwd: await realpath(home), sourceType: "local_path" }).returning();
          const prepare = workspaces.prepareHeartbeatWorkspace;
          vi.spyOn(workspaces, "prepareHeartbeatWorkspace").mockImplementationOnce(async (workspaceDb, input) => {
            const prepared = kind === "dispatch-binding-change" ? await prepare(workspaceDb, input) : null;
            await db.update(issues).set({ projectWorkspaceId: replacement!.id,
              workspaceBindingRevision: sql`${issues.workspaceBindingRevision} + 1` }).where(eq(issues.id, issueId!));
            return prepared ?? prepare(workspaceDb, input);
          });
        }
        if (kind === "dispatch-policy-change") {
          const prepare = workspaces.prepareHeartbeatWorkspace;
          vi.spyOn(workspaces, "prepareHeartbeatWorkspace").mockImplementationOnce(async (workspaceDb, input) => {
            const prepared = await prepare(workspaceDb, input);
            await db.update(projects).set({ executionWorkspacePolicy: {
              enabled: true, defaultMode: "isolated_workspace", workspaceStrategy: { type: "git_worktree" },
            } }).where(eq(projects.id, project!.id));
            return prepared;
          });
        }
      }
      const bindings = [binding];
      if (foreignLauncher) bindings.push({ ...binding, agentId: randomUUID(), companyId: randomUUID(), allowedWorkspaceRoots: [bin] });
      const policy = { admissions: bindings, home, credentialFiles: {}, m3AdmissionPrivateKeyFile,
        ...(canicode && kind !== "canicode-missing-key" ? { canicodeAdmissionPrivateKeyFile } : {}) };
      const policySpy = vi.spyOn(deployment, "atlasExecutionPolicy").mockReturnValue(policy);
      if (earlyStop) {
        const adapter = adapters.requireServerAdapter("t3code_local");
        const execute = adapter.execute;
        vi.spyOn(adapter, "execute").mockImplementationOnce(ctx => execute({
          ...ctx,
          ...(spawnRace ? {
            onMeta: async meta => {
              await ctx.onMeta?.(meta);
              waitingToSpawn.resolve();
              await allowSpawn.promise;
            },
            onSpawn: async meta => {
              const child = adapters.runningProcesses.get(ctx.runId);
              if (!child) throw new Error("Child was not registered before onSpawn");
              spawned.resolve(child);
              await ctx.onSpawn?.(meta);
              if (!ctx.signal!.aborted) {
                const abort = Promise.withResolvers<void>();
                ctx.signal!.addEventListener("abort", () => abort.resolve(), { once: true });
                await abort.promise;
              }
            },
          } : {}),
          onAdmissionReceipt: async receipt => {
            await ctx.onAdmissionReceipt?.(receipt);
            receiptSeen.resolve();
          },
        }));
      }
      if (lateStop) {
        const adapter = adapters.requireServerAdapter("t3code_local");
        const execute = adapter.execute;
        vi.spyOn(adapter, "execute").mockImplementationOnce(ctx => {
          ctx.signal!.addEventListener("abort", () => lateAbort.resolve(), { once: true });
          return execute(ctx);
        });
        const createRecorder = usageReceipts.createRunUsageRecorder;
        vi.spyOn(usageReceipts, "createRunUsageRecorder").mockImplementationOnce(async (...args) => {
          const recorder = await createRecorder(...args);
          return { ...recorder, complete: async result => {
            accountingEntered.resolve(result.resultJson ?? null);
            await releaseAccounting.promise;
            return recorder.complete(result);
          } };
        });
      }
      if (kind === "token-refresh") {
        const adapter = adapters.requireServerAdapter("t3code_local");
        const execute = adapter.execute;
        vi.spyOn(adapter, "execute").mockImplementationOnce(async ctx => {
          expect(ctx.authTokenRefresh?.intervalMs).toBe(1_800_000);
          const renewal = await ctx.authTokenRefresh!.refresh();
          expect(verifyLocalAgentJwt(renewal!)).toMatchObject({
            run_id: ctx.runId, sub: agentId, company_id: companyId, responsible_user_id: responsibleUserId,
          });
          const where = eq(heartbeatRuns.id, ctx.runId);
          const [current] = await db.select({ result: heartbeatRuns.resultJson }).from(heartbeatRuns).where(where);
          await db.update(heartbeatRuns).set({
            resultJson: { ...current!.result, executionCancellation: { state: "requested" } },
          }).where(where);
          try {
            expect(await ctx.authTokenRefresh!.refresh()).toBeNull();
          } finally {
            await db.update(heartbeatRuns).set({ resultJson: current!.result }).where(where);
          }
          return execute(ctx);
        });
      }
      const probes = agentEnvironmentTestService(db);
      expect(await probes.testAtlasEnvironment(agent!, { lifecycleVersion: agent!.lifecycleVersion + 1 })).toBeNull();
      const probe = () => probes.testAtlasEnvironment(agent!, { lifecycleVersion: agent!.lifecycleVersion });
      expect(await probe()).toMatchObject({ status: kind === "canicode-missing-key" || foreignLauncher ? "fail" : "pass",
        ...(foreignLauncher ? { checks: [{ message: expect.stringContaining("outside agent-writable workspace roots") }] } : {}) });
      if (kind === "canicode-waiting") {
        const c2 = join(bin, "C2.cmd"), m3 = join(bin, "m3");
        await symlink(command, c2);
        await writeFile(m3, "#!/bin/sh\nif [ \"$1\" = --version ]; then echo fixture; else echo '[]'; fi\n", { mode: 0o700 });
        const c2Binding = { ...binding, agentId: randomUUID(), command: c2 };
        const { canicodeEnvironmentId: _canicodeId, ...legacyBinding } = binding;
        const m3Binding = { ...legacyBinding, agentId: randomUUID(), command: m3 };
        const { atlasExecutionPolicy: coexistence } = deployment.deploymentDescriptorSchema.parse({
          version: 1, home, instance: "atlas", executionProfile: "atlas-ssh", configFile: join(home, "config.json"),
          atlasExecutionPolicy: { admissions: [binding, c2Binding, m3Binding], m3AdmissionPrivateKeyFile, canicodeAdmissionPrivateKeyFile },
        });
        const coexistencePolicy = { ...coexistence!, home, credentialFiles: {} };
        policySpy.mockReturnValue(coexistencePolicy);
        const [aliasAgent, legacyAgent] = await db.insert(agents).values([c2Binding, m3Binding].map(b => ({
          id: b.agentId, companyId, name: b.command, status: "idle" as const, adapterType: b.adapterType,
          adapterConfig: { command: b.command, provider: b.provider, model: b.model, options: b.options },
          defaultEnvironmentId: environmentId,
        }))).returning();
        const probeAll = async (canicodeStatus: "pass" | "fail", m3Status: "pass" | "fail") => {
          expect(await probe()).toMatchObject({ status: canicodeStatus });
          expect(await probes.testAtlasEnvironment(aliasAgent!)).toMatchObject({ status: canicodeStatus });
          expect(await probes.testAtlasEnvironment(legacyAgent!)).toMatchObject({ status: m3Status });
        };
        await probeAll("pass", "pass");
        policySpy.mockReturnValue({ ...coexistencePolicy, m3AdmissionPrivateKeyFile: undefined });
        await probeAll("pass", "fail");
        policySpy.mockReturnValue({ ...coexistencePolicy, canicodeAdmissionPrivateKeyFile: undefined });
        await probeAll("fail", "pass");
        policySpy.mockReturnValue({ ...coexistencePolicy, canicodeAdmissionPrivateKeyFile: m3AdmissionPrivateKeyFile });
        expect(await probe()).toMatchObject({ status: "fail", checks: [{ message: expect.stringContaining("does not match") }] });
        policySpy.mockReturnValue(coexistencePolicy);
        admissionRequired = false;
        expect(await probe()).toMatchObject({ status: "fail", checks: [{ message: expect.stringContaining("does not enforce") }] });
        admissionRequired = true;
        await expect(readFile(invocationPath)).rejects.toMatchObject({ code: "ENOENT" });
        policySpy.mockReturnValue(policy);
      }
      const initialParent = retargetParent ? join(home, "initial-worktrees") : worktreeParentDir;
      if (retargetParent) {
        await mkdir(initialParent);
        await mkdir(join(issueWorkspace, ".paperclip"));
        await symlink(initialParent, worktreeParentDir);
      }
      const branch = "ATLM-1-work-in-the-registered-workspace";
      const configuredWorktree = join(initialParent, branch);
      const claimedPath = registeredContention ? worktreePath
        : capacityExhausted ? join(initialParent, "another-worktree") : configuredWorktree;
      const marker = join(claimedPath, "incumbent");
      const holdCheckout = async () => {
        if (registeredContention) {
          execFileSync("git", ["-C", issueWorkspace, "worktree", "add", "-qb", branch, claimedPath]);
        } else {
          await mkdir(claimedPath, { recursive: true });
        }
        await writeFile(marker, "incumbent workspace");
        return environmentsSvc.acquireLease({
          companyId, environmentId, atlasM3Workspace: await realpath(claimedPath),
          metadata: { atlasM3: true, stopVerificationRequired: false, stopVerified: false },
        });
      };
      let incumbent = singleSlot ? await holdCheckout() : null;
      if (claimContention) {
        const prepare = workspaces.prepareHeartbeatWorkspace;
        vi.spyOn(workspaces, "prepareHeartbeatWorkspace").mockImplementationOnce(async (workspaceDb, input) => {
          incumbent = await holdCheckout();
          return prepare(workspaceDb, input);
        });
      }
      if (singleSlot) {
        const { identity, issueRef } = await atlas.resolveAtlasT3Workspace(db, binding, issueId!, executionWorkspaceService(db));
        await expect(atlas.acquireAtlasExecution({
          environments: environmentsSvc, binding, runId: null, issueId: issueId!, workspace: identity,
          worktreeContext: { issue: issueRef, agent: agent! },
        })).rejects.toBeInstanceOf(capacityCollision
          ? environmentServices.AtlasM3CheckoutBusyError
          : environmentServices.EnvironmentCapacityExhaustedError);
      }
      const wake: Record<string, unknown> = issueId ? { issueId } : {};
      if (freshContinuation) {
        await mkdir(worktreeParentDir, { recursive: true });
        execFileSync("git", ["-C", issueWorkspace, "worktree", "add", "-qb", branch, configuredWorktree]);
        await writeFile(join(configuredWorktree, "unfinished"), "retain me");
        const sourceRunId = randomUUID();
        await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId, agentId, issueId, status: "failed",
          finishedAt: new Date(), errorCode: "process_lost", contextSnapshot: { issueId } });
        const [action] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId!,
          kind: "active_run_watchdog", status: "resolved", outcome: "restored", ownerType: "system",
          cause: "fresh_continuation", fingerprint: `fresh-continuation:${sourceRunId}`, nextAction: "continued",
          evidence: { runId: sourceRunId, freshContinuation: { isolation: "fresh_isolated_workspace", sourceRunId } },
        }).returning();
        Object.assign(wake, { freshContinuationIsolation: action!.id, forceFreshSession: true, previousRunId: sourceRunId });
      }
      const queued = await heartbeat.invoke(agentId, "on_demand", wake, "manual");
      expect(queued).not.toBeNull();
      if (lateStop) {
        const adapterResult = await accountingEntered.promise;
        expect(adapterResult).toMatchObject({ status: "completed", admittedRunId });
        expect(adapterResult).not.toHaveProperty("executionCancellation");
        const [held] = await db.select().from(environmentLeases).where(eq(environmentLeases.heartbeatRunId, queued!.id));
        expect(held).toMatchObject({ status: "active", metadata: { stopVerified: true } });
        const response = board().post(`/api/heartbeat-runs/${queued!.id}/cancel`).send({}).then(result => result);
        await Promise.race([lateAbort.promise, response.then(() => { throw new Error("Board Stop finished before aborting the owner"); })]);
        releaseAccounting.resolve();
        expect((await response).status).toBe(200);
        expect(mutations).toEqual([]);
        expect(await environmentsSvc.getLeaseById(held!.id)).toMatchObject({
          status: expect.not.stringMatching(/^active$/), metadata: { stopVerified: true },
        });
        return;
      }
      if (kind === "cancelled") {
        await vi.waitFor(() => readFile(invocationPath, "utf8"));
        await expect(heartbeat.cancelRun(queued!.id)).rejects.toThrow("provider termination could not be verified");
      }
      if (spawnRace) {
        await waitingToSpawn.promise;
        const getRunning = adapters.runningProcesses.get.bind(adapters.runningProcesses);
        const capture = vi.spyOn(adapters.runningProcesses, "get").mockImplementation(id => {
          const current = getRunning(id);
          if (id === queued!.id && !current) allowSpawn.resolve();
          return current;
        });
        try {
          let stopping: ReturnType<typeof heartbeat.cancelRun> | undefined;
          const closed = Promise.withResolvers<NodeJS.Signals | null>();
          await db.transaction(async tx => {
            await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.id, queued!.id)).for("update");
            stopping = heartbeat.cancelRun(queued!.id);
            void stopping.catch(error => spawned.reject(error));
            const process = await spawned.promise;
            expect(process.child.signalCode).toBeNull();
            process.child.once("close", (_code, signal) => closed.resolve(signal));
          });
          await stopping;
          expect(await closed.promise).toBe("SIGTERM");
          expect(adapters.runningProcesses.has(queued!.id)).toBe(false);
        } finally {
          capture.mockRestore();
          allowSpawn.resolve();
        }
      } else if (earlyStop) {
        await receiptSeen.promise;
        expect(await heartbeat.getRun(queued!.id)).toMatchObject({ status: "running" });
        const [held] = await db.select().from(environmentLeases).where(eq(environmentLeases.heartbeatRunId, queued!.id));
        expect(held).toMatchObject({ status: "active", metadata: { stopVerified: false, atlasM3StopReceipt: {
          product: "canicode", lookup: { action: "start", requestId: queued!.id }, threadId: "m3-thread", runId: admittedRunId,
        } } });
        await heartbeat.cancelRun(queued!.id);
      }
      const finished = await waitForRunToFinish(heartbeat, queued!.id, recoverLease ? 8_000 : 5_000);
      if (explicitStrategy) vi.unstubAllEnvs();
      if (incumbent) {
        expect(finished).toMatchObject({ status: "cancelled", errorCode: "workspace_busy",
          error: capacityExhausted ? `Environment ${environmentId} has no free run slot` : "Atlas M3 checkout is busy" });
        await heartbeat.drainActiveRunExecutions();
        const provisional = await db.select().from(environmentLeases).where(eq(environmentLeases.heartbeatRunId, queued!.id));
        if (singleSlot) {
          expect(provisional).toEqual([]);
        } else {
          expect(provisional).toEqual([expect.objectContaining({ status: expect.not.stringMatching(/^active$/), releasedAt: expect.any(Date) })]);
          if (registeredCollision) {
            // The first claim succeeded; only the second claim was contended.
            expect(provisional[0]!.metadata?.atlasM3WorkspacePath).toBe(configuredWorktree);
          } else {
            expect(provisional[0]!.metadata).not.toHaveProperty("atlasM3WorkspacePath");
          }
        }
        expect(await environmentsSvc.getLeaseById(incumbent.id)).toMatchObject({ status: "active", metadata: incumbent.metadata });
        expect(await readFile(marker, "utf8")).toBe("incumbent workspace");
        await expect(readFile(registration, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
        const [retry] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.status, "scheduled_retry"));
        expect(retry).toMatchObject({ issueId, scheduledRetryReason: "workspace_busy" });
        if (capacityExhausted) {
          expect(finished).toMatchObject({ resultJson: { workspaceBusy: { capacityEnvironmentId: environmentId } } });
          expect(retry!.contextSnapshot).not.toHaveProperty("workspaceBusyWait");
          return;
        }
        expect(retry!.contextSnapshot).toMatchObject({ workspaceBusyWait: {
          incumbentClaim: expect.stringMatching(/^[a-f0-9]{64}$/),
          workspaceBinding: expect.stringMatching(/^[a-f0-9]{64}$/),
        } });
        if (registeredContention) {
          const visibleWait = JSON.stringify(retry!.contextSnapshot?.workspaceBusyWait);
          expect(visibleWait).not.toContain(configuredWorktree);
          expect(visibleWait).not.toContain(claimedPath);
          expect(visibleWait).not.toContain(branch);
          await expect(realpath(configuredWorktree)).rejects.toMatchObject({ code: "ENOENT" });
        }
        expect((await heartbeat.promoteDueScheduledRetries(new Date(retry!.scheduledRetryAt!.getTime() + 1_000))).runIds)
          .not.toContain(retry!.id);
        const parked = await heartbeat.getRun(retry!.id);
        expect(parked?.status).toBe("scheduled_retry");
        if (kind === "fresh-worktree-capacity-collision") return;
        if (registeredContention) {
          execFileSync("git", ["-C", claimedPath, "switch", "-qc", "incumbent-other-branch"]);
        } else if (retargetParent) {
          const replacementParent = join(home, "replacement-worktrees");
          await mkdir(replacementParent);
          await rm(worktreeParentDir);
          await symlink(replacementParent, worktreeParentDir);
        } else {
          await db.update(issues).set({ title: "A new worktree name" }).where(eq(issues.id, issueId!));
        }
        expect((await heartbeat.promoteDueScheduledRetries(new Date(new Date(parked!.scheduledRetryAt!).getTime() + 1_000))).runIds)
          .toContain(retry!.id);
        expect(await environmentsSvc.getLeaseById(incumbent.id)).toMatchObject({ status: "active", metadata: incumbent.metadata });
        return;
      }
      if (refused) {
        const message = kind === "binding-change" || kind === "repo-ref-drift" ? "workspace binding changed after selection"
          : worktreeDrift || fakeBinding || primaryBranch ? "requires a real linked Git worktree"
          : destinationFilter ? "external Git filters"
          : dispatchDrift ? "workspace binding changed before dispatch"
          : kind === "operator-branch" ? 'does not support execution workspace mode "operator_branch"'
          : kind === "override" || kind === "canicode-foreign-base" ? "without execution overrides"
          : kind === "remote" ? "requires a local project workspace" : "allowed workspace root";
        expect(finished).toMatchObject({
          status: "failed", errorCode: dispatchDrift ? "adapter_failed" : "setup_failed",
          error: expect.stringContaining(message),
        });
        await expect(readFile(registration, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
        if (destinationFilter) {
          await expect(readFile(helperMarker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
          await expect(realpath(join(worktreeParentDir, "atlas-ATLM-1"))).rejects.toMatchObject({ code: "ENOENT" });
          expect(() => execFileSync("git", ["-C", issueWorkspace, "show-ref", "--verify", "--quiet", "refs/heads/atlas-ATLM-1"])).toThrow();
        }
        if (primaryBranch) {
          expect(execFileSync("git", ["-C", issueWorkspace, "rev-parse", "HEAD"])).toEqual(headBefore);
          expect(execFileSync("git", ["-C", issueWorkspace, "branch", "--show-current"], { encoding: "utf8" })).toBe("atlas-ATLM-1\n");
        }
        await heartbeat.drainActiveRunExecutions();
        const rejectedLeases = await db.select().from(environmentLeases).where(eq(environmentLeases.heartbeatRunId, queued!.id));
        expect(rejectedLeases).toEqual(kind === "binding-change" || kind === "repo-ref-drift" || destinationFilter ||
          primaryBranch || worktreeDrift || dispatchDrift ? [
          expect.objectContaining({ status: "failed", releasedAt: expect.any(Date) }),
        ] : []);
        return;
      }
      if (kind === "canicode-missing-key") {
        expect(finished).toMatchObject({ status: "failed", errorCode: "t3code_config_invalid",
          error: "Pinned Canicode requires a configured admission private key file." });
        await heartbeat.drainActiveRunExecutions();
        await expect(readFile(registration, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
        expect(await db.select().from(environmentLeases).where(eq(environmentLeases.heartbeatRunId, queued!.id)))
          .toEqual([expect.objectContaining({ status: "failed", releasedAt: expect.any(Date) })]);
        return;
      }
      if (foreignLauncher || missingLauncher) {
        expect(finished).toMatchObject({ status: "failed", errorCode: "t3code_config_invalid",
          error: expect.stringContaining(foreignLauncher ? "outside agent-writable workspace roots" : "Failed to start command") });
        await heartbeat.drainActiveRunExecutions();
        await expect(readFile(invocationPath)).rejects.toMatchObject({ code: "ENOENT" });
        if (foreignLauncher) await expect(readFile(registration)).rejects.toMatchObject({ code: "ENOENT" });
        else expect(await readFile(registration, "utf8")).toBe(await realpath(home));
        expect(receiptRequests).toEqual([]);
        expect(mutations).toEqual([]);
        expect(await db.select().from(environmentLeases).where(eq(environmentLeases.heartbeatRunId, queued!.id)))
          .toEqual([expect.objectContaining({ status: "failed", releasedAt: expect.any(Date),
            ...(missingLauncher ? { metadata: expect.objectContaining({ stopVerificationRequired: true, stopVerified: true }) } : {}),
          })]);
        return;
      }
      expect(finished).toMatchObject(
        kind === "timeout" ? { status: "timed_out", errorCode: "timeout" }
          : kind === "cancelled" || earlyStop ? { status: "cancelled", errorCode: "cancelled" }
          : recoveredStop ? { status: "failed", errorCode: "adapter_failed" }
          : unverified ? { status: "failed", errorCode: "t3code_stop_unverified" }
          : { status: "succeeded", error: null },
      );
      await heartbeat.drainActiveRunExecutions();
      if (spawnRace) {
        expect(mutations).toEqual([]);
        expect(receiptRequests).toEqual([]);
        await expect(readFile(invocationPath)).rejects.toMatchObject({ code: "ENOENT" });
        expect((await db.select().from(environmentLeases).where(eq(environmentLeases.heartbeatRunId, queued!.id)))[0])
          .toMatchObject({ status: "expired", metadata: { stopVerified: true } });
        return;
      }
      const invocation = JSON.parse(await readFile(invocationPath, "utf8"));
      if (isolated) {
        if (freshContinuation) {
          expect(invocation.cwd).toBe(join(await realpath(worktreeParentDir), `paperclip-retry-${queued!.id}`));
          expect(await readFile(join(configuredWorktree, "unfinished"), "utf8")).toBe("retain me");
          await expect(readFile(join(invocation.cwd, "unfinished"))).rejects.toMatchObject({ code: "ENOENT" });
        } else {
          expect(invocation.cwd).toMatch(`${await realpath(worktreeParentDir)}/${explicitStrategy ? "atlas-ATLM-1" : "ATLM-1-"}`);
        }
        const git = (cwd: string, args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).replace(/\r?\n$/, "");
        expect(git(invocation.cwd, ["rev-parse", "--show-toplevel"])).toBe(invocation.cwd);
        if (explicitStrategy) {
          expect(git(invocation.cwd, ["branch", "--show-current"])).toBe("atlas-ATLM-1");
          expect(git(invocation.cwd, ["rev-parse", "HEAD"])).toBe(git(issueWorkspace, ["rev-parse", "fixture-base"]));
          await expect(readFile(helperMarker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
        }
        if (repoRef) expect(git(invocation.cwd, ["rev-parse", "HEAD"])).toBe(git(issueWorkspace, ["rev-parse", "fixture-base"]));
        const [bound] = await db.select().from(issues).where(eq(issues.id, issueId!));
        const [workspace] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, bound!.executionWorkspaceId!));
        expect(workspace).toMatchObject({ cwd: invocation.cwd, projectWorkspaceId: bound!.projectWorkspaceId });
        expect((await heartbeat.getRun(queued!.id))?.contextSnapshot?.paperclipWorkspace)
          .toMatchObject({ cwd: invocation.cwd, executionWorkspaceId: workspace!.id });
        if (!heldWorktree) {
          await db.update(issues).set({ title: "Renamed after worktree realization" }).where(eq(issues.id, issueId!));
          const retry = await heartbeat.invoke(agentId, "on_demand", { issueId }, "manual");
          expect(await waitForRunToFinish(heartbeat, retry!.id)).toMatchObject({ status: "succeeded", error: null });
          await heartbeat.drainActiveRunExecutions();
          expect(JSON.parse(await readFile(invocationPath, "utf8")).cwd).toBe(invocation.cwd);
          expect(await db.select({ id: executionWorkspaces.id }).from(executionWorkspaces)
            .where(eq(executionWorkspaces.sourceIssueId, issueId!))).toEqual([{ id: workspace!.id }]);
        }
      } else {
        expect(invocation.cwd).toBe(await realpath(kind === "project" ? issueWorkspace : kind === "worktree" ? worktreePath : home));
      }
      expect(invocation.args.slice(0, canicode ? 10 : 12)).toEqual([
        "thread", "start", "verified-project", "-", "--provider", binding.provider, "--model", binding.model,
        ...(canicode ? ["--option", "thinking=medium"] : ["--option", "fast=false", "--option", "thought_level=high"]),
      ]);
      if (canicode) {
        expect(invocation.admission).toMatchObject({ environmentId: binding.canicodeEnvironmentId,
          primary: { providerInstanceId: "ohmypi", model: binding.model, options: [{ id: "thinking", value: "medium" }] } });
      }
      expect(invocation.claims).toMatchObject({ sub: agentId, company_id: companyId, run_id: queued!.id });
      expect(invocation.claims.exp - invocation.claims.iat).toBeLessThanOrEqual(3600);
      await expect(readFile(invocation.tokenPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      const leases = await db.select().from(environmentLeases).where(eq(environmentLeases.environmentId, environmentId));
      const [lease] = leases.filter(lease => lease.heartbeatRunId === queued!.id);
      expect(lease).toMatchObject({ environmentId, provider: "local", leasePolicy: "ephemeral",
        status: unverified ? "active" : earlyStop ? "expired" : recoveredStop ? "failed" : "released",
        metadata: { stopVerificationRequired: true, stopVerified: !unverified } });
      if (earlyStop || recoveredStop) {
        expect(mutations).toEqual([expect.objectContaining({ type: "thread.stop", threadId: "m3-thread", expectedRunId: admittedRunId })]);
        expect(receiptRequests).toEqual(earlyStop ? [] : [{ action: "start", requestId: queued!.id }]);
        expect(lease!.metadata?.atlasM3StopReceipt).toMatchObject({ threadId: "m3-thread", runId: admittedRunId });
      }
      if (recoverLease || undrained) {
        expect(mutations).toEqual([]);
        const lookup = { action: "start", requestId: queued!.id };
        if (recoverLease) {
          expect(receiptRequests.length).toBeGreaterThan(1);
          expect(receiptRequests).toEqual(Array(receiptRequests.length).fill(lookup));
        } else {
          expect(receiptRequests).toEqual([]);
        }
        expect(lease!.metadata?.atlasM3StopReceipt).toMatchObject({ lookup });
        let held = lease!;
        if (recoverLease) {
          expect(held.metadata?.atlasM3StopReceipt).not.toHaveProperty("runId");
          if (refusedStart) {
            const where = eq(heartbeatRuns.id, queued!.id);
            const rejection = { threadId: null, runId: null, status: null, timeoutFired: false,
              stderr: 'Provider instance "old-provider" is disabled for project verified-project.\n' };
            await db.update(heartbeatRuns).set({ exitCode: 1, signal: null,
              finishedAt: new Date(Date.now() - 600_000), resultJson: rejection }).where(where);
            expect(await recheckHeldAtlasM3Lease(db, held)).toBe(false);
            expect(await recheckHeldAtlasM3Lease(db, held, undefined, { stop: true })).toBe(true);
            expect(await environmentsSvc.getLeaseById(held.id)).toMatchObject({
              status: "released", metadata: { stopVerified: true, atlasM3StopReceipt: { refusedBeforeLaunch: true } },
            });
            expect(mutations).toEqual([]);
            return;
          }
          receiptAvailable = true;
          const removedCheckout = join(home, "retired-checkout");
          await mkdir(removedCheckout);
          await rm(removedCheckout, { recursive: true });
          [held] = await db.update(environmentLeases).set({ metadata: { ...held.metadata, atlasM3WorkspacePath: removedCheckout } })
            .where(eq(environmentLeases.id, held.id)).returning();
          const dangling = join(launcherRoot, "dangling", "canicode");
          await mkdir(join(launcherRoot, "dangling"));
          await symlink(join(removedCheckout, "canicode"), dangling);
          const hopInsideCheckout = join(home, "hop-canicode");
          const throughCheckout = join(launcherRoot, "dangling", "hop-through-checkout");
          await symlink(command, hopInsideCheckout);
          await symlink(hopInsideCheckout, throughCheckout);
          for (const badCommand of [dangling, throughCheckout]) {
            policySpy.mockReturnValue({ ...policy, admissions: [{ ...binding, command: badCommand }] });
            const rejectedLauncher = vi.fn(async () => null);
            expect(await recheckHeldAtlasM3Lease(db, held!, rejectedLauncher, { stop: true })).toBe(false);
            expect(rejectedLauncher).not.toHaveBeenCalled();
          }
          policySpy.mockReturnValue(policy);
          let metadataAtRpc: unknown;
          const unavailable = vi.fn(async () => {
            metadataAtRpc = (await environmentsSvc.getLeaseById(held!.id))?.metadata;
            throw new Error("drain RPC unavailable");
          });
          expect(await recheckHeldAtlasM3Lease(db, held!, unavailable, { stop: true })).toBe(false);
          expect(unavailable).toHaveBeenCalledWith(expect.objectContaining({ executable: command }), "m3-thread", admittedRunId);
          expect(metadataAtRpc).toMatchObject({ stopVerified: false,
            atlasM3StopReceipt: { threadId: "m3-thread", runId: admittedRunId } });
          expect(mutations).toEqual([]);
          [held] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, held!.id));
          expect(held).toMatchObject({ status: "active", metadata: { stopVerified: false,
            atlasM3StopReceipt: { threadId: "m3-thread", runId: admittedRunId, executable: command },
          } });
          receiptPruned = true;
        }
        expect(await recheckHeldAtlasM3Lease(db, held!)).toBe(false);
        expect(drainRequests.at(-1)).toEqual({ threadId: "m3-thread", admittedRunId });
        expect(await environmentsSvc.getLeaseById(lease!.id)).toMatchObject({ status: "active", metadata: { stopVerified: false } });
        if (undrained) {
          const [identity] = await db.select().from(heartbeatRunEvents).where(and(eq(heartbeatRunEvents.runId, queued!.id),
            eq(heartbeatRunEvents.eventType, PROCESS_IDENTITY_RECORDED)));
          expect(await recordedLocalExecutionStopped(db, {
            id: queued!.id, companyId, processPid: Number(identity!.payload?.processPid),
            processGroupId: Number(identity!.payload?.processGroupId), processStartedAt: new Date(String(identity!.payload?.processStartedAt)),
          })).toBe(true);
          const scope = { companyId, scopeType: "agent" as const, scopeId: agentId };
          expect(finished!.resultJson).not.toHaveProperty("startupCancellation.budgetEnforcement");
          await expect(heartbeat.cancelBudgetScopeWork(scope)).rejects.toThrow("Budget cancellation delivery remains pending");
          expect(mutations).toEqual([
            expect.objectContaining({ type: "thread.stop", threadId: "m3-thread", expectedRunId: admittedRunId }),
          ]);
          expect(postStopPolls).toBeGreaterThan(1);
          expect((await heartbeat.getRun(queued!.id))?.resultJson).toHaveProperty("startupCancellation.budgetEnforcement",
            expect.objectContaining({ scopeType: scope.scopeType, scopeId: scope.scopeId }));
          expect((await heartbeat.getRun(queued!.id))?.resultJson).not.toHaveProperty("startupCancellation.budgetEnforcement.deliveredAt");
          expect(await environmentsSvc.getLeaseById(lease!.id)).toMatchObject({ status: "active", metadata: { stopVerified: false } });
        }
      }
      if (unverified) {
        await environmentsSvc.updateLeaseMetadata(lease!.id, { stopVerified: true });
        expect(await environmentsSvc.releaseLeasesForRun(queued!.id)).toEqual([]);
        expect(await environmentsSvc.releaseLease(lease!.id)).toBeNull();
        const [record] = await OWNABLE_KINDS.find(kind => kind.id === "environment_run_lease_active")!.listForRuns!(db, [queued!.id]);
        expect(await settleEnvironmentRunLease(db, record!, { now: new Date(), proof: { verdict: "gone", reason: "pid_dead" } }))
          .toEqual({ settled: false, reason: "t3code_stop_unverified" });
        if (heldWorktree) {
          expect(lease!.metadata).toMatchObject({ atlasM3WorkspacePath: invocation.cwd });
          // Spare capacity in the same environment does not grant another
          // run access to the first run's bound checkout.
          const probe = await atlas.acquireAtlasExecution({ binding, environments: environmentsSvc, runId: null, issueId: null });
          await environmentsSvc.releaseLease(probe.lease.id);
          const { identity } = await atlas.resolveAtlasT3Workspace(db, binding, issueId!, executionWorkspaceService(db));
          const acquireRetry = () => atlas.acquireAtlasExecution({
            binding, environments: environmentsSvc, runId: null, issueId: issueId!, workspace: identity,
          });
          await expect(acquireRetry()).rejects.toBeInstanceOf(environmentServices.AtlasM3CheckoutBusyError);
          daemonIdle = true;
          expect(await heartbeat.sweepOrphanedActiveLeases({ leaseId: lease!.id, backoffMs: 0 })).toEqual({ recovered: 1 });
          await expect(acquireRetry()).resolves.toMatchObject({
            lease: { metadata: { atlasM3WorkspacePath: invocation.cwd } },
          });
        } else {
          await expect(atlas.acquireAtlasExecution({
            binding, environments: environmentsSvc, runId: null, issueId: null,
          })).rejects.toThrow(environmentServices.EnvironmentCapacityExhaustedError);
        }
        if (recoverLease || undrained) {
          const replacement = join(launcherRoot, "new", "canicode");
          await mkdir(join(launcherRoot, "new"));
          await rename(command, replacement);
          await expect(realpath(command)).rejects.toMatchObject({ code: "ENOENT" });
          policySpy.mockReturnValue({ ...policy, admissions: [{ ...binding, command: replacement }] });
          if (recoverLease) {
            const recoveredRequestCount = receiptRequests.length;
            const stopRun = () => board().post(`/api/heartbeat-runs/${queued!.id}/cancel`);
            const where = eq(heartbeatRuns.id, queued!.id);
            const [task] = await db.insert(issues).values({ companyId, title: "Task completing during Stop" }).returning();
            await db.update(heartbeatRuns).set({ status: "running", issueId: task!.id }).where(where);
            const transact = db.transaction.bind(db);
            const taskLock = vi.spyOn(db, "transaction").mockImplementationOnce((operation, config) => transact(async tx => {
              await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, task!.id)).for("update");
              await tx.update(heartbeatRuns).set({ status: "failed" }).where(where);
              return operation(tx);
            }, config));
            daemonRunId = "unrelated-run";
            const drainCountBeforeLockRace = drainRequests.length;
            try {
              expect((await stopRun().send({})).status).toBe(409);
              expect(taskLock).toHaveBeenCalledOnce();
              expect(drainRequests.slice(drainCountBeforeLockRace)).toEqual([{ threadId: "m3-thread", admittedRunId }]);
            } finally {
              taskLock.mockRestore();
            }
            const before = await heartbeat.getRun(queued!.id);
            expect(mutations).toEqual([]);
            expect(await environmentsSvc.getLeaseById(lease!.id)).toMatchObject({ status: "active", metadata: { stopVerified: false } });
            daemonRunId = admittedRunId;
            const correlatedRequest = { cancellationRequestId: randomUUID() };
            const beforeCorrelatedStop = await environmentsSvc.getLeaseById(lease!.id);
            const drainCount = drainRequests.length;
            const correlatedStop = await stopRun().send(correlatedRequest);
            expect(correlatedStop.status).toBe(409);
            expect(correlatedStop.body.error).toBe("Correlated Stop requires a native run");
            expect(drainRequests).toHaveLength(drainCount);
            expect(receiptRequests).toHaveLength(recoveredRequestCount);
            expect(mutations).toEqual([]);
            expect(await environmentsSvc.getLeaseById(lease!.id)).toEqual(beforeCorrelatedStop);
            const stop = await stopRun().send({});
            expect(stop.status).toBe(200);
            expect(stop.body.status).toBe("failed");
            const replay = await stopRun().send(correlatedRequest);
            expect(replay.status).toBe(correlatedStop.status);
            expect(replay.body.error).toBe(correlatedStop.body.error);
            expect(await heartbeat.getRun(queued!.id)).toEqual(before);
            expect(receiptRequests).toHaveLength(recoveredRequestCount);
            expect(mutations).toEqual([
              expect.objectContaining({ type: "queued-run.cancel", threadId: "m3-thread", runId: admittedRunId }),
              ...(recoveryViaPromotion ? [expect.objectContaining({ type: "thread.stop", threadId: "m3-thread", expectedRunId: admittedRunId })] : []),
            ]);
          } else {
            await db.update(heartbeatRuns).set({ resultJson: sql`${heartbeatRuns.resultJson} || jsonb_build_object('providerOutput',
              (select string_agg(md5(i::text), '') from generate_series(1, 6000) as i))` })
              .where(eq(heartbeatRuns.id, queued!.id));
            expect((await heartbeat.getRun(queued!.id))?.resultJson).toMatchObject({ truncated: true });
            const firstUndrainedPoll = Promise.withResolvers<void>();
            const stopsBeforeRetry = mutations.length;
            onUndrainedStopPoll = () => {
              if (mutations.length > stopsBeforeRetry) firstUndrainedPoll.resolve();
            };
            const delivery = heartbeat.cancelBudgetScopeWork({ companyId, scopeType: "agent", scopeId: agentId });
            try {
              await Promise.race([firstUndrainedPoll.promise, delivery]);
              expect(mutations).toEqual(Array(2).fill(expect.objectContaining({
                type: "thread.stop", threadId: "m3-thread", expectedRunId: admittedRunId,
              })));
              expect(await environmentsSvc.getLeaseById(lease!.id)).toMatchObject({ status: "active", metadata: { stopVerified: false } });
              expect((await heartbeat.getRun(queued!.id, { includeExecutionEvidence: true }))?.resultJson)
                .not.toHaveProperty("startupCancellation.budgetEnforcement.deliveredAt");
            } finally {
              pendingBackgroundTasks = 0;
              await delivery;
            }
            const evidence = await heartbeat.getRun(queued!.id, { includeExecutionEvidence: true });
            expect(evidence?.resultJson).toHaveProperty("startupCancellation.budgetEnforcement",
              expect.objectContaining({ deliveredAt: expect.any(String), terminationProof: "atlas_daemon_drain" }));
            expect(Object.hasOwn(evidence?.resultJson ?? {}, "nativeCancellation")).toBe(false);
          }
          expect(await environmentsSvc.getLeaseById(lease!.id)).toMatchObject({ status: "released", metadata: {
            stopVerified: true, atlasM3StopReceipt: { threadId: "m3-thread", runId: admittedRunId, executable: replacement },
          } });
        }
        if (missingDaemonRunId) {
          const warnings = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
          expect(await heartbeat.sweepOrphanedActiveLeases({ leaseId: lease!.id, backoffMs: 0 })).toEqual({ recovered: 0 });
          expect(await environmentsSvc.getLeaseById(lease!.id)).toMatchObject({ status: "active", metadata: { stopVerified: false } });
          expect(warnings).toHaveBeenCalledWith({ leaseId: lease!.id, reason: "missing_receipt" }, "Atlas M3 checkout lease retained");
        }
        if (kind === "waiting" || kind === "canicode-waiting") {
          const warnings = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
          const reasons = () => warnings.mock.calls.filter(call => call[1] === "Atlas M3 checkout lease retained");
          expect(lease!.metadata?.atlasM3StopReceipt).toMatchObject({ command, baseDir, threadId: "m3-thread", runId: admittedRunId });
          const [held] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, lease!.id));
          const unreachable = vi.fn(async () => { throw new Error("authorization: Bearer fixture-native-token"); });
          expect(await recheckHeldAtlasM3Lease(db, held!, unreachable)).toBe(false);
          expect(unreachable).toHaveBeenCalledWith(
            expect.objectContaining({ command, cwd: baseDir, env: expect.objectContaining(canicode ? { CANICODE_HOME: baseDir } : { M3CODE_BASE_DIR: baseDir }) }),
            "m3-thread", admittedRunId);
          const receipt = held!.metadata!.atlasM3StopReceipt as Record<string, unknown>;
          const { lookup: _lookup, ...receiptWithoutLookup } = receipt;
          const setReceipt = (value: Record<string, unknown>) => db.update(environmentLeases)
            .set({ metadata: { ...held!.metadata, atlasM3StopReceipt: value } }).where(eq(environmentLeases.id, lease!.id));
          await setReceipt({ ...receiptWithoutLookup, threadId: null });
          expect(await heartbeat.sweepOrphanedActiveLeases({ leaseId: lease!.id, backoffMs: 0 })).toEqual({ recovered: 0 });
          await setReceipt(receipt);
          daemonRunId = canicode ? "canicode-later-run" : "foreign-projection-run";
          expect(await heartbeat.sweepOrphanedActiveLeases({ leaseId: lease!.id, backoffMs: 0 })).toEqual({ recovered: 0 });
          daemonRunId = admittedRunId;
          expect(await heartbeat.sweepOrphanedActiveLeases({ leaseId: lease!.id, backoffMs: 0 })).toEqual({ recovered: 0 });
          expect(await environmentsSvc.getLeaseById(lease!.id)).toMatchObject({ status: "active", metadata: { stopVerified: false } });
          await db.update(environmentLeases).set({
            metadata: sql`${environmentLeases.metadata} || '{"leaseController":{"bootId":"old-controller","hostHash":"old-kernel-pid-space","pid":123},"atlasM3Host":"different-host"}'::jsonb`,
          }).where(eq(environmentLeases.id, lease!.id));
          const [foreignHold] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, lease!.id));
          const wrongHostProof = vi.fn(async () => null);
          expect(await recheckHeldAtlasM3Lease(db, foreignHold!, wrongHostProof)).toBe(false);
          expect(wrongHostProof).not.toHaveBeenCalled();
          expect(reasons()).toEqual(["rpc_failure", "missing_receipt", "projection_mismatch", "active_work", "wrong_host"].map(
            reason => [{ leaseId: lease!.id, reason }, "Atlas M3 checkout lease retained"],
          ));
          expect(JSON.stringify(warnings.mock.calls)).not.toMatch(/fixture-native-token|foreign-projection-run|authorization/i);
          await db.update(environmentLeases).set({
            metadata: sql`${environmentLeases.metadata} || ${JSON.stringify({ atlasM3Host: lease!.metadata?.atlasM3Host })}::jsonb`,
          }).where(eq(environmentLeases.id, lease!.id));
          if (!canicode) {
            await expect(heartbeat.cancelRun(queued!.id, "Retry Stop", { retryHeldAtlasStop: true }))
              .rejects.toMatchObject({ status: 409 });
            expect(mutations).toEqual([]);
            expect(await environmentsSvc.getLeaseById(lease!.id)).toMatchObject({ status: "active", metadata: { stopVerified: false } });
          }
          daemonIdle = true;
          expect(await heartbeat.sweepOrphanedActiveLeases({ leaseId: lease!.id, backoffMs: 0 })).toEqual({ recovered: 1 });
          expect(await environmentsSvc.getLeaseById(lease!.id)).toMatchObject({ status: "released", metadata: { stopVerified: true } });
        }
      }
    } finally {
      releaseAccounting.resolve();
      await heartbeat.drainActiveRunExecutions();
      vi.restoreAllMocks();
      if (explicitStrategy) vi.unstubAllEnvs();
      if (isolated || kind === "operator-branch" || kind === "dispatch-policy-change") {
        await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false, enableIsolatedWorkspacesByDefault: false });
      }
      for (const socket of ws.clients) socket.terminate();
      ws.close();
      http.close();
      await rm(home, { recursive: true, force: true });
      await rm(bin, { recursive: true, force: true });
    }
  }, 25_000);

  it("runs work through the default Local environment lease", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "ProcessAgent",
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: {
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
      },
      runtimeConfig: {},
      permissions: {},
    });

    const queued = await heartbeat.invoke(agentId, "on_demand", {}, "manual");
    expect(queued).not.toBeNull();

    const finished = await waitForRunToFinish(heartbeat, queued!.id);
    expect(finished?.status).toBe("succeeded");

    const localRows = await db
      .select()
      .from(environments)
      .where(eq(environments.driver, "local"));
    expect(localRows).toHaveLength(1);
    expect(localRows[0]?.name).toBe("Local");

    const leases = await waitForRunLeasesToRelease(db, queued!.id);
    expect(leases).toHaveLength(1);
    expect(leases[0]?.environmentId).toBe(localRows[0]?.id);
    expect(leases[0]?.status).toBe("released");
    expect(leases[0]?.provider).toBe("local");
    expect(leases[0]?.releasedAt).not.toBeNull();

    const context = finished?.contextSnapshot as Record<string, unknown>;
    expect(context.paperclipEnvironment).toMatchObject({
      id: localRows[0]?.id,
      name: "Local",
      driver: "local",
      leaseId: leases[0]?.id,
    });
  });

  it("injects run-scoped Paperclip env into process agents", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const tempDir = await mkdtemp(join(tmpdir(), "paperclip-process-env-"));
    const envPath = join(tempDir, "env.json");

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "ProcessAgent",
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: {
        command: process.execPath,
        args: [
          "-e",
          [
            "const fs = require('node:fs');",
            `fs.writeFileSync(${JSON.stringify(envPath)}, JSON.stringify({`,
            "agentId: process.env.PAPERCLIP_AGENT_ID ?? null,",
            "companyId: process.env.PAPERCLIP_COMPANY_ID ?? null,",
            "apiUrl: process.env.PAPERCLIP_API_URL ?? null,",
            "runId: process.env.PAPERCLIP_RUN_ID ?? null,",
            "apiKeyPresent: Boolean(process.env.PAPERCLIP_API_KEY),",
            "}));",
          ].join(" "),
        ],
      },
      runtimeConfig: {},
      permissions: {},
    });

    const queued = await heartbeat.invoke(agentId, "on_demand", {}, "manual");
    expect(queued).not.toBeNull();

    const finished = await waitForRunToFinish(heartbeat, queued!.id);
    expect(finished?.status).toBe("succeeded");

    const captured = JSON.parse(await readFile(envPath, "utf8")) as Record<string, unknown>;
    expect(captured).toMatchObject({
      agentId,
      companyId,
      runId: queued!.id,
      apiKeyPresent: true,
    });
    expect(captured.apiUrl).toEqual(expect.stringMatching(/^https?:\/\//));
  });
});
