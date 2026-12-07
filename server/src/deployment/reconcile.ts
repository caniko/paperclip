import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, normalize } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import {
  type Db, deploymentResources, companies, projects, agents, routines,
  routineTriggers, agentApiKeys, boardApiKeys, companySecrets, companySecretVersions, companyMemberships,
  pluginManagedResources, builtInManagedResources,
  instanceSettings, projectWorkspaces, environments, budgetPolicies,
  companySkills, companySkillSourceEntries, pluginConfig, plugins,
} from "@paperclipai/db";
import { LOCAL_ENVIRONMENT_ADOPT, deploymentManifestSchema, type DeploymentManifest, type Environment } from "@paperclipai/shared";
import { writePaperclipSkillSyncPreference, readPaperclipSkillSyncPreference } from "@paperclipai/adapter-utils/server-utils";
import { assertNonSecretPluginConfig, MissingDeploymentPluginError, validateDeclaredPluginConfig } from "./plugin-config.js";
import { announceInstanceSettingsChange } from "../services/instance-settings-cache.js";
import type { createAgentLifecycleInTransaction } from "../services/agent-lifecycle.js";
import type { ActivityPublication } from "../types/activity-publication.js";
import { stableJson } from "../services/managed-resource-drift.js";
import { validateDeclaredAdapterConfig } from "./adapter-config.js";
import { validateCron } from "../services/cron.js";
import { bootstrapOperator } from "./bootstrap.js";
import { assertDeclaredAgentCredentialProvider, assertDeploymentIdentity, DeploymentPolicyError, isAtlasT3CodeAdmission, readCredential, type DeploymentDescriptor } from "./runtime.js";
import type { Config } from "../config.js";
import { verifyLocalEncryptedMaterials } from "../secrets/local-encrypted-provider.js";
import { mergeProjectWorkspaceRuntimeConfig } from "../services/project-workspace-runtime-config.js";

const tables = { company: companies, project: projects, workspace: projectWorkspaces, environment: environments, skill: companySkills, agent: agents, routine: routines, schedule: routineTriggers, secret: companySecrets, taskBridge: agentApiKeys, operatorKey: boardApiKeys };
type Kind = keyof typeof tables;
type Binding = typeof deploymentResources.$inferSelect;
type Fields = Record<string, unknown>;
type Spec = { kind: Kind; key: string; id: string; companyId: string | null; adopt?: string; enabled: boolean; fields: () => Fields; create: (fields: Fields) => Promise<string>; update: (fields: Fields) => Promise<unknown> };
export type DeploymentDifference = { kind: string; key: string; action: "create" | "adopt" | "update" | "disable" | "release"; fields: string[] };

/** The manifest owns only the fallback list and heartbeat policy inside application-managed runtime configuration. */
function withFallbacks({ fallbackEnvironmentIds, heartbeat, ...fields }: Fields, current: unknown = {}): Fields {
  if (fallbackEnvironmentIds === undefined && heartbeat === undefined) return fields;
  const existing = current && typeof current === "object" ? current as Fields : {};
  const currentHeartbeat = existing.heartbeat && typeof existing.heartbeat === "object" ? existing.heartbeat as Fields : {};
  return { ...fields, runtimeConfig: { ...existing,
    ...(heartbeat && typeof heartbeat === "object" ? { heartbeat: { ...currentHeartbeat, ...heartbeat as Fields } } : {}),
    ...(fallbackEnvironmentIds !== undefined ? { fallbackEnvironmentIds } : {}) } };
}

/** Values never appear in plans, including adapter URLs, paths and credentials. */
export function changedFields(before: Fields, after: Fields): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
    .filter((k) => stableJson(before[k]) !== stableJson(after[k]));
}

async function validateAdapters(manifest: DeploymentManifest, credentials: Record<string, string>) {
  for (const e of Object.values(manifest.environments)) {
    const { normalizeEnvironmentConfig } = await import("../services/environment-config.js");
    normalizeEnvironmentConfig({ driver: e.fields.driver, config: e.fields.config });
    if (e.credential && !credentials[e.credential]) throw new Error("Missing declared execution credential");
  }
  for (const r of Object.values(manifest.routines)) {
    if (validateCron(r.schedule.cronExpression)) throw new Error("Invalid declared routine schedule");
    try { new Intl.DateTimeFormat("en", { timeZone: r.schedule.timezone }); }
    catch { throw new Error("Invalid declared routine timezone"); }
  }
}

const maxSkillMarkdownBytes = 1024 * 1024;
async function loadSkillMarkdown(fields: DeploymentManifest["skills"][string]["fields"]) {
  try {
    let markdown = fields.markdown;
    if (markdown === undefined) {
      const path = fields.sourcePath!;
      if (!isAbsolute(path) || normalize(path) !== path || path.includes("\0")) throw new Error();
      const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > maxSkillMarkdownBytes) throw new Error();
        const bytes = Buffer.allocUnsafe(stat.size + 1);
        let length = 0;
        while (length < bytes.length) {
          const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (length !== stat.size) throw new Error();
        markdown = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
      } finally { await file.close(); }
    }
    if (!markdown.trim() || markdown.includes("\0") || Buffer.byteLength(markdown) > maxSkillMarkdownBytes) throw new Error();
    return markdown;
  } catch {
    throw new Error("Declared skill must contain nonempty UTF-8 markdown (at most 1 MiB) or point to a readable regular file with that content");
  }
}

export async function reconcileDeployment(db: Db, raw: unknown, options: {
  apply: boolean; descriptor: DeploymentDescriptor; config: Config; singleOwner: boolean;
  provisionBundledPlugins?: () => Promise<void>;
}) {
  let stage = "manifest";
  try {
  const parsed = deploymentManifestSchema.safeParse(raw);
  if (!parsed.success) throw new Error("Invalid deployment manifest or references");
  const m = parsed.data;
  assertDeclaredAgentCredentialProvider(m, options.config.secretsProvider);
  for (const plugin of Object.values(m.plugins)) {
    if (plugin.config) assertNonSecretPluginConfig(plugin.config);
  }
  const skillMarkdown = new Map<string, string>();
  for (const [key, skill] of Object.entries(m.skills)) skillMarkdown.set(key, await loadSkillMarkdown(skill.fields));
  stage = "credentials";
  const credentials = Object.fromEntries(Object.entries(options.descriptor.credentialFiles).map(([key, file]) => [key, readCredential(file)]));
  await validateAdapters(m, credentials);
  for (const b of Object.values(m.taskBridges)) {
    if (!credentials[b.credential] || credentials[b.credential].trim().length < 32) throw new Error("Task bridge requires a runtime token of at least 32 characters");
  }
  for (const k of Object.values(m.operatorKeys)) {
    if (!credentials[k.credential] || credentials[k.credential].trim().length < 32) throw new Error("Operator key requires a runtime token of at least 32 characters");
  }
  if (Object.keys(m.operatorKeys).length && !options.descriptor.bootstrap) throw new Error("Declared operator keys require an operator bootstrap identity");
  const workerAliases = new Set([
    ...Object.values(m.agents).flatMap((a) => Object.values(a.credentials)),
    ...Object.values(m.environments).flatMap((e) => e.credential ?? []),
    ...Object.values(m.taskBridges).map((b) => b.credential),
  ]);
  if (Object.values(m.operatorKeys).some((k) => workerAliases.has(k.credential))) {
    throw new Error("Operator key credentials cannot be shared with agents, environments or task bridges");
  }
  stage = "database-preflight";
  const bridgeTokens = Object.values(m.taskBridges).map((b) => credentials[b.credential].trimEnd());
  if (new Set(bridgeTokens).size !== bridgeTokens.length) throw new Error("Task bridge tokens must be unique; use a new runtime token");
  const keyTokens = [...bridgeTokens, ...Object.values(m.operatorKeys).map((k) => credentials[k.credential].trimEnd())];
  if (new Set(keyTokens).size !== keyTokens.length) throw new Error("Operator key tokens must be unique; use a new runtime token");
   const publications: ActivityPublication[] = [];
   const afterCommit: Array<() => Promise<void>> = [];
   const lifecycleAgents = new Set<string>();
   const budgetCompanies = new Set<string>();
   // Keep execution-service imports out of read-only commands, and outside the
   // transaction's advisory lock when apply does need them.
   const services = options.apply ? await import("./mutation-services.js") : undefined;
   if (options.apply && options.provisionBundledPlugins) {
     // Verify instance identity, single-owner ledger, and encryption key before
     // provisioning bundled plugins, then release the transaction so plugin DDL
     // migrations can run without starving a 1-connection pool or split migrationDb.
     await db.transaction(async (transaction) => {
       const tx = transaction as unknown as Db;
       await tx.execute(sql`set transaction read only`);
       await tx.execute(sql`select pg_advisory_xact_lock(1735289201)`);
       const [identity] = await tx.select().from(instanceSettings).where(eq(instanceSettings.singletonKey, "deployment"));
       assertDeploymentIdentity(identity?.general, options.descriptor.instance, options.singleOwner ? m.owner : undefined);
       stage = "encryption-check";
       const encrypted = await tx.select({ material: companySecretVersions.material }).from(companySecretVersions)
         .innerJoin(companySecrets, eq(companySecretVersions.secretId, companySecrets.id))
         .where(eq(companySecrets.provider, "local_encrypted"));
       const keyFile = options.descriptor.serverCredentials.encryption ?? options.config.secretsMasterKeyFilePath;
       if (encrypted.length || options.descriptor.serverCredentials.encryption || existsSync(keyFile)) {
         verifyLocalEncryptedMaterials(readCredential(keyFile), encrypted.map((v) => v.material));
       }
       stage = "operator-preflight";
       if (options.singleOwner) {
         const ledger = await tx.select({ owner: deploymentResources.owner }).from(deploymentResources);
         if (ledger.some((binding) => binding.owner !== m.owner)) {
           throw new DeploymentPolicyError("ownerMismatch");
         }
       }
     });
     await options.provisionBundledPlugins();
   }
   const result = await db.transaction(async (transaction) => {
    const tx = transaction as unknown as Db;
    if (!options.apply) await tx.execute(sql`set transaction read only`);
    await tx.execute(sql`select pg_advisory_xact_lock(1735289201)`);
    if (options.apply) await tx.execute(sql`select set_config('paperclip.deployment_apply', 'on', true)`);
    const [identity] = await tx.select().from(instanceSettings).where(eq(instanceSettings.singletonKey, "deployment"));
    assertDeploymentIdentity(identity?.general, options.descriptor.instance, options.singleOwner ? m.owner : undefined);
    stage = "encryption-check";
    // Validate historical and unmanaged local secrets too: the instance key is
    // shared, and a no-op declaration must not mask a broken restore/rotation.
    const encrypted = await tx.select({ material: companySecretVersions.material }).from(companySecretVersions)
      .innerJoin(companySecrets, eq(companySecretVersions.secretId, companySecrets.id))
      .where(eq(companySecrets.provider, "local_encrypted"));
    const keyFile = options.descriptor.serverCredentials.encryption ?? options.config.secretsMasterKeyFilePath;
    if (encrypted.length || options.descriptor.serverCredentials.encryption || existsSync(keyFile)) {
      verifyLocalEncryptedMaterials(readCredential(keyFile), encrypted.map((v) => v.material));
    }
    stage = "operator-preflight";
    const ledger = await tx.select().from(deploymentResources);
    if (options.singleOwner && ledger.some((binding) => binding.owner !== m.owner)) {
      throw new DeploymentPolicyError("ownerMismatch");
    }
    const owned = ledger.filter((b) => b.owner === m.owner);
    if (options.apply && (Object.keys(m.projectWorkspaces).length || owned.some((b) => b.kind === "workspace"))) {
      await tx.execute(sql`lock table project_workspaces in share row exclusive mode`);
    }
    const bindings = new Map(owned.map((b) => [`${b.kind}/${b.key}`, b]));
    const ids = new Map<string, string>();
    const getId = (kind: Kind, key: string, adopt?: string) => {
      const identity = `${kind}/${key}`;
      const id = ids.get(identity) ?? bindings.get(identity)?.resourceId ?? adopt ?? randomUUID();
      ids.set(identity, id); return id;
    };
    for (const [key, c] of Object.entries(m.companies)) getId("company", key, c.adopt);
    for (const [key, p] of Object.entries(m.projects)) getId("project", key, p.adopt);
    for (const [key, w] of Object.entries(m.projectWorkspaces)) getId("workspace", key, w.adopt);
    // The explicit sentinel adopts the singleton local environment once it exists.
    const [localEnvironment] = Object.values(m.environments).some((e) => e.adopt === LOCAL_ENVIRONMENT_ADOPT)
      ? await tx.select({ id: environments.id }).from(environments).where(eq(environments.driver, "local")).limit(1)
      : [];
    const environmentAdopt = (e: DeploymentManifest["environments"][string]) =>
      e.adopt === LOCAL_ENVIRONMENT_ADOPT ? localEnvironment?.id : e.adopt;
    for (const [key, e] of Object.entries(m.environments)) getId("environment", key, environmentAdopt(e));
    for (const [key, a] of Object.entries(m.agents)) getId("agent", key, a.adopt);
    const admissions = new Map(options.descriptor.atlasExecutionPolicy?.admissions.map(a => [a.agentId, a]));
    const pinnedSshEnvironmentIds = new Set([...admissions.values()]
      .filter(admission => !isAtlasT3CodeAdmission(admission)).map(admission => admission.environmentId));
    for (const [key, environment] of Object.entries(m.environments)) {
      if (!pinnedSshEnvironmentIds.delete(getId("environment", key))) continue;
      if (environment.fields.driver === "ssh" && environment.fields.config.useHostAuth === false) {
        throw new DeploymentPolicyError("pinnedAtlasHostAuth");
      }
    }
    for (const id of pinnedSshEnvironmentIds) {
      const [environment] = await tx.select({ config: environments.config }).from(environments).where(eq(environments.id, id));
      if (environment?.config.useHostAuth === false) throw new DeploymentPolicyError("pinnedAtlasHostAuth");
    }
    for (const [key, a] of Object.entries(m.agents)) {
      const admission = admissions.get(getId("agent", key));
      // The pinned adapters do not consume controller-managed skills on
      // their constrained lane (including OpenCode's pinned argv).
      if (admission && a.skills !== undefined) throw new DeploymentPolicyError("pinnedAtlasSkills");
      validateDeclaredAdapterConfig(a.fields.adapterType, a.fields.adapterConfig, a.credentials, {
        atlasGemini: admission?.adapterType === "gemini_local",
      });
      for (const credential of Object.values(a.credentials)) {
        if (!credentials[credential]) throw new Error("Missing declared worker credential");
      }
    }
    const actorId = await bootstrapOperator(tx, options.config, options.descriptor.bootstrap, false);
    if (Object.keys(m.routines).length && !actorId && !options.descriptor.bootstrap) throw new Error("Declared routines require an operator bootstrap identity");
     stage = "resource-preflight";
     const actor = { userId: actorId };
     // Mutator closures run only in the apply branch guarded by services below.
     const companySvc = services?.companyService(tx, {}, { db, afterCommit, publications }), projectSvc = services?.projectService(tx), agentSvc = services?.agentService(tx), routineSvc = services?.routineService(tx), secrets = services?.secretService(tx);
    const agentLifecycle = services?.createAgentLifecycleInTransaction(tx, publications);
    const specs: Spec[] = [];
    const add = (spec: Omit<Spec, "id">) => specs.push({ ...spec, id: getId(spec.kind, spec.key, spec.adopt) });
    for (const [key, c] of Object.entries(m.companies).sort()) {
      add({ kind: "company", key, adopt: c.adopt, companyId: null, enabled: true, fields: () => c.fields,
        create: async (f) => {
          const { budgetMonthlyCents, ...rest } = { ...c.fields, ...f };
          const created = await companySvc!.create({ ...rest, id: getId("company", key), defaultResponsibleUserId: actor.userId }, { provisionBundledAgents: false });
          if (budgetMonthlyCents) await companySvc!.update(created.id, { budgetMonthlyCents });
          return created.id;
        },
        update: (f) => companySvc!.update(getId("company", key), f) });
    }
    for (const [key, p] of Object.entries(m.projects).sort()) {
      const companyId = getId("company", p.company);
      add({ kind: "project", key, adopt: p.adopt, companyId, enabled: true, fields: () => ({ ...p.fields, companyId }),
        create: async () => (await projectSvc!.create(companyId, { ...p.fields, id: getId("project", key) })).id,
        update: (f) => projectSvc!.update(getId("project", key), f) });
    }
    const skillKeys = new Map<string, string>();
    for (const [key, s] of Object.entries(m.skills).sort()) {
      const companyId = getId("company", s.company);
      const id = getId("skill", key, s.adopt);
      const { key: slug, name, description, metadata } = s.fields;
      const [current] = s.adopt || bindings.has(`skill/${key}`)
        ? await tx.select().from(companySkills).where(eq(companySkills.id, id)) : [];
      if (current && (current.companyId !== companyId || current.slug !== slug)) {
        throw new Error("A managed or adopted skill must retain its company and slug");
      }
      if (current) {
        const [attached] = await tx.select({ sourceId: companySkillSourceEntries.sourceId })
          .from(companySkillSourceEntries).where(and(eq(companySkillSourceEntries.companyId, companyId),
            eq(companySkillSourceEntries.skillId, id))).limit(1);
        if (attached) throw new DeploymentPolicyError("attachedSkill");
        if (current.sourceType === "local_path") throw new DeploymentPolicyError("diskBackedSkill");
        if (current.sourceType !== "managed") {
          throw new DeploymentPolicyError("attachedSkill");
        }
      }
      const skillKey = current?.key ?? `company/${companyId}/${slug}`;
      const [collision] = await tx.select({ id: companySkills.id }).from(companySkills)
        .where(and(eq(companySkills.companyId, companyId), eq(companySkills.slug, slug), sql`${companySkills.id} <> ${id}`)).limit(1);
      if (collision) throw new Error("Existing skill with this slug requires explicit adoption");
      skillKeys.set(key, skillKey);
      const markdown = skillMarkdown.get(key)!;
      const markdownHash = createHash("sha256").update(markdown).digest("hex");
      const values = { companyId, key: skillKey, slug, name, markdown,
        ...(description !== undefined ? { description } : {}), ...(metadata !== undefined ? { metadata } : {}) };
      const publish = async () => {
        const content = services!.managedSkillContent(tx, db);
        const previous = current?.currentVersionId
          ? (await content.read(companyId, id, current.currentVersionId)).files
          : [];
        if (current && !current.currentVersionId && current.fileInventory.some(file => file.path !== "SKILL.md")) {
          throw new Error("Publish an existing skill package version before adopting it");
        }
        const files = [...previous.filter(file => file.path !== "SKILL.md"), { path: "SKILL.md", kind: "skill" as const, content: markdown }];
        // The manifest is the durable source. Publish an inline native version in the same transaction,
        // including when the company was just created and is not visible to package-storage connections.
        const candidate = content.prepareInline(files);
        const patch = { ...values, fileInventory: files.map(({ path, kind }) => ({ path, kind })) };
        const actor = { type: "system" as const };
        const publication = { label: "Declarative deployment" };
        if (current) await content.publish(current, candidate, patch, actor, publication);
        else await content.create({ ...patch, id, sourceType: "managed" }, candidate, actor, publication);
        return id;
      };
      add({ kind: "skill", key, adopt: s.adopt, companyId, enabled: true,
        fields: () => ({ key: skillKey, slug, name, description, metadata, markdownHash }),
        create: publish, update: publish });
    }
    for (const [key, e] of Object.entries(m.environments).sort()) {
      const { collectEnvironmentSecretRefs, normalizeEnvironmentConfig } = await import("../services/environment-config.js");
      // Environments are instance-level: no company owns them.
      const svc = services?.environmentService(tx);
      if (e.fields.driver === "local") {
        const config = e.fields.config;
        const fields = () => ({ config: normalizeEnvironmentConfig({ driver: "local", config }) });
        add({ kind: "environment", key, adopt: environmentAdopt(e), companyId: null, enabled: true, fields,
          create: async (f) => {
            const { id } = await svc!.ensureLocalEnvironment();
            if (!await svc!.update(id, f)) throw new Error("Managed environment is missing; explicit recovery is required");
            return id;
          },
          update: async (f) => {
            if (!await svc!.update(getId("environment", key), f)) throw new Error("Managed environment is missing; explicit recovery is required");
          } });
        continue;
      }
      // The private key stays in the instance credential file; only its name is stored.
      const ssh = e.fields;
      const fields = () => ({ ...ssh, status: "active" as const, envVars: {}, config: normalizeEnvironmentConfig({ driver: "ssh", config: {
        ...ssh.config, privateKeyCredential: e.credential!,
      } }) });
      const syncRefs = async (environment: Environment) => {
        await secrets!.replaceSecretRefsForInstanceTarget({ targetType: "environment", targetId: environment.id },
          await collectEnvironmentSecretRefs({ db: tx, environment }));
        return environment.id;
      };
      add({ kind: "environment", key, adopt: e.adopt, companyId: null, enabled: true, fields,
        create: async () => syncRefs(await svc!.create(fields())),
        update: async () => {
          const updated = await svc!.update(getId("environment", key), fields());
          if (!updated) throw new Error("Managed environment is missing; explicit recovery is required");
          await syncRefs(updated);
        } });
    }
    const workspaceEntries = Object.entries(m.projectWorkspaces).sort(([a, x], [b, y]) =>
      Number(y.fields.isPrimary) - Number(x.fields.isPrimary) || a.localeCompare(b));
    for (const [key, w] of workspaceEntries) {
      const companyId = getId("company", m.projects[w.project].company);
      const projectId = getId("project", w.project);
      const { runtimeConfig, ...nativeFields } = w.fields;
      const fields = {
        ...nativeFields,
        sourceType: nativeFields.sourceType ?? (nativeFields.repoUrl ? "git_repo" : "local_path"),
        ...(runtimeConfig !== undefined ? { metadata: mergeProjectWorkspaceRuntimeConfig(nativeFields.metadata ?? null, runtimeConfig) } : {}),
        companyId, projectId,
      };
      add({ kind: "workspace", key, adopt: w.adopt, companyId, enabled: true, fields: () => fields,
        create: async () => {
          const created = await projectSvc!.createWorkspace(projectId, fields);
          if (!created) throw new Error("Declared workspace could not be created");
          return created.id;
        },
        update: async () => {
          if (!await projectSvc!.updateWorkspace(projectId, getId("workspace", key), fields)) throw new Error("Declared workspace could not be updated");
        } });
    }
    const agentKeys: string[] = [];
    const visit = (key: string) => { if (agentKeys.includes(key)) return; const parent = m.agents[key].reportsTo; if (parent) visit(parent); agentKeys.push(key); };
    Object.keys(m.agents).sort().forEach(visit);
    for (const key of agentKeys) {
      const a = m.agents[key], companyId = getId("company", a.company);
      const desiredSkills = a.skills?.map((key) => skillKeys.get(key)!);
      const [current] = a.adopt || bindings.has(`agent/${key}`)
        ? await tx.select({ adapterConfig: agents.adapterConfig }).from(agents).where(eq(agents.id, getId("agent", key)))
        : [];
      const skillSync = (adapterConfig: Fields) => {
        const preference = current?.adapterConfig?.paperclipSkillSync;
        if (preference !== undefined) adapterConfig.paperclipSkillSync = preference;
        return desiredSkills === undefined ? adapterConfig : writePaperclipSkillSyncPreference(adapterConfig, desiredSkills);
      };
      for (const [field, credential] of Object.entries(a.credentials).sort()) {
        const secretKey = `${key}.${field}`;
        const value = credentials[credential];
        const digest = createHash("sha256").update(value).digest("hex");
        add({ kind: "secret", key: secretKey, companyId, enabled: true, fields: () => ({ digest }),
          create: async () => (await secrets!.create(companyId, { name: `deployment.${m.owner}.${secretKey}`, provider: "local_encrypted", value })).id,
          update: () => secrets!.rotate(getId("secret", secretKey), { value }) });
      }
      const fields = () => {
        const { runtimeConfig, ...declared } = a.fields;
        const adapterConfig = { ...declared.adapterConfig };
        for (const field of Object.keys(a.credentials)) {
          const ref = { type: "secret_ref", secretId: getId("secret", `${key}.${field}`), version: "latest" };
          if (field.startsWith("env.")) adapterConfig.env = { ...(adapterConfig.env as Fields ?? {}), [field.slice(4)]: ref };
          else adapterConfig[field] = ref;
        }
        return { ...declared, adapterConfig, reportsTo: a.reportsTo ? getId("agent", a.reportsTo) : null, companyId,
          ...(runtimeConfig?.heartbeat !== undefined ? { heartbeat: runtimeConfig.heartbeat } : {}),
          ...(desiredSkills !== undefined ? { skills: desiredSkills } : {}),
          ...(a.environment !== undefined ? { defaultEnvironmentId: a.environment ? getId("environment", a.environment) : null } : {}),
          ...(a.overflowEnvironments !== undefined ? { fallbackEnvironmentIds: a.overflowEnvironments.map((k) => getId("environment", k)) } : {}) };
      };
      add({ kind: "agent", key, adopt: a.adopt, companyId, enabled: a.enabled, fields,
        create: async (f) => {
          const { skills: _skills, ...configuration } = f;
          const { budgetMonthlyCents, adapterConfig, ...rest } = { ...a.fields, ...withFallbacks(configuration) };
          const created = await agentLifecycle!.requestHire(companyId, { ...rest, adapterConfig: skillSync(adapterConfig as Fields), id: getId("agent", key), status: a.enabled ? "idle" : "paused", ...(a.enabled ? {} : { pauseReason: "deployment" }) }, { runnerResolved: true, responsibleUserId: actor.userId, createdByUserId: actor.userId });
          if (budgetMonthlyCents) await agentLifecycle!.updateConfiguration(created.id, { budgetMonthlyCents });
          return created.id;
        },
        update: async (f) => {
          const { companyId: _companyId, skills: _skills, adapterConfig, ...configuration } = f;
          if (adapterConfig !== undefined) configuration.adapterConfig = skillSync(adapterConfig as Fields);
          const [current] = configuration.fallbackEnvironmentIds === undefined && configuration.heartbeat === undefined ? []
            : await tx.select({ runtimeConfig: agents.runtimeConfig }).from(agents).where(eq(agents.id, getId("agent", key)));
          return agentLifecycle!.updateConfiguration(getId("agent", key), withFallbacks(configuration, current?.runtimeConfig));
        } });
    }
    for (const [key, r] of Object.entries(m.routines).sort()) {
      const companyId = getId("company", r.company);
      const { adopt: scheduleAdopt, enabled: declaredTriggerEnabled, ...schedule } = r.schedule;
      const triggerEnabled = declaredTriggerEnabled ?? r.enabled;
      const scheduleBinding = bindings.get(`schedule/${key}`);
      const routineBinding = bindings.get(`routine/${key}`);
      const ownTriggerEnabled = declaredTriggerEnabled !== undefined || !r.enabled
        || (scheduleBinding !== undefined && scheduleBinding.enabled !== triggerEnabled);
      const changeRoutineStatus = (routineBinding?.enabled ?? true) !== r.enabled;
      const fields = () => ({ ...r.fields, projectId: getId("project", r.project), assigneeAgentId: getId("agent", r.agent), companyId });
      add({ kind: "routine", key, adopt: r.adopt, companyId, enabled: r.enabled, fields,
        create: async () => (await routineSvc!.create(companyId, { ...r.fields, projectId: getId("project", r.project), assigneeAgentId: getId("agent", r.agent), status: r.enabled ? "active" : "paused", variables: [] }, actor)).id,
        update: (f) => routineSvc!.update(getId("routine", key), {
          ...f, ...(changeRoutineStatus
            ? { status: r.enabled ? "active" : "paused" } : {}),
        }, actor) });
      add({ kind: "schedule", key, adopt: scheduleAdopt, companyId, enabled: triggerEnabled,
        fields: () => ({ ...schedule, routineId: getId("routine", key),
          ...(declaredTriggerEnabled !== undefined ? { enabled: declaredTriggerEnabled } : {}) }),
        create: async () => (await routineSvc!.createTrigger(getId("routine", key), { ...schedule, enabled: triggerEnabled }, actor)).trigger.id,
        // Legacy manifests allowed operators to turn triggers off independently. Only
        // an explicit setting or a change to the inherited enablement owns that switch.
        update: () => routineSvc!.updateTrigger(getId("schedule", key), {
          ...schedule,
          ...(ownTriggerEnabled ? { enabled: triggerEnabled } : {}),
        }, actor) });
    }
    for (const [key, b] of Object.entries(m.taskBridges).sort()) {
      const companyId = getId("company", m.agents[b.agent].company);
      const token = credentials[b.credential].trimEnd();
      const scope = { kind: "task_bridge" as const, projectId: getId("project", b.project), allowedAssigneeAgentIds: b.allowedAssignees.map((a) => getId("agent", a)).sort() };
      add({ kind: "taskBridge", key, companyId, enabled: true,
        fields: () => ({ agentId: getId("agent", b.agent), scopeConfig: scope, keyHash: createHash("sha256").update(token).digest("hex") }),
        create: async () => (await agentSvc!.createApiKey(getId("agent", b.agent), `deployment.${m.owner}.${key}`, scope, { responsibleUserId: actor.userId, token })).id,
        update: async () => { throw new Error("Task bridge rotation requires a new declaration key and removal of the old key"); } });
    }
    const auditCompanies = [...new Set([...Object.keys(m.companies).map((c) => getId("company", c)),
      ...owned.filter((b) => b.kind === "company").map((b) => b.resourceId)])];
    if (Object.keys(m.operatorKeys).length && !auditCompanies.length) throw new Error("Operator keys require a declared company for audit records");
    for (const [key, k] of Object.entries(m.operatorKeys).sort()) {
      const token = credentials[k.credential].trimEnd();
      add({ kind: "operatorKey", key, companyId: null, enabled: true,
        fields: () => ({ keyHash: createHash("sha256").update(token).digest("hex") }),
        create: async () => (await services!.boardAuthService(tx).createNamedBoardApiKey({ userId: actor.userId!, name: `deployment.${m.owner}.${key}`, expiresAt: null, token })).id,
        update: async () => { throw new Error("Operator key rotation requires a new declaration key and removal of the old key"); } });
    }
    const differences: DeploymentDifference[] = [];
    if (!identity) differences.push({ kind: "instance", key: options.descriptor.instance, action: "create", fields: ["instance"] });
    else if (options.singleOwner && !identity.general.owner) {
      differences.push({ kind: "instance", key: options.descriptor.instance, action: "update", fields: ["owner"] });
    }
    const backupRetention = options.descriptor.backupRetention;
    const changeBackupRetention = backupRetention !== undefined && (await tx
      .select({ general: instanceSettings.general }).from(instanceSettings).where(eq(instanceSettings.singletonKey, "default"))
      .then(([row]) => stableJson(row?.general.backupRetention) !== stableJson(backupRetention)));
    if (changeBackupRetention) {
      differences.push({ kind: "instance", key: options.descriptor.instance, action: "update", fields: ["backupRetention"] });
    }
    const applyPlugins: Array<() => Promise<void>> = [];
    for (const [key, declaration] of Object.entries(m.plugins).sort()) {
      const query = tx.select({ id: plugins.id, status: plugins.status, manifest: plugins.manifestJson })
        .from(plugins).where(eq(plugins.pluginKey, declaration.pluginKey));
      const [installed] = await (options.apply ? query.for("update") : query);
      if (!installed || installed.status === "uninstalled") throw new MissingDeploymentPluginError(declaration.pluginKey);
      const { enabled, config } = declaration;
      const transition = enabled === false && (installed.status === "ready" || installed.status === "error") ? "disable"
        : enabled === true && (installed.status === "installed" || installed.status === "disabled" || installed.status === "error") ? "load"
        : undefined;
      const changed = transition ? ["enabled"] : [];
      const configCompanies: string[] = [];
      if (config !== undefined) {
        const query = tx.select({ companyId: pluginConfig.companyId, config: pluginConfig.configJson })
          .from(pluginConfig).where(eq(pluginConfig.pluginId, installed.id));
        const existing = new Map((await (options.apply ? query.for("update") : query)).map(row => [row.companyId, row.config]));
        for (const company of Object.keys(m.companies)) {
          const id = getId("company", company);
          const current = existing.get(id);
          validateDeclaredPluginConfig(config, installed.manifest.instanceConfigSchema, current);
          if (!current || Object.entries(config).some(([field, value]) => stableJson(current[field]) !== stableJson(value))) {
            configCompanies.push(id);
          }
        }
        if (configCompanies.length) changed.push("config");
      }
      if (!changed.length) continue;
      differences.push({ kind: "plugin", key, action: "update", fields: changed });
      applyPlugins.push(async () => {
        const registry = services!.pluginRegistryService(tx);
        for (const companyId of configCompanies) {
          await registry.patchConfig(installed.id, companyId, { companyId, configJson: config! });
        }
        if (transition) await services!.pluginLifecycleManager(tx)[transition](installed.id);
      });
    }
    const actions = new Map<Spec, DeploymentDifference>();
    const claimed = new Set<string>();
    for (const spec of specs) {
      const resource = `${spec.kind}/${spec.id}`;
      if (claimed.has(resource)) throw new Error("Duplicate resource ownership in deployment manifest");
      claimed.add(resource);
      const binding = bindings.get(`${spec.kind}/${spec.key}`);
      if (spec.adopt && binding && spec.adopt !== binding.resourceId) throw new Error("Adoption cannot change a managed identity");
      // Environments became instance-level; an existing company-bound binding is migrated in place below.
      if (binding && spec.kind !== "environment" && binding.companyId !== spec.companyId) throw new Error("Moving managed resources between companies is unsupported");
      if (binding && !binding.enabled && ["taskBridge", "operatorKey", "secret"].includes(spec.kind)) throw new Error("Removed credentials require a new declaration key");
      if (ledger.some((b) => b.kind === spec.kind && b.resourceId === spec.id && (b.owner !== m.owner || b.key !== spec.key))) throw new Error("Resource ownership conflict");
      const table = tables[spec.kind];
      const existing = await tx.select({ id: table.id }).from(table).where(eq(table.id, spec.id));
      if ((binding || spec.adopt) && !existing.length) throw new Error("Managed or adopted resource is missing; explicit recovery is required");
      if (spec.kind === "environment" && binding) {
        const before = binding.fields.config as Fields, after = spec.fields().config as Fields;
        if (["host", "port", "username", "remoteWorkspacePath", "workspaceRealizationMode", "filesystemOwnership"]
          .some(field => stableJson(before[field]) !== stableJson(after[field]))) {
          throw new Error("Environment placement changes require an explicit ownership handoff");
        }
      }
      if (spec.kind === "workspace") {
        const projectId = spec.fields().projectId as string;
        const siblings = await tx.select().from(projectWorkspaces).where(eq(projectWorkspaces.projectId, projectId));
        if (existing.length) {
          const [workspace] = await tx.select().from(projectWorkspaces).where(eq(projectWorkspaces.id, spec.id));
          if (workspace.projectId !== projectId || workspace.companyId !== spec.companyId) throw new Error("Workspace belongs to a different project or company");
        } else if (siblings.some((workspace) =>
          (spec.fields().name && workspace.name === String(spec.fields().name).trim()) ||
          (spec.fields().remoteWorkspaceRef && workspace.remoteWorkspaceRef === spec.fields().remoteWorkspaceRef
            && workspace.remoteProvider === (spec.fields().remoteProvider ?? null)))) {
          throw new Error("Existing workspace requires explicit adoption");
        }
        if (spec.fields().isPrimary && siblings.some((workspace) => workspace.isPrimary && workspace.id !== spec.id
          && !specs.some((other) => other.kind === "workspace" && other.id === workspace.id && other.fields().projectId === projectId))) {
          throw new Error("Existing primary workspace requires explicit adoption before changing primary selection");
        }
      }
      if (!binding && !spec.adopt && existing.length) throw new Error("Existing unmanaged resource requires explicit adoption");
      if (spec.adopt) {
        for (const registry of [pluginManagedResources, builtInManagedResources]) {
          const owners = await tx.select({ id: registry.id }).from(registry).where(eq(registry.resourceId, spec.id));
          if (owners.length) throw new Error("Adoption conflicts with an existing managed resource owner");
        }
      }
      if (!binding && !spec.adopt && ["company", "project", "agent", "routine", "environment"].includes(spec.kind)
        && !(spec.kind === "environment" && spec.fields().name === undefined)) {
        const fields = spec.fields();
        const label = spec.kind === "routine" ? "title" : "name";
        const matches = await tx.execute(sql`select id from ${table} where ${sql.identifier(label)} = ${fields[label] as string}
          ${spec.companyId && spec.kind !== "environment" ? sql`and company_id = ${spec.companyId}` : sql``} limit 1`);
        if (matches.length) throw new Error("Existing resource with this name requires explicit adoption");
      }
      if (spec.kind === "taskBridge" && !binding) {
        const matches = await tx.select({ id: agentApiKeys.id }).from(agentApiKeys).where(eq(agentApiKeys.keyHash, spec.fields().keyHash as string));
        if (matches.length) throw new Error("Task bridge tokens must be unique; use a new runtime token");
      }
      if (spec.kind === "operatorKey" && !binding) {
        const matches = await tx.select({ id: boardApiKeys.id }).from(boardApiKeys).where(eq(boardApiKeys.keyHash, spec.fields().keyHash as string));
        if (matches.length) throw new Error("Operator key tokens must be unique; use a new runtime token");
      }
      if (spec.adopt && spec.companyId && spec.kind !== "environment") {
        const rows = await tx.execute(sql`select company_id from ${table} where id = ${spec.id}`);
        if (rows[0]?.company_id !== spec.companyId) throw new Error("Adopted resource belongs to a different company");
      }
      if (spec.kind === "schedule") {
        const routineId = spec.fields().routineId as string;
        if (existing.length) {
          const [trigger] = await tx.select({ routineId: routineTriggers.routineId, kind: routineTriggers.kind, archived: routineTriggers.archived })
            .from(routineTriggers).where(eq(routineTriggers.id, spec.id));
          if (!trigger || trigger.routineId !== routineId || trigger.kind !== "schedule") {
            throw new Error("Adopted schedule must belong to the declared routine");
          }
          if (trigger.archived) throw new DeploymentPolicyError("archivedSchedule");
        }
        if (!binding) {
          const active = await tx.select({ id: routineTriggers.id }).from(routineTriggers).where(and(
            eq(routineTriggers.routineId, routineId), eq(routineTriggers.kind, "schedule"),
            eq(routineTriggers.enabled, true), eq(routineTriggers.archived, false),
          ));
          if (active.some((trigger) => trigger.id !== (spec.adopt ?? ""))) {
            throw new Error("Existing active schedule requires explicit adoption before declaring this routine");
          }
        }
      }
      const declared = spec.fields();
      const changed = changedFields(binding?.fields ?? {}, declared);
      if (binding && spec.kind === "agent" && declared.skills !== undefined && !changed.includes("skills")) {
        const [live] = await tx.select({ adapterConfig: agents.adapterConfig }).from(agents).where(eq(agents.id, spec.id));
        if (stableJson(readPaperclipSkillSyncPreference(live.adapterConfig).desiredSkillEntries)
          !== stableJson((declared.skills as string[]).map(key => ({ key, versionId: null })))) changed.push("skills");
      }
      if (spec.kind === "skill" && binding && existing.length) {
        const [live] = await tx.select({ name: companySkills.name, description: companySkills.description,
          metadata: companySkills.metadata, markdown: companySkills.markdown, currentVersionId: companySkills.currentVersionId })
          .from(companySkills).where(eq(companySkills.id, spec.id));
        if (!live.currentVersionId || createHash("sha256").update(live.markdown).digest("hex") !== declared.markdownHash) {
          if (!changed.includes("markdownHash")) changed.push("markdownHash");
        }
        for (const field of ["name", "description", "metadata"] as const) {
          if (declared[field] !== undefined && stableJson(live[field]) !== stableJson(declared[field]) && !changed.includes(field)) changed.push(field);
        }
      }
      // A declared heartbeat owns only its keys; live application-managed keys never cause drift.
      if (spec.kind === "agent" && declared.heartbeat && !changed.includes("heartbeat") && !changed.includes("runtimeConfig")) {
        const heartbeat = declared.heartbeat;
        if (heartbeat && typeof heartbeat === "object") {
          const [live] = await tx.select({ runtimeConfig: agents.runtimeConfig }).from(agents).where(eq(agents.id, spec.id));
          const liveHeartbeat = live?.runtimeConfig && typeof live.runtimeConfig === "object"
            ? (live.runtimeConfig as Fields).heartbeat : undefined;
          const actual = liveHeartbeat && typeof liveHeartbeat === "object" ? liveHeartbeat as Fields : {};
          if (Object.entries(heartbeat as Fields).some(([field, value]) => stableJson(value) !== stableJson(actual[field]))) {
            changed.push("runtimeConfig");
          }
        }
      }
      if (binding && (spec.kind === "taskBridge" || spec.kind === "operatorKey") && changed.length) throw new Error("Task bridge rotation requires a new declaration key and removal of the old key");
      if (!binding || changed.length || binding.enabled !== spec.enabled || binding.companyId !== spec.companyId) {
        const action: DeploymentDifference = { kind: spec.kind, key: spec.key, action: !binding ? (spec.adopt ? "adopt" : "create") : "update", fields: changed };
        actions.set(spec, action); differences.push(action);
      }
    }
    const removed = owned.filter((b) => (b.enabled || b.kind === "skill") && !specs.some((s) => s.kind === b.kind && s.key === b.key));
    // A company dropped from the manifest releases everything bound inside it: the resources are
    // disabled as before, then unbound so the operator can delete the company (the ownership
    // guard rejects deleting any resource that still has a ledger row).
    const releasedCompanies = new Set(removed.filter((b) => b.kind === "company").map((b) => b.resourceId));
    const released = (b: (typeof removed)[number]) => b.kind === "company" || (b.companyId !== null && releasedCompanies.has(b.companyId));
    // Already-disabled bindings inside a released company must be unbound too, or their ledger rows keep blocking its deletion.
    const releasedDisabled = owned.filter((b) => !b.enabled && b.kind !== "skill" && b.companyId !== null && releasedCompanies.has(b.companyId) && !specs.some((s) => s.kind === b.kind && s.key === b.key));
    if (removed.some((b) => b.kind === "environment")) throw new Error("Environment removal requires an explicit ownership handoff; retain the declaration to preserve execution references");
    if (removed.some((b) => b.kind === "workspace" && !released(b))) throw new Error("Workspace removal requires an explicit ownership handoff; retain the declaration to preserve execution references");
    for (const b of removed) differences.push({ kind: b.kind, key: b.key, action: b.kind === "skill" ? "release" : "disable", fields: [] });
    if (options.descriptor.bootstrap && !actorId) differences.unshift({ kind: "operator", key: "bootstrap", action: "create", fields: [] });
    if (services) {
      stage = "operator-apply";
      if (!identity) await tx.insert(instanceSettings).values({ singletonKey: "deployment", general: {
        instance: options.descriptor.instance, ...(options.singleOwner ? { owner: m.owner } : {}),
      } });
      else if (options.singleOwner && !identity.general.owner) {
        await tx.update(instanceSettings).set({ general: { ...identity.general, owner: m.owner } })
          .where(eq(instanceSettings.id, identity.id));
      }
      if (changeBackupRetention) {
        const general = { backupRetention };
        await tx.insert(instanceSettings).values({ singletonKey: "default", general }).onConflictDoUpdate({
          target: instanceSettings.singletonKey,
          set: { general: sql`${instanceSettings.general} || ${JSON.stringify(general)}::jsonb`, updatedAt: new Date() },
        });
        afterCommit.push(() => announceInstanceSettingsChange(db));
      }
      actor.userId = await bootstrapOperator(tx, options.config, options.descriptor.bootstrap, true);
      stage = "resource-apply";
      for (const spec of specs) {
        if (!actions.has(spec)) continue;
        const fields = spec.fields();
        const binding = bindings.get(`${spec.kind}/${spec.key}`);
        if (!binding && !spec.adopt) {
          spec.id = await spec.create(fields); ids.set(`${spec.kind}/${spec.key}`, spec.id);
        } else {
          const updateFields = { ...fields };
          // Native budget setters reconcile pause state even for an unchanged
          // limit. An enablement or unrelated edit must not reapply that limit.
          // Keep the full declaration in the ledger so ownership is preserved.
          if (binding && (spec.kind === "agent" || spec.kind === "company")
            && !actions.get(spec)!.fields.includes("budgetMonthlyCents")) {
            delete updateFields.budgetMonthlyCents;
          }
          if (spec.kind === "agent" && !actions.get(spec)!.fields.some(field => field === "adapterConfig" || field === "skills")) {
            delete updateFields.adapterConfig;
          }
          await spec.update(updateFields);
        }
        if (spec.kind === "agent") lifecycleAgents.add(spec.id);
        if ((spec.kind === "agent" || spec.kind === "company") && "budgetMonthlyCents" in fields &&
            actions.get(spec)!.fields.includes("budgetMonthlyCents")) {
          budgetCompanies.add(spec.companyId ?? spec.id);
          await tx.update(budgetPolicies).set({ hardStopEnabled: true, isActive: Number(fields.budgetMonthlyCents) > 0, enforcementVersion: sql`${budgetPolicies.enforcementVersion} + 1` })
            .where(and(eq(budgetPolicies.scopeType, spec.kind), eq(budgetPolicies.scopeId, spec.id),
              eq(budgetPolicies.metric, "billed_cents"), eq(budgetPolicies.windowKind, "calendar_month_utc")));
        }
        if (!spec.enabled && spec.kind !== "routine" && spec.kind !== "schedule") await disableResource(tx, spec.kind, spec.id, agentLifecycle!);
        const next = { owner: m.owner, kind: spec.kind, key: spec.key, resourceId: spec.id, companyId: spec.companyId, fields: spec.fields(), enabled: spec.enabled };
        await tx.insert(deploymentResources).values(next).onConflictDoUpdate({ target: [deploymentResources.owner, deploymentResources.kind, deploymentResources.key], set: next });
        const companyId = spec.companyId ?? spec.id;
        if (spec.kind === "company" && actor.userId && !binding) {
          await tx.insert(companyMemberships).values({ companyId, principalType: "user", principalId: actor.userId, status: "active", membershipRole: "owner" }).onConflictDoNothing();
        }
        for (const auditCompanyId of (spec.kind === "operatorKey" || spec.kind === "environment") ? auditCompanies : [companyId]) await services!.logActivity(tx, { companyId: auditCompanyId, actorType: "system", actorId: `deployment:${m.owner}`, action: "deployment.reconciled", entityType: spec.kind, entityId: spec.id, details: { key: spec.key, fields: actions.get(spec)!.fields } }, publications);
      }
      for (const apply of applyPlugins) await apply();
      for (const binding of removed) {
        if (binding.kind === "secret" && /^environment-.+\.privateKey$/.test(binding.key)) {
          // Superseded by the instance credential file: delete the company-held copy once no environment references it.
          const [ref] = await tx.select({ id: environments.id }).from(environments)
            .where(sql`${environments.config}->'privateKeySecretRef'->>'secretId' = ${binding.resourceId}`).limit(1);
          if (!ref) {
            await tx.delete(deploymentResources).where(and(eq(deploymentResources.owner, m.owner), eq(deploymentResources.kind, binding.kind), eq(deploymentResources.key, binding.key)));
            await secrets!.remove(binding.resourceId);
            continue;
          }
        }
        if (binding.kind === "agent") lifecycleAgents.add(binding.resourceId);
        if (binding.kind === "routine") await routineSvc!.update(binding.resourceId, { status: "paused" }, actor);
        else if (binding.kind === "schedule") await routineSvc!.updateTrigger(binding.resourceId, { enabled: false }, actor);
        else await disableResource(tx, binding.kind as Kind, binding.resourceId, agentLifecycle!);
        const ledgerRow = and(eq(deploymentResources.owner, m.owner), eq(deploymentResources.kind, binding.kind), eq(deploymentResources.key, binding.key));
        if (binding.kind === "skill" || released(binding)) await tx.delete(deploymentResources).where(ledgerRow);
        else await tx.update(deploymentResources).set({ enabled: false }).where(ledgerRow);
        for (const auditCompanyId of (binding.kind === "operatorKey" || binding.kind === "environment") ? auditCompanies : [binding.companyId ?? binding.resourceId]) await services!.logActivity(tx, { companyId: auditCompanyId, actorType: "system", actorId: `deployment:${m.owner}`, action: binding.kind === "skill" ? "deployment.released" : "deployment.disabled", entityType: binding.kind, entityId: binding.resourceId, details: { key: binding.key } }, publications);
      }
      for (const binding of releasedDisabled) {
        await tx.delete(deploymentResources).where(and(eq(deploymentResources.owner, m.owner), eq(deploymentResources.kind, binding.kind), eq(deploymentResources.key, binding.key)));
      }
    }
    return {
      version: 1, owner: m.owner, differences,
      bindings: Object.fromEntries(specs.filter((s) => options.apply || bindings.has(`${s.kind}/${s.key}`)).map((s) => [`${s.kind}/${s.key}`, s.id])),
    };
   });
   for (const id of lifecycleAgents) services!.scheduleAgentLifecycle(db, id);
   for (const publication of publications) services!.publishAccountingActivities(publication.companyId, [publication]);
   for (const effect of afterCommit) await effect();
   for (const companyId of budgetCompanies) {
     await services!.deliverBudgetEnforcement(db, {}, companyId);
   }
   return result;
  } catch (error) {
    // This receipt is consumed by the deployment entry point. Never copy the
    // exception's message, SQL query, credential path, or manifest fields.
    if (error instanceof Error && Object.isExtensible(error)) {
      Object.defineProperty(error, "deploymentStage", { value: stage, configurable: true });
      throw error;
    }
    throw Object.assign(new Error("Declarative reconciliation failed", { cause: error }), { deploymentStage: stage });
  }
}

async function disableResource(db: Db, kind: Kind, id: string, lifecycle: ReturnType<typeof createAgentLifecycleInTransaction>) {
  if (kind === "agent") {
    const [agent] = await db.select().from(agents).where(eq(agents.id, id));
    if (agent && !["pending_approval", "terminated", "rejected"].includes(agent.lifecycleState)) {
      await lifecycle.pauseAgent(id, "deployment");
    }
  } else if (kind === "company") {
    await db.update(companies).set({ status: "paused" }).where(and(eq(companies.id, id), eq(companies.status, "active")));
  } else if (kind === "taskBridge") {
    await db.update(agentApiKeys).set({ revokedAt: new Date() }).where(eq(agentApiKeys.id, id));
  } else if (kind === "operatorKey") {
    await db.update(boardApiKeys).set({ revokedAt: new Date() }).where(eq(boardApiKeys.id, id));
  } else if (kind === "secret") {
    await db.update(companySecrets).set({ status: "disabled" }).where(eq(companySecrets.id, id));
  }
}
