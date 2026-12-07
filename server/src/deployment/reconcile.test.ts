import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { createDb, startEmbeddedPostgresTestDatabase, deploymentResources, agents, companies, projects, companyMemberships, companySecrets, companySecretVersions, budgetPolicies, authAccounts, routines, routineTriggers, agentApiKeys, boardApiKeys, authUsers, acquireDeploymentLease, assertDeploymentSchemaCompatible, activityLog } from "@paperclipai/db";
import { companySkills, companySkillSourceEntries, companySkillSources, companySkillVersions, pluginConfig, plugins } from "@paperclipai/db";
import { readPaperclipSkillSyncPreference, writePaperclipSkillSyncPreference } from "@paperclipai/adapter-utils/server-utils";
import { reconcileDeployment } from "./reconcile.js";
import { loadConfig } from "../config.js";
import { secretService } from "../services/secrets.js";
import type { DeploymentDescriptor } from "./runtime.js";
import { ensurePostgresDatabase, runDatabaseBackup, runDatabaseRestore } from "@paperclipai/db";
import { findServerAdapter } from "../adapters/registry.js";
import { projectWorkspaces, environments } from "@paperclipai/db";
import { resolveEnvironmentDriverConfigForRuntime } from "../services/environment-config.js";
import { environmentService } from "../services/environments.js";
import { assertAtlasEnvironment } from "../services/heartbeat/atlas-execution.js";
import { projectService } from "../services/projects.js";
import { resourceLifecycleEvents } from "@paperclipai/db";
import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { budgetService } from "../services/budgets.js";
import * as liveEvents from "../services/live-events.js";
import { companySkillService } from "../services/company-skills.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { managedSkillContent, prepareInlineSkillContent } from "../services/managed-skill-content.js";
import { MAX_SKILL_SNAPSHOT_BYTES } from "../services/skill-snapshot.js";

let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
const requests: { authorization?: string; session?: string; body: string }[] = [];
const gateway = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  if (request.method === "POST" && request.url === "/v1/runs") {
    requests.push({ authorization: request.headers.authorization, session: request.headers["x-hermes-session-key"] as string, body });
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ run_id: `fake-${requests.length}`, status: "started" }));
  } else if (request.url?.endsWith("/events")) {
    response.setHeader("content-type", "text/event-stream");
    response.end('event: run.completed\ndata: {"status":"completed","output":"fixture complete"}\n\n');
  } else {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ status: "completed", output: "fixture complete" }));
  }
});
const root = mkdtempSync(join(tmpdir(), "paperclip-deployment-"));
const config = { ...loadConfig(), deploymentMode: "authenticated" as const, authBaseUrlMode: "explicit" as const, authPublicBaseUrl: "http://localhost:3100" };
const descriptor: DeploymentDescriptor = {
  version: 1, home: root, instance: "test", configFile: "/unused",
  credentialFiles: { gateway: join(root, "gateway"), bridge: join(root, "bridge"), operator: join(root, "operator"), operator2: join(root, "operator2") }, serverCredentials: { encryption: join(root, "master.key") },
  bootstrap: { name: "Test operator", email: "operator@example.test", passwordFile: join(root, "password") },
};
const manifest = {
  version: 1, owner: "test",
  companies: { example: { fields: { name: "Example", budgetMonthlyCents: 10000 } } },
  projects: { main: { company: "example", fields: { name: "Main" } } },
  agents: { worker: { company: "example", fields: { name: "Worker", adapterType: "hermes_gateway", adapterConfig: { apiBaseUrl: "http://127.0.0.1:8642" }, budgetMonthlyCents: 2000 }, credentials: { apiKey: "gateway" } } },
  routines: { daily: { company: "example", project: "main", agent: "worker", fields: { title: "Daily work" }, schedule: { kind: "schedule", cronExpression: "0 12 * * *", timezone: "UTC" } } },
  taskBridges: { tasks: { agent: "worker", project: "main", credential: "bridge", allowedAssignees: ["worker"] } },
};
beforeAll(async () => {
  gateway.listen(0, "127.0.0.1"); await once(gateway, "listening");
  const address = gateway.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  manifest.agents.worker.fields.adapterConfig.apiBaseUrl = `http://127.0.0.1:${address.port}`;
  process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = join(root, "master.key");
  writeFileSync(descriptor.serverCredentials.encryption!, "11".repeat(32), { mode: 0o600 });
  process.env.BETTER_AUTH_SECRET = "fixture-auth-secret-not-for-real-deployments";
  writeFileSync(descriptor.bootstrap!.passwordFile, "fixture-only-password", { mode: 0o600 });
  writeFileSync(descriptor.credentialFiles.gateway, "fixture-only-gateway-key", { mode: 0o600 });
  writeFileSync(descriptor.credentialFiles.bridge, "fixture-only-task-bridge-key-at-least-32-characters", { mode: 0o600 });
  writeFileSync(descriptor.credentialFiles.operator, "fixture-only-operator-key-at-least-32-characters", { mode: 0o600 });
  writeFileSync(descriptor.credentialFiles.operator2, "fixture-only-rotated-operator-key-at-least-32", { mode: 0o600 });
  database = await startEmbeddedPostgresTestDatabase("paperclip-declarative-db-");
  db = createDb(database.connectionString);
}, 90000);
afterAll(async () => { gateway.closeAllConnections(); gateway.close(); await database?.cleanup(); rmSync(root, { recursive: true, force: true }); });
const reconcile = (raw: unknown, apply = true) => reconcileDeployment(db, raw, { descriptor, config, apply, singleOwner: false });

it("plans without writes, bootstraps once and preserves identities, pauses and spending", async () => {
  const plan = await reconcile(manifest, false);
  expect(plan.differences.length).toBeGreaterThan(0);
  expect(await db.select().from(companies)).toHaveLength(0);
  expect(await db.select().from(authAccounts)).toHaveLength(0);
  const first = await reconcile(manifest);
  expect(await db.select().from(authAccounts)).toHaveLength(1);
  const agentId = first.bindings["agent/worker"];
  expect((await db.select().from(agents).where(eq(agents.id, agentId)))[0]).toMatchObject({
    status: "paused", lifecycleState: "preparing", lifecycleHolds: [],
    lifecycleOperation: { hostComplete: false, completedPluginIds: [] },
  });
  const routineId = first.bindings["routine/daily"];
  await db.update(routines).set({ status: "paused" }).where(eq(routines.id, routineId));
  await db.update(agents).set({ status: "paused", pauseReason: "manual", lifecycleState: "paused", lifecycleHolds: ["manual"], spentMonthlyCents: 123 }).where(eq(agents.id, agentId));
  const second = await reconcile(manifest);
  expect(second.differences).toEqual([]);
  expect(second.bindings).toEqual(first.bindings);
  expect(await db.select().from(companySecretVersions)).toHaveLength(1);
  expect(await db.select().from(authAccounts)).toHaveLength(1);
  const changed = structuredClone(manifest); changed.agents.worker.fields.name = "Renamed worker";
  const third = await reconcile(changed);
  expect(third.bindings["agent/worker"]).toBe(agentId);
  const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
  expect(agent).toMatchObject({ name: "Renamed worker", status: "paused", pauseReason: "manual", spentMonthlyCents: 123 });
  expect((await db.select().from(routines).where(eq(routines.id, routineId)))[0].status).toBe("paused");
  await expect(db.update(routineTriggers).set({ cronExpression: "* * * * *" }).where(eq(routineTriggers.id, first.bindings["schedule/daily"]))).rejects.toThrow();
  await expect(db.update(agentApiKeys).set({ scopeConfig: null }).where(eq(agentApiKeys.id, first.bindings["taskBridge/tasks"]))).rejects.toThrow();
  const resolved = await secretService(db).resolveAdapterConfigForRuntime(agent.companyId, agent.adapterConfig, { consumerType: "agent", consumerId: agent.id }, { adapterType: "hermes_gateway" });
  expect(resolved.config.apiKey).toBe("fixture-only-gateway-key");
  const logs: string[] = [];
  for (const issueId of ["issue-one", "issue-two"]) {
    const result = await findServerAdapter("hermes_gateway")!.execute({
      runId: `run-${issueId}`, agent, config: resolved.config,
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      context: { issueId, wakeReason: "manual" },
      onLog: async (_stream, chunk) => { logs.push(chunk); }, onMeta: async () => {},
    });
    expect(result.exitCode).toBe(0);
  }
  expect(requests).toHaveLength(2);
  expect(requests.every((r) => r.authorization === "Bearer fixture-only-gateway-key")).toBe(true);
  expect(requests[0].session).not.toBe(requests[1].session);
  expect(logs.join("")).not.toContain("fixture-only-gateway-key");
  await expect(db.update(agents).set({ name: "UI drift" }).where(eq(agents.id, agentId))).rejects.toThrow();
  await expect(secretService(db).rotate(first.bindings["secret/worker.apiKey"], { value: "UI rotation" })).rejects.toThrow();
  const removed = { ...changed, agents: {}, routines: {}, taskBridges: {} };
  await reconcile(removed);
  expect(await db.select().from(agents).where(eq(agents.id, agentId))).toHaveLength(1);
  await expect(db.update(agents).set({ status: "idle" }).where(eq(agents.id, agentId))).rejects.toThrow();
  expect((await db.select().from(agentApiKeys).where(eq(agentApiKeys.id, first.bindings["taskBridge/tasks"])))[0].revokedAt).not.toBeNull();
  expect(JSON.stringify(plan)).not.toContain("fixture-only");
}, 90000);

it("rejects task bridges that share one token before writing any key", async () => {
  const base = structuredClone(manifest);
  base.companies.example.fields.name = "Duplicate bridges";
  const declaration = { ...base, owner: "duplicate-bridges", taskBridges: { ...base.taskBridges, other: { ...base.taskBridges.tasks } } };
  await expect(reconcile(declaration)).rejects.toThrow("Task bridge tokens must be unique");
  expect(await db.select().from(companies).where(eq(companies.name, "Duplicate bridges"))).toHaveLength(0);
}, 90000);

it("provisions declared operator keys as board keys, refuses reuse and rotation, and revokes on removal", async () => {
  const declaration = { ...structuredClone(manifest), owner: "operator-keys", companies: { example: { fields: { name: "Operator keys" } } }, projects: {}, agents: {}, routines: {}, taskBridges: {}, operatorKeys: { ops: { credential: "operator" } } };
  const first = await reconcile(declaration);
  const [key] = await db.select().from(boardApiKeys).where(eq(boardApiKeys.id, first.bindings["operatorKey/ops"]));
  const [operator] = await db.select().from(authUsers).where(eq(authUsers.email, "operator@example.test"));
  expect(key).toMatchObject({ name: "deployment.operator-keys.ops", userId: operator.id, expiresAt: null, revokedAt: null,
    keyHash: createHash("sha256").update("fixture-only-operator-key-at-least-32-characters").digest("hex") });
  expect((await reconcile(declaration)).differences).toEqual([]);
  const reused = { ...declaration, owner: "operator-keys-reuse", companies: { example: { fields: { name: "Operator key reuse" } } }, operatorKeys: { other: { credential: "operator" } } };
  await expect(reconcile(reused)).rejects.toThrow("Operator key tokens must be unique");
  const duplicated = { ...declaration, owner: "operator-keys-twice", operatorKeys: { a: { credential: "operator2" }, b: { credential: "operator2" } } };
  await expect(reconcile(duplicated)).rejects.toThrow("Operator key tokens must be unique");
  await expect(reconcile({ ...declaration, operatorKeys: { ops: { credential: "operator2" } } })).rejects.toThrow("requires a new declaration key");
  await expect(reconcileDeployment(db, declaration, { descriptor: { ...descriptor, bootstrap: undefined }, config, apply: false, singleOwner: false }))
    .rejects.toThrow("require an operator bootstrap identity");
  const shared = { ...structuredClone(manifest), owner: "operator-keys-shared", routines: {}, operatorKeys: { ops: { credential: "bridge" } } };
  await expect(reconcile(shared)).rejects.toThrow("cannot be shared");
  await expect(reconcile({ ...declaration, owner: "operator-keys-orphan", companies: {} })).rejects.toThrow("declared company");
  await reconcile({ ...declaration, operatorKeys: {} });
  expect((await db.select().from(boardApiKeys).where(eq(boardApiKeys.id, key.id)))[0].revokedAt).not.toBeNull();
  const audit = await db.select().from(activityLog).where(eq(activityLog.entityId, key.id));
  expect(audit.map((entry) => entry.action).sort()).toEqual(["deployment.disabled", "deployment.reconciled"]);
  expect(JSON.stringify(audit)).not.toContain("fixture-only");
}, 90000);

it.each(["manual", "budget"])("resumes declared routines without resuming %s agent pauses", async (pauseReason) => {
  const declaration = { ...structuredClone(manifest), owner: `enablement-${pauseReason}`, taskBridges: {} };
  declaration.companies.example.fields.name = `Enablement ${pauseReason}`;
  const first = await reconcile(declaration);
  const agentId = first.bindings["agent/worker"];
  const routineId = first.bindings["routine/daily"];
  await db.update(agents).set({ status: "paused", pauseReason, lifecycleState: "paused", lifecycleHolds: [pauseReason], spentMonthlyCents: 123 }).where(eq(agents.id, agentId));
  await db.update(routines).set({ status: "paused" }).where(eq(routines.id, routineId));
  const disabled = { ...declaration,
    agents: { worker: { ...declaration.agents.worker, enabled: false } },
    routines: { daily: { ...declaration.routines.daily, enabled: false } },
  };
  expect((await reconcile(disabled)).bindings).toEqual(first.bindings);
  await expect(db.update(agents).set({ status: "idle" }).where(eq(agents.id, agentId))).rejects.toThrow();
  await expect(db.update(routines).set({ status: "active" }).where(eq(routines.id, routineId))).rejects.toThrow();
  const enabled = { ...disabled,
    agents: { worker: { ...disabled.agents.worker, enabled: true } },
    routines: { daily: { ...disabled.routines.daily, enabled: true } },
  };
  expect((await reconcile(enabled)).bindings).toEqual(first.bindings);
  expect((await db.select().from(routineTriggers).where(eq(routineTriggers.id, first.bindings["schedule/daily"])))[0].enabled).toBe(true);
  expect((await db.select().from(agents).where(eq(agents.id, agentId)))[0])
    .toMatchObject({ status: "paused", pauseReason, spentMonthlyCents: 123 });
  expect((await db.select().from(routines).where(eq(routines.id, routineId)))[0].status).toBe("active");
  await db.update(agents).set({ status: "idle", pauseReason: null }).where(eq(agents.id, agentId));
  expect((await reconcile(enabled)).differences).toEqual([]);
  const scheduleId = first.bindings["schedule/daily"];
  await db.update(routineTriggers).set({ enabled: false }).where(eq(routineTriggers.id, scheduleId));
  const retimed = structuredClone(enabled);
  retimed.routines.daily.schedule.cronExpression = "0 13 * * *";
  await reconcile(retimed);
  expect((await db.select().from(routineTriggers).where(eq(routineTriggers.id, scheduleId)))[0])
    .toMatchObject({ enabled: false, cronExpression: "0 13 * * *" });
  expect((await db.select().from(agents).where(eq(agents.id, agentId)))[0].status).toBe("idle");
  expect((await db.select().from(routines).where(eq(routines.id, routineId)))[0].status).toBe("active");
});

it("rolls back lifecycle creation and its durable events with the outer deployment", async () => {
  const declaration = { ...structuredClone(manifest), owner: "lifecycle-rollback", routines: {}, taskBridges: {} };
  declaration.companies.example.fields.name = "Lifecycle rollback";
  const beforeAgents = await db.select({ id: agents.id }).from(agents).orderBy(agents.id);
  const beforeEvents = await db.select().from(resourceLifecycleEvents).orderBy(resourceLifecycleEvents.id);
  await db.execute(sql`ALTER TABLE deployment_resources ADD CONSTRAINT deployment_lifecycle_fixture
    CHECK (owner <> 'lifecycle-rollback' OR kind <> 'agent') NOT VALID`);
  const published = vi.spyOn(liveEvents, "publishLiveEvent");
  try {
    await expect(reconcile(declaration)).rejects.toThrow();
    expect(await db.select().from(companies).where(eq(companies.name, "Lifecycle rollback"))).toEqual([]);
    expect(await db.select({ id: agents.id }).from(agents).orderBy(agents.id)).toEqual(beforeAgents);
    expect(await db.select().from(resourceLifecycleEvents).orderBy(resourceLifecycleEvents.id)).toEqual(beforeEvents);
    expect(await db.select().from(deploymentResources).where(eq(deploymentResources.owner, declaration.owner))).toEqual([]);
    expect(published).not.toHaveBeenCalled();
  } finally {
    published.mockRestore();
    await db.execute(sql`ALTER TABLE deployment_resources DROP CONSTRAINT deployment_lifecycle_fixture`);
  }
});

it("publishes a company rename only after the complete declaration commits", async () => {
  const declaration = { ...structuredClone(manifest), owner: "rename-rollback", routines: {}, taskBridges: {} };
  declaration.companies.example.fields.name = "Before atomic rename";
  const first = await reconcile(declaration);
  const companyId = first.bindings["company/example"];
  const changed = structuredClone(declaration);
  changed.companies.example.fields.name = "After atomic rename";
  changed.agents.worker.fields.name = "Renamed atomic worker";
  await db.execute(sql`ALTER TABLE deployment_resources ADD CONSTRAINT deployment_rename_fixture
    CHECK (owner <> 'rename-rollback' OR kind <> 'agent') NOT VALID`);
  const published = vi.spyOn(liveEvents, "publishLiveEvent");
  try {
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "fixture-managed-instance");
    await expect(reconcile(changed)).rejects.toThrow();
    expect((await db.select().from(companies).where(eq(companies.id, companyId)))[0].name).toBe("Before atomic rename");
    expect(published).not.toHaveBeenCalled();
    await db.execute(sql`ALTER TABLE deployment_resources DROP CONSTRAINT deployment_rename_fixture`);
    await reconcile(changed);
    expect(published.mock.calls.some(([event]) => event.companyId === companyId && event.type === "activity.logged"
      && event.payload?.action === "company.updated")).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    published.mockRestore();
    await db.execute(sql`ALTER TABLE deployment_resources DROP CONSTRAINT IF EXISTS deployment_rename_fixture`);
  }
});

it("allocates colliding company prefixes within one atomic deployment transaction", async () => {
  const declaration = { version: 1, owner: "prefix-collision",
    companies: {
      first: { fields: { name: "Colliding transaction first" } },
      second: { fields: { name: "Colliding transaction second" } },
    },
    projects: { main: { company: "second", fields: { name: "Collision project" } } },
  };
  const first = await reconcile(declaration);
  const [one] = await db.select().from(companies).where(eq(companies.id, first.bindings["company/first"]));
  const [two] = await db.select().from(companies).where(eq(companies.id, first.bindings["company/second"]));
  expect(one.issuePrefix).toMatch(/^COLA*$/);
  expect(two.issuePrefix).toMatch(/^COLA*$/);
  expect(two.issuePrefix).not.toBe(one.issuePrefix);
  expect((await db.select().from(projects).where(eq(projects.id, first.bindings["project/main"])))[0].companyId).toBe(two.id);
  expect((await reconcile(declaration)).bindings).toEqual(first.bindings);
  expect((await reconcile(declaration, false)).differences).toEqual([]);
});

it.each(["company", "agent"] as const)("preserves %s budget pause and policy on an unrelated declared edit", async (kind) => {
  const declaration = { ...structuredClone(manifest), owner: `budget-fields-${kind}`, projects: {}, routines: {}, taskBridges: {} };
  declaration.companies.example.fields.name = `Budget fields ${kind}`;
  const first = await reconcile(declaration);
  const id = first.bindings[`${kind}/${kind === "company" ? "example" : "worker"}`];
  const target = kind === "company" ? declaration.companies.example : declaration.agents.worker;
  // Native creation stores the legacy limit. Install a real policy before
  // testing that an unrelated declaration edit preserves its existing state.
  await budgetService(db).upsertPolicy(first.bindings["company/example"], {
    scopeType: kind, scopeId: id, amount: target.fields.budgetMonthlyCents, windowKind: "calendar_month_utc",
  }, null);
  const pausedAt = new Date("2020-01-01T00:00:00Z");
  if (kind === "company") {
    await db.update(companies).set({ status: "paused", pauseReason: "budget", pausedAt }).where(eq(companies.id, id));
  } else {
    await db.update(agents).set({ status: "paused", pauseReason: "budget", pausedAt, lifecycleState: "paused", lifecycleHolds: ["budget"] }).where(eq(agents.id, id));
  }
  const readScope = async () => kind === "company"
    ? (await db.select().from(companies).where(eq(companies.id, id)))[0]
    : (await db.select().from(agents).where(eq(agents.id, id)))[0];
  const readPolicy = async () => (await db.select().from(budgetPolicies).where(and(
    eq(budgetPolicies.scopeId, id), eq(budgetPolicies.scopeType, kind),
    eq(budgetPolicies.windowKind, "calendar_month_utc"), eq(budgetPolicies.metric, "billed_cents"),
  )))[0];
  const policy = await readPolicy();
  expect(policy).toBeDefined();
  target.fields.name = `Renamed budget fields ${kind}`;
  expect((await reconcile(declaration)).bindings).toEqual(first.bindings);
  expect(await readScope()).toMatchObject({ name: target.fields.name, status: "paused", pauseReason: "budget", pausedAt });
  expect(await readPolicy()).toEqual(policy);

  // A real declared limit change still goes through the native budget policy.
  target.fields.budgetMonthlyCents += 100;
  expect((await reconcile(declaration)).bindings).toEqual(first.bindings);
  expect(await readScope()).toMatchObject({ budgetMonthlyCents: target.fields.budgetMonthlyCents });
  expect(await readPolicy()).toMatchObject({ amount: target.fields.budgetMonthlyCents, isActive: true });
  expect((await reconcile(declaration)).differences).toEqual([]);
});

it("creates native budget policies for newly declared company and agent limits", async () => {
  const declaration = { ...structuredClone(manifest), owner: "budget-create", projects: {}, routines: {}, taskBridges: {} };
  declaration.companies.example.fields.name = "Budget create";
  const created = await reconcile(declaration);
  const policies = await db.select().from(budgetPolicies).where(and(
    eq(budgetPolicies.windowKind, "calendar_month_utc"), eq(budgetPolicies.isActive, true)));
  const amounts = new Map(policies.map((policy) => [policy.scopeId, policy.amount]));
  expect(amounts.get(created.bindings["company/example"])).toBe(10000);
  expect(amounts.get(created.bindings["agent/worker"])).toBe(2000);
});

it("re-enables the hard stop when adopting a company with a disabled monthly policy", async () => {
  const [company] = await db.insert(companies).values({ name: "Adopted budget", issuePrefix: "ADBUD" }).returning();
  const [policy] = await db.insert(budgetPolicies).values({ companyId: company.id, scopeType: "company", scopeId: company.id,
    windowKind: "calendar_month_utc", amount: 1, hardStopEnabled: false, isActive: false }).returning();
  await reconcile({ version: 1, owner: "adopt-budget", companies: { existing: { adopt: company.id, fields: { name: company.name, budgetMonthlyCents: 900 } } } });
  expect((await db.select().from(budgetPolicies).where(eq(budgetPolicies.id, policy.id)))[0])
    .toMatchObject({ amount: 900, hardStopEnabled: true, isActive: true });
});

it("preserves existing and later operator membership decisions for adopted companies", async () => {
  await reconcile({ version: 1, owner: "adopt-membership", companies: {} });
  const [account] = await db.select().from(authAccounts);
  const [company] = await db.insert(companies).values({ name: "Existing access", issuePrefix: "ACCESS" }).returning();
  const [membership] = await db.insert(companyMemberships).values({ companyId: company.id,
    principalType: "user", principalId: account.userId, status: "suspended", membershipRole: "member" }).returning();
  const declaration = { version: 1, owner: "adopt-membership",
    companies: { existing: { adopt: company.id, fields: { name: company.name } } } };
  const first = await reconcile(declaration);
  const memberships = () => db.select().from(companyMemberships).where(eq(companyMemberships.companyId, company.id));
  expect(await memberships()).toEqual([membership]);
  expect((await reconcile(declaration)).differences).toEqual([]);
  await db.delete(companyMemberships).where(eq(companyMemberships.id, membership.id));
  expect((await reconcile({ ...declaration, companies: { existing: {
    ...declaration.companies.existing, fields: { name: "Updated adopted company" },
  } } })).bindings).toEqual(first.bindings);
  expect(await memberships()).toEqual([]);
});

it("rejects invalid references and ownership conflicts without partial writes", async () => {
  const before = await db.select().from(deploymentResources);
  await expect(reconcile({ ...manifest, agents: { bad: { ...manifest.agents.worker, company: "missing" } } })).rejects.toThrow();
  const [owned] = before.filter((r) => r.kind === "company");
  await expect(reconcile({ version: 1, owner: "other", companies: { stolen: { adopt: owned.resourceId, fields: { name: "Stolen" } } } })).rejects.toThrow("ownership");
  expect(await db.select().from(deploymentResources)).toEqual(before);
});

it("relinquishes omitted fields without clearing them and clears explicit nulls", async () => {
  const declaration = { version: 1, owner: "field-ownership",
    companies: { example: { fields: { name: "Field ownership" } } },
    projects: { main: { company: "example", fields: { name: "Owned project", description: "Retained description" } } },
  };
  const first = await reconcile(declaration);
  const id = first.bindings["project/main"];
  const omitted = { ...declaration, projects: { main: { ...declaration.projects.main, fields: { name: "Owned project" } } } };
  expect((await reconcile(omitted)).bindings).toEqual(first.bindings);
  const read = async () => (await db.select().from(projects).where(eq(projects.id, id)))[0];
  expect((await read()).description).toBe("Retained description");
  await db.update(projects).set({ description: "Now operator-owned" }).where(eq(projects.id, id));
  await reconcile({ ...declaration, projects: { main: { ...declaration.projects.main, fields: { name: "Owned project", description: null } } } });
  expect((await read()).description).toBeNull();
  await expect(db.update(projects).set({ description: "Blocked" }).where(eq(projects.id, id)))
    .rejects.toMatchObject({ cause: { code: "23514" } });
});

it("reconciles project execution policy without replacing the project", async () => {
  const policy = {
    enabled: true, defaultMode: "shared_workspace", sharedWorkspaceConcurrency: "serialize",
    allowIssueOverride: false, workspaceStrategy: { type: "project_primary" },
  };
  const declaration = {
    version: 1, owner: "project-policy",
    companies: { example: { fields: { name: "Project policy" } } },
    projects: { main: { company: "example", fields: { name: "Canonical project", executionWorkspacePolicy: policy } } },
  };
  const first = await reconcile(declaration);
  const projectId = first.bindings["project/main"];
  const readProject = async () => (await db.select().from(projects).where(eq(projects.id, projectId)))[0];
  expect((await readProject()).executionWorkspacePolicy).toEqual(policy);
  expect((await reconcile(declaration, false)).differences).toEqual([]);
  expect((await reconcile(declaration)).bindings).toEqual(first.bindings);
  const changed = structuredClone(declaration);
  changed.projects.main.fields.executionWorkspacePolicy.sharedWorkspaceConcurrency = "allow";
  expect((await reconcile(changed)).bindings["project/main"]).toBe(projectId);
  expect((await readProject()).executionWorkspacePolicy).toEqual(changed.projects.main.fields.executionWorkspacePolicy);
  await reconcile({ ...declaration, projects: { main: {
    ...declaration.projects.main, fields: { name: "Canonical project", executionWorkspacePolicy: null },
  } } });
  expect((await readProject()).executionWorkspacePolicy).toBeNull();
});

it("reconciles named workspaces, switches primaries and protects owned native fields", async () => {
  const declaration = {
    version: 1, owner: "workspaces",
    companies: { example: { fields: { name: "Workspace company" } } },
    projects: { main: { company: "example", fields: { name: "Workspace project" } } },
    projectWorkspaces: {
      alpha: { project: "main", fields: { name: "Alpha", sourceType: "remote_managed", remoteWorkspaceRef: "alpha", remoteProvider: "worker", isPrimary: true, runtimeConfig: { desiredState: "manual" } } },
      beta: { project: "main", fields: { name: "Beta", cwd: "/fixture/beta", isPrimary: false } },
    },
  };
  const first = await reconcile(declaration);
  const read = async () => db.select().from(projectWorkspaces).where(eq(projectWorkspaces.projectId, first.bindings["project/main"]));
  expect(await read()).toHaveLength(2);
  expect((await reconcile(declaration)).bindings).toEqual(first.bindings);
  expect((await reconcile(declaration, false)).differences).toEqual([]);
  const changed = structuredClone(declaration);
  changed.projectWorkspaces.alpha.fields.isPrimary = false;
  changed.projectWorkspaces.beta.fields.isPrimary = true;
  changed.projectWorkspaces.alpha.fields.name = "Renamed";
  expect((await reconcile(changed)).bindings).toEqual(first.bindings);
  const rows = await read();
  expect(rows.filter((w) => w.isPrimary).map((w) => w.id)).toEqual([first.bindings["workspace/beta"]]);
  expect(rows.find((w) => w.id === first.bindings["workspace/alpha"])?.name).toBe("Renamed");
  await expect(db.update(projectWorkspaces).set({ name: "UI drift" }).where(eq(projectWorkspaces.id, first.bindings["workspace/alpha"]))).rejects.toThrow();
  await expect(db.update(projectWorkspaces).set({ metadata: {} }).where(eq(projectWorkspaces.id, first.bindings["workspace/alpha"]))).rejects.toThrow();
  await expect(db.delete(projectWorkspaces).where(eq(projectWorkspaces.id, first.bindings["workspace/beta"]))).rejects.toThrow();
  await expect(reconcile({ ...changed, projectWorkspaces: {} })).rejects.toThrow("Workspace removal");
  expect(await read()).toEqual(rows);
});

it("releases workspaces and ownership when their whole company is dropped from the manifest", async () => {
  const declaration = {
    version: 1, owner: "release",
    companies: { example: { fields: { name: "Released company" } } },
    projects: { main: { company: "example", fields: { name: "Released project" } } },
    projectWorkspaces: { alpha: { project: "main", fields: { name: "Alpha", cwd: "/fixture/alpha", isPrimary: true } } },
    // A disabled agent's ledger row must be released with its company too.
    agents: { idle: { company: "example", enabled: false, fields: { name: "Idle worker", adapterType: "process", adapterConfig: { command: "worker" } } } },
  };
  const first = await reconcile(declaration);
  const companyId = first.bindings["company/example"];
  expect((await reconcile({ version: 1, owner: "release", companies: {} }, false)).differences.map((d) => d.action)).toEqual(["disable", "disable", "disable"]);
  await reconcile({ version: 1, owner: "release", companies: {} });
  expect(await db.select().from(deploymentResources).where(eq(deploymentResources.owner, "release"))).toEqual([]);
  expect((await db.select().from(companies).where(eq(companies.id, companyId)))[0].status).toBe("paused");
  // Unbound, the ownership guard no longer blocks deleting the company (the audit log has a plain FK).
  await db.execute(sql`delete from activity_log where company_id = ${companyId}`);
  await db.delete(companyMemberships).where(eq(companyMemberships.companyId, companyId));
  await db.execute(sql`delete from principal_permission_grants where company_id = ${companyId}`);
  await db.delete(agents).where(eq(agents.id, first.bindings["agent/idle"]));
  await db.delete(projectWorkspaces).where(eq(projectWorkspaces.id, first.bindings["workspace/alpha"]));
  await db.delete(projects).where(eq(projects.id, first.bindings["project/main"]));
  await db.delete(companies).where(eq(companies.id, companyId));
  expect(await db.select().from(companies).where(eq(companies.id, companyId))).toEqual([]);
});

it("rejects implicit primary takeover and wrong-project adoption before writes", async () => {
  const declaration = {
    version: 1, owner: "workspace-adoption",
    companies: { example: { fields: { name: "Adoption company" } } },
    projects: {
      main: { company: "example", fields: { name: "Adoption main" } },
      other: { company: "example", fields: { name: "Adoption other" } },
    },
  };
  const first = await reconcile(declaration);
  const svc = projectService(db);
  const existing = await svc.createWorkspace(first.bindings["project/main"], { name: "Existing", cwd: "/fixture/existing" });
  const workspace = { project: "main", fields: { name: "Managed", cwd: "/fixture/managed", isPrimary: true } };
  await expect(reconcile({ ...declaration, projectWorkspaces: { main: workspace } })).rejects.toThrow("primary");
  await expect(reconcile({ ...declaration, projectWorkspaces: { main: { ...workspace, project: "other", adopt: existing!.id } } })).rejects.toThrow("project");
  expect(await svc.listWorkspaces(first.bindings["project/other"])).toHaveLength(0);
  const adopted = { ...declaration, projectWorkspaces: { main: { ...workspace, adopt: existing!.id } } };
  expect((await reconcile(adopted)).bindings["workspace/main"]).toBe(existing!.id);
  expect((await reconcile(adopted, false)).differences).toEqual([]);
  await expect(reconcile({ ...adopted, projectWorkspaces: {
    ...adopted.projectWorkspaces,
    alias: { ...adopted.projectWorkspaces.main, fields: { ...workspace.fields, isPrimary: false } },
  } }, false)).rejects.toThrow("ownership");
  await expect(svc.createWorkspace(first.bindings["project/main"], {
    name: "UI primary", cwd: "/fixture/ui-primary", isPrimary: true,
  })).rejects.toThrow();
  expect(await svc.listWorkspaces(first.bindings["project/main"])).toHaveLength(1);
  const otherOwner = { version: 1, owner: "workspace-thief", companies: { example: { fields: { name: "Thief" } } }, projects: { main: { company: "example", fields: { name: "Thief project" } } }, projectWorkspaces: adopted.projectWorkspaces };
  await expect(reconcile(otherOwner)).rejects.toThrow();
  expect(await db.select().from(companies).where(eq(companies.name, "Thief"))).toHaveLength(0);
});

it("reconciles structured native adapter configuration and resolves process credentials", async () => {
  const declaration = {
    version: 1, owner: "structured",
    companies: { example: { fields: { name: "Structured contracts" } } },
    agents: {
      process: { company: "example", enabled: false, fields: {
        name: "Trusted local process", adapterType: "process",
        adapterConfig: { command: "worker", args: ["--once"], env: { MODE: "test" } },
      }, credentials: { "env.WORKER_TOKEN": "gateway" } },
      http: { company: "example", enabled: false, fields: {
        name: "HTTP worker", adapterType: "http", adapterConfig: {
          url: "https://worker.example.test", headers: { Accept: "application/json" },
          payloadTemplate: { task: { labels: ["fixture"] } }, timeoutMs: 1000,
        },
      } },
    },
  };
  const first = await reconcile(declaration);
  expect((await reconcile(declaration, false)).differences).toEqual([]);
  const [agent] = await db.select().from(agents).where(eq(agents.id, first.bindings["agent/process"]));
  const resolved = await secretService(db).resolveAdapterConfigForRuntime(agent.companyId, agent.adapterConfig,
    { consumerType: "agent", consumerId: agent.id }, { adapterType: "process" });
  expect(resolved.config).toMatchObject({ command: "worker", args: ["--once"], env: {
    MODE: "test", WORKER_TOKEN: "fixture-only-gateway-key",
  } });
  expect(agent.status).toBe("paused");
  const [http] = await db.select().from(agents).where(eq(agents.id, first.bindings["agent/http"]));
  expect(http.adapterConfig).toEqual(declaration.agents.http.fields.adapterConfig);
});

it("validates unchanged encrypted material before planning or applying without secret access writes", async () => {
  const declaration = { ...manifest, owner: "key-readiness", companies: { example: { fields: { name: "Key readiness" } } }, routines: {}, taskBridges: {} };
  await reconcile(declaration);
  const snapshot = async () => ({
    secrets: await db.select().from(companySecrets),
    versions: await db.select().from(companySecretVersions),
    ledger: await db.select().from(deploymentResources),
  });
  const before = await snapshot();
  const file = descriptor.serverCredentials.encryption!;
  const key = readFileSync(file, "utf8");
  try {
    expect((await reconcile(declaration, false)).differences).toEqual([]);
    for (const apply of [false, true]) {
      writeFileSync(file, "22".repeat(32), { mode: 0o600 });
      await expect(reconcile(declaration, apply)).rejects.toThrow("Deployment encryption key cannot decrypt stored secrets");
      rmSync(file);
      await expect(reconcile(declaration, apply)).rejects.toThrow("Deployment credential");
      expect(existsSync(file)).toBe(false);
    }
    expect(await snapshot()).toEqual(before);
  } finally { writeFileSync(file, key, { mode: 0o600 }); }
  expect((await reconcile(declaration)).differences).toEqual([]);
});

it("fences concurrent writers and refuses an unknown migration journal", async () => {
  const onLost = () => { throw new Error("Unexpected test lease loss"); };
  const release = await acquireDeploymentLease(database.connectionString, onLost);
  try {
    await expect(acquireDeploymentLease(database.connectionString, onLost)).rejects.toThrow("already owns");
    await assertDeploymentSchemaCompatible(database.connectionString);
  } finally { await release(); }
  const again = await acquireDeploymentLease(database.connectionString, onLost); await again();
  let lost = false;
  const releaseLost = await acquireDeploymentLease(database.connectionString, () => { lost = true; });
  await db.execute(sql`select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and objid = 1735289202 and database = (select oid from pg_database where datname = current_database())`);
  await expect.poll(() => lost).toBe(true);
  await releaseLost();
  await db.execute(sql`insert into drizzle.__drizzle_migrations (hash, created_at) values ('unknown-future-migration', 9999999999999)`);
  try { await expect(assertDeploymentSchemaCompatible(database.connectionString)).rejects.toThrow("unknown or newer"); }
  finally { await db.execute(sql`delete from drizzle.__drizzle_migrations where hash = 'unknown-future-migration'`); }
});

it("requires explicit adoption and rolls back an apply that fails after creating resources", async () => {
  const [unmanaged] = await db.insert(companies).values({ name: "Existing", issuePrefix: "EXI" }).returning();
  const adoption = { version: 1, owner: "adoption", companies: { existing: { fields: { name: "Existing" } } } };
  await expect(reconcile(adoption)).rejects.toThrow("explicit adoption");
  const adopted = await reconcile({ ...adoption, companies: { existing: { ...adoption.companies.existing, adopt: unmanaged.id } } });
  expect(adopted.bindings["company/existing"]).toBe(unmanaged.id);
  const before = await db.select().from(companies);
  await db.execute(sql`create function deployment_test_failure() returns trigger language plpgsql as $$ begin raise exception 'injected write failure'; end; $$`);
  await db.execute(sql`create trigger deployment_test_failure before insert on routines for each row execute function deployment_test_failure()`);
  const invalid = { ...manifest, owner: "rollback", companies: { example: { fields: { name: "Rollback" } } },
    agents: { worker: { ...manifest.agents.worker, enabled: false } }, taskBridges: {} };
  try { await expect(reconcile(invalid)).rejects.toThrow(); }
  finally {
    await db.execute(sql`drop trigger deployment_test_failure on routines`);
    await db.execute(sql`drop function deployment_test_failure()`);
  }
  expect(await db.select().from(companies)).toEqual(before);
  expect(await db.select().from(deploymentResources).where(eq(deploymentResources.owner, "rollback"))).toEqual([]);
});

it("adopts an existing routine schedule without creating a second active trigger", async () => {
  const declaration = { ...manifest, owner: "schedule-adoption", companies: { example: { fields: { name: "Schedule adoption" } } }, taskBridges: {} };
  const initial = await reconcile(declaration);
  const routineId = initial.bindings["routine/daily"];
  const scheduleId = initial.bindings["schedule/daily"];
  await db.delete(deploymentResources).where(and(
    eq(deploymentResources.owner, declaration.owner),
    sql`${deploymentResources.kind} in ('routine', 'schedule')`,
  ));
  const adopted = { ...declaration, routines: { daily: { ...declaration.routines.daily, adopt: routineId } } };
  await expect(reconcile(adopted)).rejects.toThrow("Existing active schedule requires explicit adoption");
  expect(await db.select().from(routineTriggers).where(eq(routineTriggers.routineId, routineId))).toHaveLength(1);
  const [otherRoutine] = await db.insert(routines).values({
    companyId: initial.bindings["company/example"], projectId: initial.bindings["project/main"],
    assigneeAgentId: initial.bindings["agent/worker"], title: "Other routine",
  }).returning();
  const [otherSchedule] = await db.insert(routineTriggers).values({
    companyId: otherRoutine.companyId, routineId: otherRoutine.id, kind: "schedule",
    cronExpression: "0 12 * * *", timezone: "UTC",
  }).returning();
  await expect(reconcile({ ...adopted, routines: { daily: {
    ...adopted.routines.daily, schedule: { ...adopted.routines.daily.schedule, adopt: otherSchedule.id },
  } } })).rejects.toThrow("Adopted schedule must belong to the declared routine");
  await db.update(routineTriggers).set({ enabled: false }).where(eq(routineTriggers.id, scheduleId));
  const withSchedule = { ...adopted, routines: { daily: {
    ...adopted.routines.daily, schedule: { ...adopted.routines.daily.schedule, adopt: scheduleId },
  } } };
  const result = await reconcile(withSchedule);
  expect(result.bindings["routine/daily"]).toBe(routineId);
  expect(result.bindings["schedule/daily"]).toBe(scheduleId);
  expect(await db.select().from(routineTriggers).where(eq(routineTriggers.routineId, routineId))).toHaveLength(1);
  expect((await db.select().from(routineTriggers).where(eq(routineTriggers.id, scheduleId)))[0]?.enabled).toBe(false);
  expect((await reconcile(withSchedule, false)).differences).toEqual([]);
  await db.update(routineTriggers).set({ archived: true }).where(eq(routineTriggers.id, scheduleId));
  const archived = { ...withSchedule, routines: { daily: { ...withSchedule.routines.daily,
    schedule: { ...withSchedule.routines.daily.schedule, enabled: true },
  } } };
  for (const apply of [false, true]) {
    await expect(reconcile(archived, apply)).rejects.toThrow("Cannot reconcile an archived schedule trigger");
  }
  expect((await db.select().from(routineTriggers).where(eq(routineTriggers.id, scheduleId)))[0])
    .toMatchObject({ archived: true, enabled: false });
});

it("restores ownership, stable IDs, encrypted credentials and schema guards from a logical backup", async () => {
  const restoredManifest = { ...manifest, owner: "restore", companies: { example: { fields: { name: "Restore fixture" } } }, routines: {}, taskBridges: {} };
  const original = await reconcile(restoredManifest);
  const backup = await runDatabaseBackup({ connectionString: database.connectionString, backupDir: join(root, "backups"),
    retention: { dailyDays: 1, weeklyWeeks: 1, monthlyMonths: 1 }, backupEngine: "javascript" });
  const admin = new URL(database.connectionString); admin.pathname = "/postgres";
  await ensurePostgresDatabase(admin.toString(), "deployment_restore");
  const target = new URL(database.connectionString); target.pathname = "/deployment_restore";
  await runDatabaseRestore({ connectionString: target.toString(), backupFile: backup.backupFile });
  await assertDeploymentSchemaCompatible(target.toString());
  const restored = createDb(target.toString());
  const after = await reconcileDeployment(restored, restoredManifest, { descriptor, config, apply: false, singleOwner: false });
  expect(after.differences).toEqual([]);
  expect(after.bindings).toEqual(original.bindings);
  const [agent] = await restored.select().from(agents).where(eq(agents.id, after.bindings["agent/worker"]));
  const resolved = await secretService(restored).resolveAdapterConfigForRuntime(agent.companyId, agent.adapterConfig, { consumerType: "agent", consumerId: agent.id }, { adapterType: "hermes_gateway" });
  expect(resolved.config.apiKey).toBe("fixture-only-gateway-key");
  await expect(restored.update(agents).set({ name: "bypass after restore" }).where(eq(agents.id, agent.id))).rejects.toThrow();
}, 90000);

// Runtime resolution reads the instance credential map from the deployment descriptor file.
function useDeploymentFile(d: DeploymentDescriptor) {
  const file = join(root, `descriptor-${randomUUID()}.json`);
  writeFileSync(file, JSON.stringify({ credentialFiles: d.credentialFiles }), { mode: 0o600 });
  process.env.PAPERCLIP_DEPLOYMENT_FILE = file;
  process.env.PAPERCLIP_DECLARATIVE = "true";
}

const sshEnvironment = (credential = "executor", name = "SSH Atlas") => ({ credential, fields: { name, driver: "ssh",
  config: { host: "atlas", port: 1337, username: "can", remoteWorkspacePath: "/work", knownHosts: "atlas ssh-ed25519 AAAA", strictHostKeyChecking: true, useHostAuth: true } } });

it("reconciles protected SSH environments at instance level with a credential-file key", async () => {
  writeFileSync(join(root, "executor"), "fixture-only-ssh-private-key", { mode: 0o600 });
  const sshDescriptor = { ...descriptor, credentialFiles: { ...descriptor.credentialFiles, executor: join(root, "executor") } };
  useDeploymentFile(sshDescriptor);
  const declaration = { version: 1, owner: "ssh-execution", companies: { example: { fields: { name: "SSH execution" } } },
    environments: { atlas: sshEnvironment() },
    agents: { worker: { company: "example", environment: "atlas", fields: { name: "SSH worker", adapterType: "opencode_local",
      adapterConfig: { dangerouslySkipPermissions: false } } } },
  };
  const run = (raw: unknown, apply = true) => reconcileDeployment(db, raw, { descriptor: sshDescriptor, config, apply, singleOwner: false });
  const plan = await run(declaration, false);
  expect(plan.differences.some(d => d.kind === "environment")).toBe(true);
  expect(await db.select().from(environments).where(eq(environments.name, "SSH Atlas"))).toEqual([]);
  const first = await run(declaration);
  const environmentId = first.bindings["environment/atlas"];
  const [binding] = await db.select().from(deploymentResources).where(eq(deploymentResources.key, "atlas"));
  expect(binding.companyId).toBeNull();
  const [agent] = await db.select().from(agents).where(eq(agents.id, first.bindings["agent/worker"]));
  expect(agent.defaultEnvironmentId).toBe(environmentId);
  const environment = await environmentService(db).getById(environmentId);
  if (!environment) throw new Error("Missing declared environment");
  expect(environment.config).toMatchObject({ privateKeyCredential: "executor", privateKeySecretRef: null });
  expect(JSON.stringify(first)).not.toContain("fixture-only-ssh-private-key");
  expect(JSON.stringify(environment)).not.toContain("fixture-only-ssh-private-key");
  // The key serves a run in any company, including one that never held a secret.
  for (const runCompany of [first.bindings["company/example"], randomUUID(), null]) {
    expect(await resolveEnvironmentDriverConfigForRuntime(db, runCompany, environment))
      .toMatchObject({ driver: "ssh", config: { privateKey: "fixture-only-ssh-private-key", useHostAuth: true } });
  }
  expect((await db.select().from(companySecrets).where(eq(companySecrets.name, "deployment.ssh-execution.environment-atlas.privateKey")))).toEqual([]);
  expect((await run(declaration)).differences).toEqual([]);
  // Rotation is picked up from the file without any reconcile.
  writeFileSync(join(root, "executor"), "rotated-fixture-only-ssh-key", { mode: 0o600 });
  expect((await run(declaration)).differences).toEqual([]);
  expect(await resolveEnvironmentDriverConfigForRuntime(db, null, environment))
    .toMatchObject({ driver: "ssh", config: { privateKey: "rotated-fixture-only-ssh-key" } });
  await expect(db.update(environments).set({ config: {} }).where(eq(environments.id, environmentId))).rejects.toThrow();
  await expect(db.update(agents).set({ defaultEnvironmentId: null }).where(eq(agents.id, agent.id))).rejects.toThrow();
  const moved = structuredClone(declaration); moved.environments.atlas.fields.config.host = "nomad";
  await expect(run(moved)).rejects.toThrow("Environment placement changes require an explicit ownership handoff");
  await expect(run({ ...declaration, environments: {}, agents: {} })).rejects.toThrow("Environment removal requires an explicit ownership handoff");
  expect((await run(declaration, false)).differences).toEqual([]);
  const withoutHostAuth = structuredClone(declaration);
  withoutHostAuth.environments.atlas.fields.config.useHostAuth = false;
  await run(withoutHostAuth);
  expect((await environmentService(db).getById(environmentId))?.config).toMatchObject({ useHostAuth: false });

  const pins: DeploymentDescriptor = { ...sshDescriptor, executionProfile: "atlas-ssh", atlasExecutionPolicy: { admissions: [{
    adapterType: "opencode_local", companyId: first.bindings["company/example"], agentId: agent.id, environmentId,
    command: "/bin/opencode", model: "openai/gpt-5.4", variant: "high", standalone: true,
    workspaceClass: "copy-scratch", sshExecutable: "/bin/ssh", host: "127.0.0.1", port: 1337,
    username: "can", hostKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${"A".repeat(43)}`,
    privateKeyCredential: "executor", remoteWorkspacePath: "/work",
  }] } };
  const pin = pins.atlasExecutionPolicy!.admissions[0];
  if (pin.adapterType === "t3code_local") throw new Error("Expected SSH pin");
  const { useHostAuth: _hostAuth, ...environmentConfig } = environment.config;
  const matching = { ...environment, config: { ...environmentConfig, host: pin.host,
    knownHosts: `[${pin.host}]:${pin.port} ${pin.hostKey}` } };
  assertAtlasEnvironment(pin, matching);
  assertAtlasEnvironment(pin, { ...matching, config: { ...matching.config, useHostAuth: true } });
  expect(() => assertAtlasEnvironment(pin, { ...matching, config: { ...matching.config, useHostAuth: false } }))
    .toThrow("differs from the controller pin");
  const { useHostAuth: _declaredHostAuth, ...sshConfig } = declaration.environments.atlas.fields.config;
  const omitted = { ...declaration, environments: { atlas: { ...declaration.environments.atlas,
    fields: { ...declaration.environments.atlas.fields, config: sshConfig } } } };
  for (const apply of [false, true]) {
    const scoped = { descriptor: pins, config, apply, singleOwner: false };
    await expect(reconcileDeployment(db, withoutHostAuth, scoped)).rejects.toThrow("require useHostAuth to be true or omitted");
    await expect(reconcileDeployment(db, { ...declaration, environments: {}, agents: {} }, scoped))
      .rejects.toThrow("require useHostAuth to be true or omitted");
  }
  for (const candidate of [declaration, omitted]) {
    const scoped = { descriptor: pins, config, singleOwner: false };
    expect((await reconcileDeployment(db, candidate, { ...scoped, apply: false })).bindings["environment/atlas"]).toBe(environmentId);
    expect((await reconcileDeployment(db, candidate, { ...scoped, apply: true })).bindings["environment/atlas"]).toBe(environmentId);
    expect((await environmentService(db).getById(environmentId))?.config.useHostAuth).not.toBe(false);
  }
  const withSkills = { ...declaration, agents: { worker: { ...declaration.agents.worker, skills: [] } } };
  for (const apply of [false, true]) {
    await expect(reconcileDeployment(db, withSkills, { descriptor: pins, config, apply, singleOwner: false }))
      .rejects.toThrow("Declared skills are unsupported for pinned Atlas agents");
  }
});

it("migrates company-bound environment bindings in place and keeps environments when the company is removed", async () => {
  writeFileSync(join(root, "migrate-executor"), "fixture-only-migrated-key", { mode: 0o600 });
  const migrateDescriptor = { ...descriptor, credentialFiles: { ...descriptor.credentialFiles, executor: join(root, "migrate-executor") } };
  useDeploymentFile(migrateDescriptor);
  const run = (raw: unknown, apply = true) => reconcileDeployment(db, raw, { descriptor: migrateDescriptor, config, apply, singleOwner: false });
  const declaration = { version: 1, owner: "migrate", companies: { example: { fields: { name: "Migrating company" } } },
    projects: { main: { company: "example", fields: { name: "Migrating project" } } },
    projectWorkspaces: { alpha: { project: "main", fields: { name: "Alpha", cwd: "/fixture/alpha", isPrimary: true } } },
    environments: { atlas: sshEnvironment("executor", "SSH Migrated") } };
  const first = await run(declaration);
  const environmentId = first.bindings["environment/atlas"], companyId = first.bindings["company/example"];
  // Recreate the legacy shape: a company-bound binding plus a company-held SSH key secret.
  const legacySecret = await secretService(db).create(companyId, { name: "legacy-ssh-key", provider: "local_encrypted", value: "legacy-key" });
  await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('paperclip.deployment_apply', 'on', true)`);
    const [current] = await tx.select().from(deploymentResources).where(eq(deploymentResources.key, "atlas"));
    await tx.update(deploymentResources).set({ companyId, fields: { config: { ...(current.fields as any).config, privateKeyCredential: null, privateKeySecretRef: { type: "secret_ref", secretId: legacySecret.id, version: "latest" } } } }).where(eq(deploymentResources.key, "atlas"));
    await tx.update(environments).set({ config: { ...(await environmentService(tx as unknown as typeof db).getById(environmentId))!.config, privateKeyCredential: null,
      privateKeySecretRef: { type: "secret_ref", secretId: legacySecret.id, version: "latest" } } }).where(eq(environments.id, environmentId));
    await tx.insert(deploymentResources).values({ owner: "migrate", kind: "secret", key: "environment-atlas.privateKey", resourceId: legacySecret.id, companyId, fields: { digest: "legacy" }, enabled: true });
  });
  const plan = await run(declaration, false);
  expect(plan.differences.map(d => `${d.kind}/${d.key}`)).toContain("environment/atlas");
  const migrated = await run(declaration);
  expect(migrated.bindings["environment/atlas"]).toBe(environmentId);
  expect(await db.select().from(environments).where(eq(environments.id, environmentId))).toHaveLength(1);
  const [binding] = await db.select().from(deploymentResources).where(and(eq(deploymentResources.owner, "migrate"), eq(deploymentResources.key, "atlas")));
  expect(binding).toMatchObject({ companyId: null, resourceId: environmentId, enabled: true });
  expect((await environmentService(db).getById(environmentId))!.config).toMatchObject({ privateKeyCredential: "executor", privateKeySecretRef: null });
  expect(await db.select().from(companySecrets).where(eq(companySecrets.id, legacySecret.id))).toEqual([]);
  expect(await db.select().from(deploymentResources).where(and(eq(deploymentResources.owner, "migrate"), eq(deploymentResources.kind, "secret")))).toEqual([]);
  // Dropping the company releases its project and workspace; the environment stays.
  const released = await run({ version: 1, owner: "migrate", companies: {}, environments: declaration.environments });
  expect(released.bindings).toEqual({ "environment/atlas": environmentId });
  expect((await db.select().from(deploymentResources).where(eq(deploymentResources.owner, "migrate"))).map(r => r.kind)).toEqual(["environment"]);
  expect(await db.select().from(environments).where(eq(environments.id, environmentId))).toHaveLength(1);
  expect((await run({ version: 1, owner: "migrate", companies: {}, environments: declaration.environments }, false)).differences).toEqual([]);
});

it("adopts the instance-local environment and owns only the agent overflow list", async () => {
  writeFileSync(join(root, "overflow-executor"), "fixture-only-overflow-key", { mode: 0o600 });
  const overflowDescriptor = { ...descriptor, credentialFiles: { ...descriptor.credentialFiles, executor: join(root, "overflow-executor") } };
  const declaration = { version: 1, owner: "overflow-execution", companies: { example: { fields: { name: "Overflow execution" } } },
    environments: {
      primary: { adopt: "instance-local", fields: { driver: "local", config: { capacity: { maxConcurrentRuns: 1 } } } },
      nomad: { credential: "executor", fields: { name: "SSH Overflow", driver: "ssh",
        config: { host: "nomad", port: 22, username: "exec", remoteWorkspacePath: "/work", knownHosts: "nomad ssh-ed25519 AAAA", strictHostKeyChecking: true,
          capacity: { maxConcurrentRuns: 1, admissionCommand: ["probe"] } } } },
    },
    agents: { worker: { company: "example", environment: "primary", overflowEnvironments: ["nomad"], fields: { name: "Overflow worker", adapterType: "opencode_local",
      adapterConfig: { dangerouslySkipPermissions: false } } } },
  };
  const run = (raw: unknown) => reconcileDeployment(db, raw, { descriptor: overflowDescriptor, config, apply: true, singleOwner: false });
  const first = await run(declaration);
  const local = await environmentService(db).ensureLocalEnvironment("unused");
  expect(first.bindings["environment/primary"]).toBe(local.id);
  expect(await environmentService(db).listBoundCompanyIds(local.id)).toEqual([]);
  expect(local.config).toMatchObject({ capacity: { maxConcurrentRuns: 1 } });
  const agentId = first.bindings["agent/worker"];
  const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
  expect(agent.defaultEnvironmentId).toBe(local.id);
  expect(agent.runtimeConfig).toMatchObject({ fallbackEnvironmentIds: [first.bindings["environment/nomad"]] });
  expect((await run(declaration)).differences).toEqual([]);
  await db.update(agents).set({ runtimeConfig: { ...agent.runtimeConfig, heartbeat: { enabled: false } } }).where(eq(agents.id, agentId));
  const cleared = structuredClone(declaration); cleared.agents.worker.overflowEnvironments = [];
  await run(cleared);
  const [updated] = await db.select().from(agents).where(eq(agents.id, agentId));
  expect(updated.runtimeConfig).toMatchObject({ heartbeat: { enabled: false }, fallbackEnvironmentIds: [] });
});

it("declares agent heartbeat policy and merges it without clobbering runtime keys", async () => {
  const declaration = { version: 1, owner: "agent-heartbeat", companies: { example: { fields: { name: "Agent heartbeat" } } },
    agents: {
      worker: { company: "example", fields: { name: "Heartbeat worker", adapterType: "process", adapterConfig: { command: "true" },
        runtimeConfig: { heartbeat: { enabled: true, intervalSec: 300 } } } },
      plain: { company: "example", fields: { name: "Plain worker", adapterType: "process", adapterConfig: { command: "true" } } },
    },
  };
  const first = await reconcile(declaration);
  const read = async (key: string) => (await db.select().from(agents).where(eq(agents.id, first.bindings[`agent/${key}`])))[0];
  expect((await read("worker")).runtimeConfig).toMatchObject({ heartbeat: { enabled: true, intervalSec: 300 } });
  const plainRuntimeConfig = (await read("plain")).runtimeConfig;
  expect((await reconcile(declaration)).differences).toEqual([]);
  expect((await reconcile(declaration, false)).differences).toEqual([]);
  // Application-managed keys survive when the declaration does not own them.
  const fallbackEnvironmentIds = ["00000000-0000-4000-8000-000000000001"];
  await db.update(agents).set({ runtimeConfig: { fallbackEnvironmentIds, heartbeat: { enabled: true, intervalSec: 300, maxConcurrentRuns: 20 } } })
    .where(eq(agents.id, first.bindings["agent/worker"]));
  expect((await reconcile(declaration)).differences).toEqual([]);
  const changed = structuredClone(declaration);
  changed.agents.worker.fields.runtimeConfig.heartbeat.intervalSec = 600;
  expect((await reconcile(changed)).differences.map((difference) => difference.fields)).toEqual([["heartbeat"]]);
  expect((await read("worker")).runtimeConfig).toEqual({ fallbackEnvironmentIds,
    heartbeat: { enabled: true, intervalSec: 600, maxConcurrentRuns: 20 } });
  expect((await read("plain")).runtimeConfig).toEqual(plainRuntimeConfig);
  expect((await reconcile(changed)).differences).toEqual([]);
  // A live change to a declared key is restored; undeclared keys still survive.
  await db.update(agents).set({ runtimeConfig: { fallbackEnvironmentIds, heartbeat: { enabled: true, intervalSec: 900, maxConcurrentRuns: 20 } } })
    .where(eq(agents.id, first.bindings["agent/worker"]));
  expect((await reconcile(changed)).differences.map((difference) => difference.fields)).toEqual([["runtimeConfig"]]);
  expect((await read("worker")).runtimeConfig).toEqual({ fallbackEnvironmentIds,
    heartbeat: { enabled: true, intervalSec: 600, maxConcurrentRuns: 20 } });
  expect((await reconcile(changed)).differences).toEqual([]);
  // Outside a deployment apply, the application refuses edits to declared keys but not to undeclared ones.
  const lifecycle = createAgentLifecycle(db);
  const worker = first.bindings["agent/worker"];
  await expect(lifecycle.updateConfiguration(worker, { runtimeConfig: { fallbackEnvironmentIds,
    heartbeat: { enabled: true, intervalSec: 60, maxConcurrentRuns: 20 } } }))
    .rejects.toMatchObject({ status: 409, message: "Declaratively owned field cannot be changed" });
  await expect(lifecycle.updateConfiguration(worker, { runtimeConfig: { fallbackEnvironmentIds,
    heartbeat: { enabled: true, maxConcurrentRuns: 20 } } })).rejects.toMatchObject({ status: 409 });
  await lifecycle.updateConfiguration(worker, { runtimeConfig: { fallbackEnvironmentIds: [],
    heartbeat: { enabled: true, intervalSec: 600, maxConcurrentRuns: 5 } } });
  expect((await read("worker")).runtimeConfig).toEqual({ fallbackEnvironmentIds: [],
    heartbeat: { enabled: true, intervalSec: 600, maxConcurrentRuns: 5 } });
  expect((await reconcile(changed)).differences).toEqual([]);
  // Completing an adopted setup draft rewrites the row; declared keys stay protected there too.
  const { companyId } = await read("worker");
  const draftFields = { name: "Setup draft", role: "engineer", adapterType: "process", adapterConfig: { command: "true" } };
  const draft = await lifecycle.requestHire(companyId, draftFields, { setupOnly: true, runnerResolved: true });
  const adopting = structuredClone(changed) as typeof changed & { agents: Record<string, unknown> };
  adopting.agents.draft = { company: "example", adopt: draft.id,
    fields: { ...draftFields, runtimeConfig: { heartbeat: { enabled: true, intervalSec: 300 } } } };
  await reconcile(adopting);
  await expect(lifecycle.requestHire(companyId, { ...draftFields, runtimeConfig: { heartbeat: { enabled: false } } },
    { setupAgentId: draft.id, runnerResolved: true })).rejects.toMatchObject({ status: 409 });
  expect((await db.select().from(agents).where(eq(agents.id, draft.id)))[0]!.runtimeConfig)
    .toMatchObject({ heartbeat: { enabled: true, intervalSec: 300 } });
});

it("pauses and resumes routines without overriding explicitly disabled triggers", async () => {
  const declaration = {
    ...manifest, owner: "schedule-enabled", companies: { example: { fields: { name: "Schedule enablement" } } }, taskBridges: {},
  };
  const schedule = declaration.routines.daily.schedule;
  const desired = (enabled: boolean, triggerEnabled?: boolean) => ({
    ...declaration, routines: { daily: { ...declaration.routines.daily, enabled, schedule: { ...schedule, enabled: triggerEnabled } } },
  });
  const { bindings } = await reconcile(desired(false));
  const check = async (status: string, enabled: boolean) => {
    const [routine] = await db.select().from(routines).where(eq(routines.id, bindings["routine/daily"]));
    const [trigger] = await db.select().from(routineTriggers).where(eq(routineTriggers.id, bindings["schedule/daily"]));
    expect(routine.status).toBe(status);
    expect(trigger.enabled).toBe(enabled);
  };
  await check("paused", false);
  await reconcile(desired(true, false));
  await check("active", false);
  await reconcile(desired(false, true));
  await check("paused", true);
  await reconcile(desired(false));
  await check("paused", false);
  await reconcile(desired(true));
  await check("active", true);
  expect((await reconcile(desired(true), false)).differences).toEqual([]);
  await reconcile(desired(true, false));
  await reconcile({ ...declaration, routines: {} });
  await check("paused", false);
  await reconcile(desired(true, false));
  await check("active", false);
  expect((await reconcile(desired(true, false), false)).differences).toEqual([]);
});

it("publishes skill versions and reconciles native agent preferences without deleting skills on omission", async () => {
  const sourcePath = join(root, "declared-SKILL.md");
  writeFileSync(sourcePath, "# Initial from file\n");
  const base = {
    version: 1, owner: "skills", companies: { example: { fields: { name: "Skill deployment" } } },
    agents: { worker: { company: "example", fields: { name: "Skill worker", adapterType: "process", adapterConfig: { command: "true" } } } },
  };
  const declaration = {
    ...base,
    skills: {
      local: { company: "example", fields: { key: "local-skill", name: "Local skill", sourcePath, metadata: { origin: "deployment" } } },
      inline: { company: "example", fields: { key: "inline-skill", name: "Inline skill", markdown: "# Inline\n" } },
    },
    agents: { worker: { ...base.agents.worker, skills: ["local", "inline"] } },
  };
  const plan = await reconcile(declaration, false);
  expect(plan.differences).toContainEqual(expect.objectContaining({ kind: "skill", key: "local", action: "create" }));
  expect(JSON.stringify(plan)).not.toContain("Initial from file");
  const { bindings } = await reconcile(declaration);
  const readSkill = async (id: string) => (await db.select().from(companySkills).where(eq(companySkills.id, id)))[0]!;
  const local = await readSkill(bindings["skill/local"]);
  const inline = await readSkill(bindings["skill/inline"]);
  const readSkills = async () => {
    const [agent] = await db.select().from(agents).where(eq(agents.id, bindings["agent/worker"]));
    return readPaperclipSkillSyncPreference(agent.adapterConfig).desiredSkills;
  };
  expect(local).toMatchObject({ slug: "local-skill", markdown: "# Initial from file\n", metadata: { origin: "deployment" } });
  expect(await readSkills()).toEqual([local.key, inline.key]);
  expect((await reconcile(declaration)).differences).toEqual([]);
  writeFileSync(sourcePath, "# Updated from file\n");
  const singleConnection = createDb(database.connectionString, { maxConnections: 1 });
  try {
    await reconcileDeployment(singleConnection, declaration, { descriptor, config, apply: true, singleOwner: false });
  } finally {
    await singleConnection.$client.end({ timeout: 1 });
  }
  const updated = await readSkill(local.id);
  expect(updated.currentVersionId).not.toBe(local.currentVersionId);
  const [version] = await db.select().from(companySkillVersions).where(eq(companySkillVersions.id, updated.currentVersionId!));
  expect(version.fileInventory).toEqual([{ path: "SKILL.md", kind: "skill", content: "# Updated from file\n" }]);
  await reconcile({ ...declaration, agents: { worker: { ...base.agents.worker, skills: ["local"] } } });
  const skills = companySkillService(db);
  await expect(skills.deleteSkill(inline.companyId, inline.id)).rejects.toThrow("Declaratively owned skills cannot be deleted");
  await reconcile(declaration);
  const omitted = { ...base, agents: { worker: { ...base.agents.worker, fields: {
    ...base.agents.worker.fields, adapterConfig: { command: "/bin/true" },
  } } } };
  expect((await reconcile(omitted, false)).differences).toContainEqual(
    { kind: "skill", key: "inline", action: "release", fields: [] },
  );
  await reconcile(omitted);
  expect(await readSkills()).toEqual([local.key, inline.key]);
  const updatePreference = async (keys: string[]) => {
    const id = bindings["agent/worker"];
    const [agent] = await db.select().from(agents).where(eq(agents.id, id));
    return createAgentLifecycle(db).updateConfiguration(id, {
      adapterConfig: writePaperclipSkillSyncPreference(agent.adapterConfig, keys),
    });
  };
  await updatePreference([inline.key]);
  expect(await readSkills()).toEqual([inline.key]);
  expect((await reconcile(omitted, false)).differences).toEqual([]);
  await expect(createAgentLifecycle(db).updateConfiguration(bindings["agent/worker"], {
    adapterConfig: { command: "/bin/false" },
  })).rejects.toThrow();
  expect(await readSkill(local.id)).toMatchObject({ currentVersionId: updated.currentVersionId });
  await reconcile({ ...omitted, agents: { worker: { ...omitted.agents.worker, skills: [] } } });
  expect(await readSkills()).toEqual([]);
  await expect(updatePreference([local.key])).rejects.toThrow();
  expect(await readSkills()).toEqual([]);
  expect(await readSkill(inline.id)).toBeDefined();
  expect((await skills.deleteSkill(inline.companyId, inline.id))?.id).toBe(inline.id);
  expect(await readSkill(inline.id)).toBeUndefined();
  await reconcile(omitted);
  expect((await reconcile(omitted, false)).differences).toEqual([]);
});

it("requires explicit skill adoption and rejects invalid sources and foreign-company bindings", async () => {
  const base = {
    version: 1, owner: "skill-adoption", companies: {
      example: { fields: { name: "Skill adoption" } }, foreign: { fields: { name: "Other skills" } },
    },
  };
  const { bindings } = await reconcile(base);
  const [unmanaged] = await db.insert(companySkills).values({
    companyId: bindings["company/example"], key: "local/existing", slug: "existing", name: "Original", markdown: "# Original",
    sourceType: "managed",
  }).returning();
  const fields = { key: "existing", name: "Owned", markdown: "# Adopted" };
  const skill = { company: "example", fields };
  const desired = { ...base, skills: { guide: skill } };
  await expect(reconcile(desired, false)).rejects.toThrow("requires explicit adoption");
  await expect(reconcile({ ...desired, agents: { invalid: { company: "foreign", skills: ["guide"],
    fields: { name: "Invalid attachment", adapterType: "process", adapterConfig: { command: "true" } },
  } } }, false)).rejects.toThrow("Invalid deployment manifest or references");
  await expect(reconcile({ ...base, skills: { guide: {
    company: "foreign", fields, adopt: unmanaged.id,
  } } }, false)).rejects.toThrow("retain its company and slug");
  const invalidUtf8 = join(root, "bad-encoding.md");
  const oversized = join(root, "oversized.md");
  const symlink = join(root, "linked.md");
  writeFileSync(invalidUtf8, Buffer.from([0xff, 0xfd]));
  writeFileSync(oversized, Buffer.alloc(1024 * 1024 + 1, 0x41));
  symlinkSync(invalidUtf8, symlink);
  for (const sourcePath of ["../SKILL.md", root, join(root, "missing-skill.md"), invalidUtf8, oversized, symlink]) {
    await expect(reconcile({ ...desired, skills: { guide: {
      ...skill, fields: { key: fields.key, name: fields.name, sourcePath },
    } } }, false)).rejects.toThrow("readable regular file");
  }
  await expect(reconcile({ ...desired, skills: { guide: { ...skill, fields: { ...fields, sourcePath: root } } } }, false))
    .rejects.toThrow("Invalid deployment manifest or references");
  const [source] = await db.insert(companySkillSources).values({
    companyId: unmanaged.companyId, repositoryUrl: "https://github.com/example/skills",
    fullName: "example/skills", trackingRef: "main",
  }).returning();
  await db.insert(companySkillSourceEntries).values({
    companyId: unmanaged.companyId, sourceId: source.id, skillId: unmanaged.id,
    path: "existing", name: "Original", selection: "selected",
  });
  const adopting = { ...desired, skills: { guide: { ...skill, adopt: unmanaged.id } } };
  for (const apply of [false, true]) {
    await expect(reconcile(adopting, apply)).rejects.toThrow("detach it from its source");
  }
  expect((await db.select().from(companySkills).where(eq(companySkills.id, unmanaged.id)))[0]?.markdown).toBe("# Original");
  await db.delete(companySkillSources).where(eq(companySkillSources.id, source.id));
  const { bindings: adopted } = await reconcile(adopting);
  expect(adopted["skill/guide"]).toBe(unmanaged.id);
  expect((await db.select().from(companySkills).where(eq(companySkills.id, unmanaged.id)))[0])
    .toMatchObject({ key: unmanaged.key, name: "Owned", markdown: "# Adopted" });
});

it("rejects disk-backed skill adoption in plan and apply without publishing a version", async () => {
  const base = { version: 1, owner: "disk-skill-adoption", companies: { example: { fields: { name: "Disk skill" } } } };
  const { bindings } = await reconcile(base);
  const sourceLocator = join(root, "disk-backed-skill");
  const [skill] = await db.insert(companySkills).values({
    companyId: bindings["company/example"], key: "local/disk-guide", slug: "disk-guide",
    name: "Disk guide", markdown: "# Installed", sourceType: "local_path", sourceLocator,
  }).returning();
  const declaration = { ...base, skills: { guide: {
    company: "example", adopt: skill.id, fields: { key: skill.slug, name: skill.name, markdown: "# Declared" },
  } } };
  for (const apply of [false, true]) {
    await expect(reconcile(declaration, apply)).rejects.toThrow("Cannot adopt a local_path skill");
  }
  const [unchanged] = await db.select().from(companySkills).where(eq(companySkills.id, skill.id));
  expect(unchanged).toMatchObject({ sourceType: "local_path", sourceLocator, markdown: "# Installed", currentVersionId: null });
});

it("enforces aggregate skill package byte limits before publishing inline updates", async () => {
  const auxChunkBytes = 10 * 1024 * 1024;
  const exactSkillBytes = 16;
  const fullChunks = Math.floor((MAX_SKILL_SNAPSHOT_BYTES - exactSkillBytes) / auxChunkBytes);
  const tailBytes = MAX_SKILL_SNAPSHOT_BYTES - exactSkillBytes - fullChunks * auxChunkBytes;
  const chunkText = "a".repeat(auxChunkBytes);
  const auxFiles = [
    ...Array.from({ length: fullChunks }, (_, index) => ({
      path: `references/part-${index}.txt`,
      kind: "reference" as const,
      content: chunkText,
    })),
    ...(tailBytes > 0 ? [{ path: "references/tail.txt", kind: "reference" as const, content: "b".repeat(tailBytes) }] : []),
  ];
  const exactMarkdown = `# ${"x".repeat(exactSkillBytes - 3)}\n`;
  const overMarkdown = `# ${"x".repeat(exactSkillBytes - 2)}\n`;
  expect(Buffer.byteLength(exactMarkdown)).toBe(exactSkillBytes);
  expect(Buffer.byteLength(overMarkdown)).toBe(exactSkillBytes + 1);

  expect(prepareInlineSkillContent([...auxFiles, { path: "SKILL.md", kind: "skill", content: exactMarkdown }]).files)
    .toHaveLength(auxFiles.length + 1);
  expect(() => prepareInlineSkillContent([...auxFiles, { path: "SKILL.md", kind: "skill", content: overMarkdown }]))
    .toThrow("Skill exceeds package size limits.");

  const base = {
    version: 1, owner: "skill-size-bound", companies: { example: { fields: { name: "Skill size bound" } } },
  };
  const { bindings } = await reconcile(base);
  const companyId = bindings["company/example"];
  const initialMarkdown = "# Init\n";
  const initialFiles = [...auxFiles, { path: "SKILL.md", kind: "skill" as const, content: initialMarkdown }];
  const content = managedSkillContent(db);
  const created = await content.create({
    companyId,
    key: `company/${companyId}/bounded-skill`,
    slug: "bounded-skill",
    name: "Bounded skill",
    sourceType: "managed",
    markdown: initialMarkdown,
    fileInventory: initialFiles.map(({ path, kind }) => ({ path, kind })),
  }, prepareInlineSkillContent(initialFiles), { type: "system" }, { label: "Initial near-limit package" });
  const declare = (markdown: string) => ({
    ...base,
    skills: {
      bounded: {
        company: "example",
        adopt: created.skill.id,
        fields: { key: "bounded-skill", name: "Bounded skill", markdown },
      },
    },
  });
  await reconcile(declare(exactMarkdown));
  const [atLimit] = await db.select().from(companySkills).where(eq(companySkills.id, created.skill.id));
  expect(atLimit).toMatchObject({ markdown: exactMarkdown });
  expect(atLimit.currentVersionId).not.toBe(created.version.id);

  await expect(reconcile(declare(overMarkdown))).rejects.toThrow("Skill exceeds package size limits.");
  const [stillAtLimit] = await db.select().from(companySkills).where(eq(companySkills.id, created.skill.id));
  expect(stillAtLimit).toMatchObject({ markdown: exactMarkdown, currentVersionId: atLimit.currentVersionId });
}, 60_000);

it("requires installed plugins and updates only declared non-secret settings for declared companies", async () => {
  const base = {
    version: 1, owner: "plugin-settings", companies: {
      example: { fields: { name: "Plugin settings" } }, other: { fields: { name: "Another plugin company" } },
    },
  };
  const pluginKey = "fixture.deployment-plugin";
  const plugin = { pluginKey, enabled: false, config: { mode: "fixture-mode", flags: [true, null] } };
  const desired = { ...base, plugins: { example: plugin } };
  await expect(reconcile(desired)).rejects.toThrow("managed config's plugins.autoInstall");
  expect(await db.select().from(companies).where(eq(companies.name, "Plugin settings"))).toEqual([]);
  await expect(reconcile({ ...base, plugins: { example: { ...plugin, config: { nested: [{ accessToken: "not-for-store" }] } } } }, false))
    .rejects.toThrow("must not contain credentials");
  const [installed] = await db.insert(plugins).values({
    pluginKey, packageName: pluginKey, version: "1.0.0", status: "ready",
    manifestJson: { id: pluginKey, apiVersion: 1, version: "1.0.0", displayName: "Deployment fixture",
      description: "Test fixture", author: "Fixture", categories: [], capabilities: [], entrypoints: { worker: "./worker.js" },
      instanceConfigSchema: { type: "object", properties: { mode: { type: "string" }, flags: { type: "array" },
        login: { type: "string", format: "secret-ref" },
        nested: { $ref: "#/definitions/settings" },
        accounts: { type: "object", additionalProperties: { type: "string", format: "secret-ref" } },
      }, definitions: { settings: { type: "object", properties: { login: { type: "string", format: "secret-ref" }, label: { type: "string" } } } },
      required: ["mode"] } },
  }).returning();
  await expect(reconcile({ ...base, plugins: { example: { pluginKey, config: { mode: 42 } } } }, false))
    .rejects.toThrow("instanceConfigSchema");
  await expect(reconcile({ ...base, plugins: { example: { pluginKey, config: { mode: "valid", login: "opaque-value" } } } }, false))
    .rejects.toThrow("must not contain credentials");
  const { bindings } = await reconcile(base);
  await db.insert(pluginConfig).values({ pluginId: installed.id, companyId: bindings["company/example"], configJson: { unmanaged: true } });
  const planned = await reconcile(desired, false);
  expect(planned.differences).toEqual([{ kind: "plugin", key: "example", action: "update", fields: ["enabled", "config"] }]);
  expect(JSON.stringify(planned)).not.toContain("fixture-mode");
  expect((await db.select().from(plugins).where(eq(plugins.id, installed.id)))[0].status).toBe("ready");
  await reconcile(desired);
  expect((await db.select().from(plugins).where(eq(plugins.id, installed.id)))[0].status).toBe("disabled");
  const configs = await db.select().from(pluginConfig).where(eq(pluginConfig.pluginId, installed.id));
  expect(Object.fromEntries(configs.map(row => [row.companyId, row.configJson]))).toEqual({
    [bindings["company/example"]]: { unmanaged: true, ...plugin.config },
    [bindings["company/other"]]: plugin.config,
  });
  expect((await reconcile(desired)).differences).toEqual([]);
  await reconcile({ ...base, plugins: { example: { pluginKey, enabled: true } } });
  expect((await db.select().from(plugins).where(eq(plugins.id, installed.id)))[0].status).toBe("ready");
  const companyId = bindings["company/example"];
  const nested = { login: { type: "secret_ref", secretId: randomUUID() }, label: "operator-owned" };
  const accounts = { primary: { type: "secret_ref", secretId: randomUUID() } };
  await db.update(pluginConfig).set({ configJson: { ...plugin.config, nested, accounts } })
    .where(and(eq(pluginConfig.pluginId, installed.id), eq(pluginConfig.companyId, companyId)));
  const updatedMode = "updated-mode";
  await reconcile({ ...base, plugins: { example: { pluginKey, config: { mode: updatedMode } } } });
  const [updated] = await db.select().from(pluginConfig)
    .where(and(eq(pluginConfig.pluginId, installed.id), eq(pluginConfig.companyId, companyId)));
  expect(updated.configJson).toEqual({ ...plugin.config, mode: updatedMode, nested, accounts });
  const overwrite = { ...base, plugins: { example: { pluginKey, config: { nested: { label: "replacement" } } } } };
  for (const apply of [false, true]) {
    await expect(reconcile(overwrite, apply)).rejects.toThrow("cannot replace a value containing a runtime secret binding");
  }
  await db.update(plugins).set({ status: "error", lastError: "fixture worker failed" }).where(eq(plugins.id, installed.id));
  const disableErrored = { ...base, plugins: { example: { pluginKey, enabled: false } } };
  expect((await reconcile(disableErrored, false)).differences).toEqual([
    { kind: "plugin", key: "example", action: "update", fields: ["enabled"] },
  ]);
  await reconcile(disableErrored);
  expect((await db.select().from(plugins).where(eq(plugins.id, installed.id)))[0]?.status).toBe("disabled");
  expect((await reconcile(disableErrored)).differences).toEqual([]);
  await db.update(plugins).set({ status: "upgrade_pending" }).where(eq(plugins.id, installed.id));
  for (const enabled of [false, true]) {
    const desired = { ...base, plugins: { example: { pluginKey, enabled, config: { mode: `pending-${enabled}` } } } };
    expect((await reconcile(desired, false)).differences).toEqual([
      { kind: "plugin", key: "example", action: "update", fields: ["config"] },
    ]);
    await reconcile(desired);
    expect((await db.select().from(plugins).where(eq(plugins.id, installed.id)))[0]?.status).toBe("upgrade_pending");
  }
  expect((await db.select().from(pluginConfig)
    .where(and(eq(pluginConfig.pluginId, installed.id), eq(pluginConfig.companyId, companyId))))[0]?.configJson)
    .toMatchObject({ nested });
  await db.update(plugins).set({ status: "installed" }).where(eq(plugins.id, installed.id));
  const resume = { ...base, plugins: { example: { pluginKey, enabled: true, config: { mode: "after-interruption" } } } };
  expect((await reconcile(resume, false)).differences).toEqual([
    { kind: "plugin", key: "example", action: "update", fields: ["enabled", "config"] },
  ]);
  await reconcile(resume);
  expect((await db.select().from(plugins).where(eq(plugins.id, installed.id)))[0]?.status).toBe("ready");
  expect((await reconcile(resume, false)).differences).toEqual([]);
});

it("persists the backup policy read by the backup worker without changing other general settings", async () => {
  const service = instanceSettingsService(db);
  const before = await service.getGeneral();
  const backupRetention = { dailyDays: 14, weeklyWeeks: 4, monthlyMonths: 6 } as const;
  const run = (apply: boolean) => reconcileDeployment(db, { version: 1, owner: "retention-fixture", companies: {} },
    { descriptor: { ...descriptor, backupRetention }, config, apply, singleOwner: false });
  expect((await run(false)).differences).toContainEqual({
    kind: "instance", key: descriptor.instance, action: "update", fields: ["backupRetention"],
  });
  expect(await service.getGeneral()).toEqual(before);
  await run(true);
  expect(await service.getGeneral()).toEqual({ ...before, backupRetention });
  expect((await run(false)).differences).toEqual([]);
});
