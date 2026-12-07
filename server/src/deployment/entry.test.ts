import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  executionWorkspaces,
  projects,
  projectWorkspaces,
  workspaceRuntimeServices,
  companyMemberships,
  companySecretVersions,
  createDb,
  deploymentResources,
  instanceSettings,
  plugins,
  applyPendingMigrations,
  inspectMigrations,
  closeRegisteredClients,
  ensurePostgresDatabase,
  runDatabaseBackup,
  runDatabaseRestore,
  startEmbeddedPostgresTestDatabase,
} from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import { paperclipConfigSchema } from "@paperclipai/shared";
import { secretService } from "../services/secrets.js";
import { bundledImageFixture } from "../__tests__/helpers/bundled-image-fixture.js";
import { loadConfig } from "../config.js";
import { prepareBundledPluginStartup } from "../app.js";
import { reconcileDeploymentOnStartup } from "./startup.js";

const root = mkdtempSync(join(tmpdir(), "paperclip-deployment-entry-"));
const descriptorFile = join(root, "deployment.json");
const managedConfigFile = join(root, "managed.json");
const workerConfigReceipt = join(root, "worker-config.json");
const bundle = bundledImageFixture({
  capabilities: ["issues.read", "database.namespace.migrate", "database.namespace.read", "database.namespace.write"],
  database: { migrationsDir: "migrations" },
}, {
  workerPrelude: 'import { writeFileSync } from "node:fs";',
  onConfigChanged: `writeFileSync(${JSON.stringify(workerConfigReceipt)}, JSON.stringify(request.params));`,
});
let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let adoptedCompanyId: string;
let port: number;
let child: ChildProcess | undefined;
let output = "";
const launch = (command: string) =>
  spawn(
    process.execPath,
    [
      "--import",
      fileURLToPath(new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url)),
      "--import",
      `data:text/javascript,${encodeURIComponent('import { channel } from "node:diagnostics_channel"; channel("paperclip.deployment.startup").subscribe(({ phase }) => console.error(`[deployment startup] ${phase} at ${Math.round(performance.now())}ms`));')}`,
      "--import",
      fileURLToPath(new URL("./fixtures/read-only-import-guard.mjs", import.meta.url)),
      fileURLToPath(new URL("../deployment-entry.ts", import.meta.url)),
      descriptorFile,
      command,
    ],
    { env: { ...process.env, PAPERCLIP_BUNDLED_PLUGIN_ROOT: bundle.root, PGMAX: "1", UNRELATED_TEST_SECRET: "must-not-reach-server" }, stdio: ["ignore", "pipe", "pipe"] },
  );
async function command(name: string) {
  const started = performance.now();
  console.info(`[deployment fixture] ${name} started`);
  const process = launch(name);
  let stdout = "",
    stderr = "";
  process.stdout!.on("data", (chunk) => {
    stdout += chunk;
  });
  process.stderr!.on("data", (chunk) => {
    stderr += chunk;
  });
  const [code] = await once(process, "exit");
  for (const line of stderr.split("\n")) {
    if (line.startsWith("[deployment startup] ")) console.info(`[deployment fixture] ${name}: ${line}`);
  }
  console.info(`[deployment fixture] ${name} exited ${code} after ${Math.round(performance.now() - started)}ms`);
  return { code, stdout, stderr };
}
async function stop() {
  if (child && child.exitCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    const [code, signal] = await exited;
    child = undefined;
    expect({ code, signal }).toEqual({ code: 0, signal: null });
  }
  child = undefined;
}
beforeAll(async () => {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  port = address.port;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  database = await startEmbeddedPostgresTestDatabase("paperclip-deployment-entry-db-");
  const db = createDb(database.connectionString);
  const [adopted] = await db.insert(companies).values({ name: "Existing company", issuePrefix: "EXIST" }).returning();
  adoptedCompanyId = adopted.id;
  const config = paperclipConfigSchema.parse({
    $meta: { version: 1, updatedAt: new Date().toISOString(), source: "configure" },
    server: { deploymentMode: "authenticated", exposure: "private", host: "127.0.0.1", port, serveUi: false },
    auth: { baseUrlMode: "explicit", publicBaseUrl: `http://localhost:${port}`, disableSignUp: true },
    database: { mode: "postgres", backup: { enabled: false } },
    logging: { mode: "file", logDir: join(root, "logs") },
    telemetry: { enabled: false },
  });
  writeFileSync(join(root, "config.json"), JSON.stringify(config));
  writeFileSync(managedConfigFile, JSON.stringify({
    v: 1, mode: "cloud", catalogVersion: "fixture",
    features: { enableStatusCards: true }, plugins: { autoInstall: ["fixture"] },
  }));
  writeFileSync(
    join(root, "manifest.json"),
    JSON.stringify({
      version: 1,
      owner: "entry-owner",
      companies: {
        example: { fields: { name: "Entry test" } },
        other: { fields: { name: "Other company" } },
        adopted: { adopt: adoptedCompanyId, fields: { name: "Existing company" } },
      },
      projects: {
        main: { company: "example", fields: { name: "Main" } },
        outside: { company: "example", fields: { name: "Outside bridge" } },
      },
      agents: {
        worker: {
          company: "example",
          fields: {
            name: "Bridge worker",
            adapterType: "process",
            adapterConfig: { command: process.execPath, args: ["-e", "process.exit(0)"] },
          },
          credentials: { "env.FIXTURE_KEY": "gateway" },
        },
      },
      taskBridges: {
        ingress: { agent: "worker", project: "main", allowedAssignees: ["worker"], credential: "bridge" },
      },
    }),
  );
  writeFileSync(join(root, "database"), database.connectionString, { mode: 0o600 });
  writeFileSync(join(root, "migration"), database.connectionString, { mode: 0o600 });
  writeFileSync(join(root, "auth"), "entry-test-signing-secret-at-least-32-characters", { mode: 0o600 });
  writeFileSync(join(root, "password"), "entry-test-operator-password", { mode: 0o600 });
  writeFileSync(join(root, "bridge"), "entry-test-bridge-token-at-least-32-characters", { mode: 0o600 });
  writeFileSync(join(root, "gateway"), "fixture-gateway-token", { mode: 0o600 });
  writeFileSync(
    descriptorFile,
    JSON.stringify({
      version: 1,
      home: root,
      instance: "entry",
      configFile: join(root, "config.json"),
      manifestFile: join(root, "manifest.json"),
      managedConfigFile,
      extraEnv: ["PAPERCLIP_BUNDLED_PLUGIN_ROOT", "PGMAX"],
      serverCredentials: { auth: join(root, "auth"), database: join(root, "database"), migration: join(root, "migration") },
      credentialFiles: { bridge: join(root, "bridge"), gateway: join(root, "gateway") },
      bootstrap: { email: "operator@example.test", name: "Entry operator", passwordFile: join(root, "password") },
    }),
  );
}, 240000);
afterAll(async () => {
  await stop();
  await database?.cleanup();
  rmSync(bundle.root, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

it.each([
  { instance: "another-instance", owner: "entry-owner", ledgerOwner: undefined, error: "Database belongs to another deployment instance" },
  { instance: "entry", owner: "another-owner", ledgerOwner: undefined, error: "explicit ownership handoff is required" },
  { instance: "entry", owner: undefined, ledgerOwner: "previous-owner", error: "explicit ownership handoff is required" },
])("refuses a foreign deployment before provisioning bundles ($instance, $owner, $ledgerOwner)", async ({ instance, owner, ledgerOwner, error }) => {
  const db = createDb(database.connectionString);
  const config = loadConfig(paperclipConfigSchema.parse(JSON.parse(readFileSync(join(root, "config.json"), "utf8"))));
  const bundles = prepareBundledPluginStartup(db, { managedPluginAutoInstall: ["fixture"], bundledPluginCatalogRoot: bundle.root });
  const [identity] = await db.select().from(instanceSettings).where(eq(instanceSettings.singletonKey, "deployment"));
  if (identity) throw new Error("Fixture requires a database not yet provisioned by this launcher");
  await db.insert(instanceSettings).values({ singletonKey: "deployment", general: { instance, owner } });
  if (ledgerOwner) {
    await db.insert(deploymentResources).values({ owner: ledgerOwner, kind: "company", key: "foreign", resourceId: adoptedCompanyId, fields: {} });
  }
  const migration = "0525_deployment_skill_preference_guard.sql";
  const originalGuard = readFileSync(new URL("../../../packages/db/src/migrations/0521_sweet_titanium_man.sql", import.meta.url), "utf8")
    .split("--> statement-breakpoint").find(statement => statement.includes("CREATE FUNCTION paperclip_deployment_guard()"))!;
  await db.execute(sql.raw(originalGuard.replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION")));
  const readGuard = async () => (await db.execute<{ definition: string }>(
    sql`select pg_get_functiondef('paperclip_deployment_guard()'::regprocedure) as definition`,
  ))[0].definition;
  const guardBefore = await readGuard();
  await db.execute(sql`delete from drizzle.__drizzle_migrations where hash = ${
    createHash("sha256").update(readFileSync(new URL(`../../../packages/db/src/migrations/${migration}`, import.meta.url))).digest("hex")
  }`);
  vi.stubEnv("PAPERCLIP_DEPLOYMENT_FILE", descriptorFile);
  try {
    const pending = await inspectMigrations(database.connectionString);
    expect(pending).toMatchObject({ status: "needsMigrations", pendingMigrations: expect.arrayContaining([migration]) });
    const offline = await command("apply");
    expect(offline.code).toBe(1);
    expect(offline.stderr).toContain(error);
    expect(await inspectMigrations(database.connectionString)).toEqual(pending);
    expect(await readGuard()).toBe(guardBefore);
    await expect(reconcileDeploymentOnStartup(db, config, bundles)).rejects.toThrow(error);
    expect(await db.select().from(plugins).where(eq(plugins.pluginKey, bundle.manifest.id))).toEqual([]);
    if (instance !== "entry") {
      const failed = await command("serve");
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain(error);
      expect(await db.select().from(plugins).where(eq(plugins.pluginKey, bundle.manifest.id))).toEqual([]);
    }
  } finally {
    vi.unstubAllEnvs();
    await db.delete(instanceSettings).where(eq(instanceSettings.singletonKey, "deployment"));
    if (ledgerOwner) await db.delete(deploymentResources).where(eq(deploymentResources.owner, ledgerOwner));
    await applyPendingMigrations(database.connectionString);
  }
  expect(await readGuard()).not.toBe(guardBefore);
});

it("refuses a migration connection that resolves a foreign deployment before writing its journal", async () => {
  const db = createDb(database.connectionString);
  const migration = new URL(database.connectionString);
  migration.searchParams.set("search_path", "foreign_deployment,public");
  const credentialFile = join(root, "migration");
  const pendingFile = "0525_deployment_skill_preference_guard.sql";
  const hash = createHash("sha256").update(readFileSync(
    new URL(`../../../packages/db/src/migrations/${pendingFile}`, import.meta.url),
  )).digest("hex");
  const readJournal = () => db.execute(sql`select * from drizzle.__drizzle_migrations order by id`);
  try {
    await db.execute(sql`create schema foreign_deployment`);
    await db.execute(sql`create table foreign_deployment.instance_settings (like public.instance_settings including defaults)`);
    await db.execute(sql`insert into foreign_deployment.instance_settings (singleton_key, general)
      values ('deployment', '{"instance":"foreign","owner":"foreign-owner"}')`);
    await db.execute(sql`delete from drizzle.__drizzle_migrations where hash = ${hash}`);
    expect(await inspectMigrations(migration.toString())).toMatchObject({
      status: "needsMigrations", pendingMigrations: expect.arrayContaining([pendingFile]),
    });
    const journal = [...await readJournal()];
    writeFileSync(credentialFile, migration.toString());

    const foreign = await command("apply");
    expect(foreign.code).toBe(1);
    expect(foreign.stderr).toContain("Database belongs to another deployment instance");
    expect([...await readJournal()]).toEqual(journal);

    await db.execute(sql`delete from foreign_deployment.instance_settings`);
    for (const name of ["apply", "serve"]) {
      const mismatch = await command(name);
      expect(mismatch.code).toBe(1);
      expect(mismatch.stderr).toContain("must resolve the same deployment schema and relations");
      expect([...await readJournal()]).toEqual(journal);
    }
    expect((await db.execute(sql`
      select to_regprocedure('foreign_deployment.paperclip_deployment_guard()') as guard
    `))[0].guard).toBeNull();
  } finally {
    writeFileSync(credentialFile, database.connectionString);
    await db.execute(sql`drop schema if exists foreign_deployment cascade`);
    await applyPendingMigrations(database.connectionString);
  }
}, 60_000);

it.each([false, true])("refuses an off-path foreign journal with matching role search paths (multiple journals: %s)", async (multiple) => {
  const db = createDb(database.connectionString);
  const migration = new URL(database.connectionString);
  migration.searchParams.set("search_path", "public");
  const application = new URL(migration);
  application.username = "journal_guard_app";
  application.password = "fixture-journal-guard-password";
  const appFile = join(root, "database");
  const migrationFile = join(root, "migration");
  const pendingFile = "0525_deployment_skill_preference_guard.sql";
  const hash = createHash("sha256").update(readFileSync(
    new URL(`../../../packages/db/src/migrations/${pendingFile}`, import.meta.url),
  )).digest("hex");
  const readForeignJournal = async () => ({
    rows: [...await db.execute(sql`select * from foreign_journal.__drizzle_migrations order by id`)],
    sequence: [...await db.execute(sql`select last_value, is_called from foreign_journal.__drizzle_migrations_id_seq`)],
  });
  await db.execute(sql`create role journal_guard_app login password 'fixture-journal-guard-password'`);
  try {
    await db.execute(sql`grant usage on schema public to journal_guard_app`);
    await db.execute(sql`grant select on public.instance_settings, public.deployment_resources to journal_guard_app`);
    await db.execute(sql`create schema foreign_journal`);
    await db.execute(sql`alter table drizzle.__drizzle_migrations set schema foreign_journal`);
    await db.execute(sql`delete from foreign_journal.__drizzle_migrations where hash = ${hash}`);
    expect(await inspectMigrations(migration.toString())).toMatchObject({
      status: "needsMigrations", pendingMigrations: expect.arrayContaining([pendingFile]),
    });
    if (multiple) {
      await db.execute(sql`create table drizzle.__drizzle_migrations as select * from foreign_journal.__drizzle_migrations`);
    }
    const journal = await readForeignJournal();
    writeFileSync(appFile, application.toString());
    writeFileSync(migrationFile, migration.toString());

    const offline = await command("apply");
    expect(offline.code).toBe(1);
    expect(offline.stderr).toContain("at most one migration journal, belonging to the deployment schema");
    expect(await readForeignJournal()).toEqual(journal);
  } finally {
    writeFileSync(appFile, database.connectionString);
    writeFileSync(migrationFile, database.connectionString);
    if (await db.execute(sql`select to_regclass('foreign_journal.__drizzle_migrations') as journal`).then(rows => rows[0].journal)) {
      await db.execute(sql`drop table if exists drizzle.__drizzle_migrations`);
      await db.execute(sql`alter table foreign_journal.__drizzle_migrations set schema drizzle`);
    }
    await db.execute(sql`drop schema if exists foreign_journal`);
    await db.execute(sql`drop owned by journal_guard_app`);
    await db.execute(sql`drop role journal_guard_app`);
    await applyPendingMigrations(database.connectionString);
  }
}, 60_000);

it("refuses a non-public deployment namespace and a partitioned migration journal before writes", async () => {
  const db = createDb(database.connectionString);
  const appFile = join(root, "database");
  const migrationFile = join(root, "migration");

  const nonPublic = new URL(database.connectionString);
  nonPublic.searchParams.set("search_path", "isolated_ns");
  await db.execute(sql`create schema isolated_ns`);
  try {
    await db.execute(sql`create table isolated_ns.companies (id uuid primary key)`);
    await db.execute(sql`alter table drizzle.__drizzle_migrations set schema isolated_ns`);
    const isolatedBefore = [...await db.execute(sql`select * from isolated_ns.__drizzle_migrations order by id`)];
    writeFileSync(appFile, nonPublic.toString());
    writeFileSync(migrationFile, nonPublic.toString());
    const failed = await command("apply");
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain("at most one migration journal, belonging to the deployment schema");
    expect([...await db.execute(sql`select * from isolated_ns.__drizzle_migrations order by id`)]).toEqual(isolatedBefore);
  } finally {
    writeFileSync(appFile, database.connectionString);
    writeFileSync(migrationFile, database.connectionString);
    if (await db.execute(sql`select to_regclass('isolated_ns.__drizzle_migrations') as journal`).then(rows => rows[0].journal)) {
      await db.execute(sql`alter table isolated_ns.__drizzle_migrations set schema drizzle`);
    }
    await db.execute(sql`drop schema if exists isolated_ns cascade`);
  }

  const savedRows = [...await db.execute(sql`select hash, created_at from drizzle.__drizzle_migrations order by id`)];
  try {
    await db.execute(sql`drop table drizzle.__drizzle_migrations`);
    await db.execute(sql`create table drizzle.__drizzle_migrations (id int not null, hash text not null, created_at bigint) partition by range (id)`);
    const partitioned = await command("apply");
    expect(partitioned.code).toBe(1);
    expect(partitioned.stderr).toContain("at most one migration journal, belonging to the deployment schema");
    expect((await db.execute(sql`
      select relkind from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'drizzle' and c.relname = '__drizzle_migrations'
    `))[0]?.relkind).toBe("p");
  } finally {
    await db.execute(sql`drop table if exists drizzle.__drizzle_migrations`);
    await db.execute(sql`create table drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)`);
    for (const row of savedRows) {
      await db.execute(sql`insert into drizzle.__drizzle_migrations (hash, created_at) values (${row.hash}, ${row.created_at})`);
    }
  }

  await ensurePostgresDatabase(database.connectionString, "no_journal_off_schema");
  const offSchemaUrl = new URL(database.connectionString);
  offSchemaUrl.pathname = "/no_journal_off_schema";
  offSchemaUrl.searchParams.set("search_path", "public, fallback_ns");
  const offDb = createDb(offSchemaUrl.toString());
  try {
    await offDb.execute(sql`create schema fallback_ns`);
    await offDb.execute(sql`create table fallback_ns.companies (id uuid primary key)`);
    await offDb.execute(sql`create table fallback_ns.instance_settings (unrelated int)`);
    writeFileSync(appFile, offSchemaUrl.toString());
    writeFileSync(migrationFile, offSchemaUrl.toString());
    const rejected = await command("apply");
    expect(rejected.code).toBe(1);
    expect(rejected.stderr).toContain("at most one migration journal, belonging to the deployment schema");
    expect((await offDb.execute(sql`
      select count(*)::int as count from pg_class where relname = '__drizzle_migrations'
    `))[0]?.count).toBe(0);
  } finally {
    writeFileSync(appFile, database.connectionString);
    writeFileSync(migrationFile, database.connectionString);
    await offDb.$client.end({ timeout: 5 });
    await db.execute(sql`drop database if exists no_journal_off_schema`);
  }
}, 60_000);

it.each([
  ["plan", "v"],
  ["check", "plugins"],
  ["apply", "catalogVersion"],
  ["serve", "mode"],
])("refuses %s before database preflight when managed config omits %s", async (name, field) => {
  const original = readFileSync(managedConfigFile, "utf8");
  const invalid = JSON.parse(original);
  if (field === "plugins") invalid.plugins = {};
  else delete invalid[field];
  writeFileSync(managedConfigFile, JSON.stringify(invalid));
  try {
    const failed = await command(name);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain("does not match the managed config contract");
    expect(failed.stderr).not.toMatch(/database-preflight|command-import/);
  } finally {
    writeFileSync(managedConfigFile, original);
  }
});

it("refuses declared agent credentials with an external secret provider before database preflight", async () => {
  const file = join(root, "config.json");
  const original = readFileSync(file, "utf8");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(original), secrets: { provider: "aws_secrets_manager" } }));
  try {
    const failed = await command("apply");
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain("Declared agent credentials require secrets.provider to be local_encrypted");
    expect(failed.stderr).not.toContain("database-preflight");
  } finally {
    writeFileSync(file, original);
  }
});

it("runs the real launcher, authenticates, plans read-only and fences online apply", async () => {
  const db = createDb(database.connectionString);
  const application = new URL(database.connectionString);
  application.username = "declarative_observer";
  application.password = "fixture-observer-password";
  await db.execute(sql`create role declarative_observer login password 'fixture-observer-password'`);
  await db.execute(sql`grant usage on schema public to declarative_observer`);
  await db.execute(sql`grant select on all tables in schema public to declarative_observer`);
  const credentialFile = join(root, "database");
  let initialPlan: Awaited<ReturnType<typeof command>>;
  try {
    writeFileSync(credentialFile, application.toString());
    initialPlan = await command("plan");
    expect(initialPlan.code, initialPlan.stderr).toBe(0);
    const check = await command("check");
    expect(check.code, check.stderr).toBe(2);
  } finally {
    writeFileSync(credentialFile, database.connectionString);
  }
  expect(JSON.parse(initialPlan.stdout).differences).toContainEqual(
    expect.objectContaining({
      kind: "company",
      key: "adopted",
      action: "adopt",
    }),
  );
  expect(await db.select().from(authUsers)).toHaveLength(0);
  expect(await db.select().from(companyMemberships)).toHaveLength(0);
  const manifestFile = join(root, "manifest.json");
  const originalManifest = readFileSync(manifestFile, "utf8");
  writeFileSync(manifestFile, JSON.stringify({ ...JSON.parse(originalManifest),
    plugins: { fixture: { pluginKey: bundle.manifest.id, enabled: true, config: { fixtureValue: "from-declaration" } } },
  }));
  child = launch("serve");
  child.stdout!.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr!.on("data", (chunk) => {
    output += chunk;
  });
  await expect
    .poll(
      async () => {
        if (child?.exitCode !== null) throw new Error(`Launcher exited: ${output}`);
        try {
          const response = await fetch(`http://127.0.0.1:${port}/api/health`);
          return response.ok ? (await response.json()).status : "unhealthy";
        } catch {
          return 0;
        }
      },
      { timeout: 120000, interval: 500 },
    )
    .toBe("ok");
  const response = await fetch(`http://localhost:${port}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: `http://localhost:${port}` },
    body: JSON.stringify({ email: "operator@example.test", password: "entry-test-operator-password" }),
  });
  expect(response.status, await response.text()).toBe(200);
  const bindings = JSON.parse(readFileSync(join(root, "instances/entry/deployment-bindings.json"), "utf8"))
    .bindings as Record<string, string>;
  expect(bindings["company/adopted"]).toBe(adoptedCompanyId);
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const experimental = await fetch(`http://localhost:${port}/api/instance/settings/experimental`, { headers: { cookie } });
  expect(experimental.status).toBe(200);
  expect(await experimental.json()).toMatchObject({ enableStatusCards: true });
  await expect.poll(() => existsSync(workerConfigReceipt), { timeout: 10000 }).toBe(true);
  expect(JSON.parse(readFileSync(workerConfigReceipt, "utf8"))).toMatchObject({ config: { fixtureValue: "from-declaration" } });
  const listed = await fetch(`http://localhost:${port}/api/companies?scope=accessible`, { headers: { cookie } });
  expect(listed.status).toBe(200);
  expect(((await listed.json()) as { id: string }[]).map((company) => company.id).sort()).toEqual(
    [bindings["company/example"], bindings["company/other"], adoptedCompanyId].sort(),
  );
  expect(
    (await fetch(`http://localhost:${port}/api/companies/${adoptedCompanyId}`, { headers: { cookie } })).status,
  ).toBe(200);
  // Server health does not imply that asynchronous agent setup has completed.
  await expect
    .poll(
      async () =>
        (
          await db
            .select({ status: agents.status, lifecycleState: agents.lifecycleState })
            .from(agents)
            .where(eq(agents.id, bindings["agent/worker"]))
        )[0],
      { timeout: 120000, interval: 100 },
    )
    .toEqual({ status: "idle", lifecycleState: "ready" });
  const createIssue = (company: string, project: string) =>
    fetch(`http://localhost:${port}/api/companies/${company}/issues`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer entry-test-bridge-token-at-least-32-characters",
      },
      body: JSON.stringify({
        title: "Bridge request",
        status: "backlog",
        projectId: project,
        assigneeAgentId: bindings["agent/worker"],
      }),
    });
  const allowed = await createIssue(bindings["company/example"], bindings["project/main"]);
  expect(allowed.status, await allowed.text()).toBe(201);
  expect((await createIssue(bindings["company/example"], bindings["project/outside"])).status).toBe(403);
  expect((await createIssue(bindings["company/other"], bindings["project/main"])).status).toBe(403);
  // Task ingress remains scoped; creating work does not grant project API access.
  expect(
    (
      await fetch(`http://localhost:${port}/api/projects/${bindings["project/main"]}`, {
        headers: { authorization: "Bearer entry-test-bridge-token-at-least-32-characters" },
      })
    ).status,
  ).toBe(404);
  const plan = await command("plan");
  expect(plan.code, plan.stderr).toBe(0);
  expect(JSON.parse(plan.stdout).differences).toEqual([]);
  expect((await command("check")).code).toBe(0);
  expect((await command("apply")).code).toBe(1);
  const environment = readFileSync(`/proc/${child!.pid}/environ`, "utf8");
  expect(environment).not.toContain("entry-test-signing-secret");
  expect(output).not.toContain("entry-test-signing-secret");
  expect(output).not.toContain("entry-test-operator-password");
  expect(output).toContain("set (runtime credential)");
  await stop();
  expect((await command("apply")).code).toBe(0);
  writeFileSync(manifestFile, originalManifest);
}, 240000);

it("refuses HTTP port collisions instead of silently moving the instance", async () => {
  await stop();
  const occupied = createServer();
  occupied.listen(port, "127.0.0.1");
  await once(occupied, "listening");
  try {
    expect((await command("serve")).code).toBe(1);
  } finally {
    await new Promise<void>((resolve) => occupied.close(() => resolve()));
  }
}, 240000);

it("rejects manifest owner changes and omissions without leaving the old fleet unmanaged", async () => {
  await stop();
  const originalManifest = readFileSync(join(root, "manifest.json"), "utf8");
  const originalDescriptor = readFileSync(descriptorFile, "utf8");
  try {
    writeFileSync(
      join(root, "manifest.json"),
      JSON.stringify({ ...JSON.parse(originalManifest), owner: "another-owner" }),
    );
    for (const name of ["plan", "check", "apply"]) expect((await command(name)).code).toBe(1);
    writeFileSync(join(root, "manifest.json"), originalManifest);
    writeFileSync(descriptorFile, JSON.stringify({ ...JSON.parse(originalDescriptor), manifestFile: undefined }));
    expect((await command("apply")).code).toBe(1);
  } finally {
    writeFileSync(join(root, "manifest.json"), originalManifest);
    writeFileSync(descriptorFile, originalDescriptor);
  }
  expect((await command("check")).code).toBe(0);
  const db = createDb(database.connectionString);
  await db.execute(sql`update instance_settings set general = '{"instance":"entry"}'::jsonb
    where singleton_key = 'deployment'`);
  const legacyPlan = await command("plan");
  expect(legacyPlan.code).toBe(0);
  expect(JSON.parse(legacyPlan.stdout).differences).toContainEqual({
    kind: "instance",
    key: "entry",
    action: "update",
    fields: ["owner"],
  });
  expect((await command("check")).code).toBe(2);
  expect((await command("apply")).code).toBe(0);
  expect((await command("check")).code).toBe(0);
}, 240000);

it("stops offline apply when its database lease is lost while reconciliation is blocked", async () => {
  await stop();
  const db = createDb(database.connectionString);
  const originalManifest = readFileSync(join(root, "manifest.json"), "utf8");
  const changed = JSON.parse(originalManifest);
  changed.companies.example.fields.name = "Should not be applied after lease loss";
  writeFileSync(join(root, "manifest.json"), JSON.stringify(changed));
  let signalLocked!: () => void;
  let releaseLock!: () => void;
  const locked = new Promise<void>((resolve) => {
    signalLocked = resolve;
  });
  const unlock = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  const blocker = db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(1735289201)`);
    signalLocked();
    await unlock;
  });
  const applying = launch("apply");
  let stderr = "";
  applying.stderr!.on("data", (chunk) => {
    stderr += chunk;
  });
  try {
    await locked;
    await expect
      .poll(
        async () => {
          const [row] = await db.execute(sql`select count(*)::int as count from pg_locks
        where locktype = 'advisory' and objid = 1735289202 and granted`);
          return Number(row?.count ?? 0);
        },
        { timeout: 120000, interval: 100 },
      )
      .toBe(1);
    const exited = once(applying, "exit");
    await db.execute(sql`select pg_terminate_backend(pid) from pg_locks
      where locktype = 'advisory' and objid = 1735289202 and granted`);
    const [code] = await exited;
    expect(code).toBe(1);
    expect(stderr).toContain("database lease was lost");
  } finally {
    if (applying.exitCode === null) {
      const exited = once(applying, "exit");
      applying.kill("SIGTERM");
      await exited;
    }
    releaseLock();
    await blocker;
    writeFileSync(join(root, "manifest.json"), originalManifest);
  }
  expect((await command("check")).code).toBe(0);
}, 240000);

it("fails closed for the unqualified remote-only profile before publishing readiness", async () => {
  await stop();
  const original = readFileSync(descriptorFile, "utf8");
  writeFileSync(descriptorFile, JSON.stringify({ ...JSON.parse(original), executionProfile: "remote-only" }));
  try {
    for (const name of ["serve", "plan", "apply", "check"]) {
      const failed = await command(name);
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain("remote-only execution is not yet qualified");
      expect(failed.stdout).toBe("");
    }
    await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
  } finally {
    writeFileSync(descriptorFile, original);
  }
}, 240000);

it("refuses missing Atlas policy, but serves the Board with empty admissions", async () => {
  await stop();
  const original = readFileSync(descriptorFile, "utf8");
  const atlas = { ...JSON.parse(original), executionProfile: "atlas-ssh" };
  const db = createDb(database.connectionString);
  let survivor: ChildProcess | undefined;
  // Later tests boot without the Atlas fence on the same database: drop the
  // seeded running-state fixtures so they cannot start there.
  let cleanupSeeded = async () => {};
  try {
    for (const policy of [undefined, { admissions: [{}] }]) {
      writeFileSync(descriptorFile, JSON.stringify({ ...atlas, atlasExecutionPolicy: policy }));
      const result = await command("serve");
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("configuration");
      await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
    }
    writeFileSync(descriptorFile, JSON.stringify({ ...atlas, atlasExecutionPolicy: { admissions: [] } }));
    const marker = join(root, "must-not-start-runtime");
    const runtimeConfig = { desiredState: "running", workspaceRuntime: { services: [{
      name: "historical", command: `touch '${marker}'`, lifecycle: "shared", stopPolicy: { type: "manual" },
    }] } };
    const [project] = await db.insert(projects).values({ companyId: adoptedCompanyId, name: "Historical Atlas runtime" }).returning();
    const [workspace] = await db.insert(projectWorkspaces).values({
      companyId: adoptedCompanyId, projectId: project.id, name: "Historical project directory", sourceType: "local_path", cwd: root,
      metadata: { runtimeConfig },
    }).returning();
    const [execution] = await db.insert(executionWorkspaces).values({
      companyId: adoptedCompanyId, projectId: project.id, projectWorkspaceId: workspace.id,
      name: "Historical execution directory", mode: "isolated_workspace", strategyType: "project_primary",
      cwd: root, providerType: "local_fs", providerRef: root, metadata: { config: runtimeConfig },
    }).returning();
    // Seed a running process and its matching registry entry. Adoption would
    // update providerRef and refresh the row/registry even without a restart.
    survivor = spawn("sleep", ["300"], { cwd: root, detached: true, stdio: "ignore" });
    await once(survivor, "spawn");
    const runtimeId = randomUUID();
    const [historical] = await db.insert(workspaceRuntimeServices).values({
      id: runtimeId, companyId: adoptedCompanyId, projectId: project.id, executionWorkspaceId: execution.id,
      projectWorkspaceId: workspace.id, scopeType: "execution_workspace", scopeId: execution.id,
      serviceName: "survivor", lifecycle: "shared", provider: "local_process", providerRef: "historical",
      status: "running", command: "sleep 300", cwd: root,
    }).returning();
    const registry = join(root, "instances/entry/runtime-services");
    mkdirSync(registry, { recursive: true });
    const recordFile = join(registry, `${runtimeId}.json`);
    const record = JSON.stringify({ version: 1, serviceKey: runtimeId, profileKind: "workspace-runtime",
      runtimeServiceId: runtimeId, serviceName: historical.serviceName, command: historical.command, cwd: root,
      envFingerprint: "", port: null, url: null, pid: survivor.pid, processGroupId: survivor.pid,
      provider: "local_process", startedAt: historical.startedAt.toISOString(), lastSeenAt: historical.lastUsedAt.toISOString() });
    writeFileSync(recordFile, record);
    cleanupSeeded = async () => {
      rmSync(recordFile, { force: true });
      await db.delete(workspaceRuntimeServices).where(eq(workspaceRuntimeServices.id, runtimeId));
      await db.delete(executionWorkspaces).where(eq(executionWorkspaces.id, execution.id));
      await db.delete(projectWorkspaces).where(eq(projectWorkspaces.id, workspace.id));
      await db.delete(projects).where(eq(projects.id, project.id));
    };
    for (let boot = 0; boot < 2; boot++) {
      child = launch("serve");
      child.stdout!.on("data", (chunk) => { output += chunk; });
      child.stderr!.on("data", (chunk) => { output += chunk; });
      await expect.poll(async () => {
        if (child?.exitCode !== null) throw new Error(`Launcher exited: ${output}`);
        try { return (await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()).status; }
        catch { return null; }
      }, { timeout: 90_000, interval: 200 }).toBe("ok");
      expect(existsSync(marker)).toBe(false);
      expect(await db.select().from(workspaceRuntimeServices).where(eq(workspaceRuntimeServices.companyId, adoptedCompanyId))).toEqual([historical]);
      expect(readFileSync(recordFile, "utf8")).toBe(record);
      expect(survivor.exitCode).toBeNull();
      expect(survivor.signalCode).toBeNull();
      await stop();
      expect(existsSync(marker)).toBe(false);
      expect(await db.select().from(workspaceRuntimeServices).where(eq(workspaceRuntimeServices.companyId, adoptedCompanyId))).toEqual([historical]);
      expect(readFileSync(recordFile, "utf8")).toBe(record);
    }
  } finally {
    if (survivor?.pid && survivor.exitCode === null && survivor.signalCode === null) {
      const exited = once(survivor, "exit");
      survivor.kill();
      await exited;
    }
    writeFileSync(descriptorFile, original);
    await stop();
    await cleanupSeeded();
    await db.$client.end();
    await stop();
  }
}, 240000);

it("requires pinned standalone OpenCode settings before Atlas startup can proceed", async () => {
  const original = readFileSync(descriptorFile, "utf8");
  const binding = {
    companyId: adoptedCompanyId, agentId: randomUUID(), environmentId: randomUUID(), adapterType: "opencode_local",
    standalone: true, model: "openai/gpt-4.1", variant: "high",
    workspaceClass: "copy-scratch", command: "/worker/opencode", sshExecutable: "/bin/ssh",
    host: "127.0.0.1", port: 2222, username: "worker",
    hostKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${"A".repeat(43)}`,
    privateKeyCredential: "gateway", remoteWorkspacePath: "/worker/scratch",
  };
  const writeBinding = (admission: Record<string, unknown>) => writeFileSync(descriptorFile, JSON.stringify({
    ...JSON.parse(original), executionProfile: "atlas-ssh", atlasExecutionPolicy: { admissions: [admission] },
  }));
  try {
    writeBinding({ ...binding, variant: undefined });
    const refused = await command("check");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("phase=configuration");
    expect(refused.stdout).toBe("");
    writeBinding(binding);
    expect((await command("check")).code).toBe(0);
  } finally {
    writeFileSync(descriptorFile, original);
  }
}, 240000);

it("refuses missing credentials and failed binding publication without readiness", async () => {
  await stop();
  for (const name of ["auth", "gateway"]) {
    const file = join(root, name),
      held = `${file}.held`;
    renameSync(file, held);
    try {
      expect((await command("serve")).code).toBe(1);
      await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
    } finally {
      renameSync(held, file);
    }
  }
  const bindings = join(root, "instances/entry/deployment-bindings.json"),
    held = `${bindings}.held`;
  renameSync(bindings, held);
  mkdirSync(bindings);
  writeFileSync(join(bindings, "barrier"), "publication barrier");
  try {
    expect((await command("serve")).code).toBe(1);
    await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
  } finally {
    rmSync(bindings, { recursive: true });
    renameSync(held, bindings);
  }
  expect((await command("check")).code).toBe(0);
}, 240000);

it("exits the real server when its database lease is lost", async () => {
  child = launch("serve");
  let logs = "";
  child.stdout!.on("data", (chunk) => {
    logs += chunk;
  });
  child.stderr!.on("data", (chunk) => {
    logs += chunk;
  });
  await expect
    .poll(
      async () => {
        if (child?.exitCode !== null) throw new Error(`Launcher exited: ${logs}`);
        try {
          const response = await fetch(`http://127.0.0.1:${port}/api/health`);
          return response.ok ? (await response.json()).status : "unhealthy";
        } catch {
          return 0;
        }
      },
      { timeout: 120000, interval: 500 },
    )
    .toBe("ok");
  const exited = once(child, "exit");
  const db = createDb(database.connectionString);
  await db.execute(
    sql`select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and objid = 1735289202 and database = (select oid from pg_database where datname = current_database())`,
  );
  const [code] = await exited;
  expect(code).toBe(1);
  child = undefined;
  await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
  expect((await command("check")).code).toBe(0);
}, 240000);

it("refuses invalid provisioning before opening a listener", async () => {
  await stop();
  writeFileSync(join(root, "manifest.json"), JSON.stringify({ version: 99, owner: "entry", companies: {} }));
  const failed = await command("serve");
  expect(failed.code).toBe(1);
  expect(failed.stderr).toContain("declarative startup failed");
  await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
}, 240000);

it("preserves embedded controller identity, login and encrypted credentials across restart and backup restoration", async () => {
  await stop();
  const files = [descriptorFile, join(root, "config.json"), join(root, "manifest.json")];
  const original = files.map((file) => readFileSync(file));
  const previousKey = process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
  const key = join(root, "encryption");
  // Same 32-byte raw-key format as the consumer's strong-passphrase generator.
  writeFileSync(key, "Aa0@".repeat(8), { mode: 0o400 });
  writeFileSync(join(root, "embedded-password"), "disposable-embedded-database-password", { mode: 0o400 });
  process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = key;
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  if (!address || typeof address === "string") throw new Error("Missing database port");
  const databasePort = address.port;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  const connectionString = `postgresql://paperclip:disposable-embedded-database-password@127.0.0.1:${databasePort}/paperclip`;
  const restoredUrl = new URL(connectionString);
  restoredUrl.pathname = "/paperclip_restored";
  const cluster = join(root, "embedded-db");
  const descriptor = {
    version: 1,
    home: root,
    instance: "embedded",
    configFile: files[1],
    manifestFile: files[2],
    managedConfigFile,
    extraEnv: ["PAPERCLIP_BUNDLED_PLUGIN_ROOT"],
    executionProfile: "trusted-local",
    serverCredentials: { auth: join(root, "auth"), encryption: key },
    credentialFiles: { fixture: join(root, "gateway") },
    embedded: { user: "paperclip", database: "paperclip", passwordFile: join(root, "embedded-password") },
    bootstrap: { email: "operator@example.test", name: "Embedded operator", passwordFile: join(root, "password") },
  };
  const start = async () => {
    let logs = "";
    child = launch("serve");
    child.stdout!.on("data", (chunk) => {
      logs += chunk;
    });
    child.stderr!.on("data", (chunk) => {
      logs += chunk;
    });
    await expect
      .poll(
        async () => {
          if (child?.exitCode !== null) throw new Error(`Launcher exited: ${logs}`);
          try {
            const response = await fetch(`http://127.0.0.1:${port}/api/health`);
            // HTTP 200 is liveness during recovery, not startup readiness.
            return response.ok ? (await response.json()).status : "unhealthy";
          } catch {
            return 0;
          }
        },
        { timeout: 120000, interval: 500 },
      )
      .toBe("ok");
    return logs;
  };
  try {
    writeFileSync(
      files[1],
      JSON.stringify(
        paperclipConfigSchema.parse({
          ...JSON.parse(original[1].toString()),
          database: {
            mode: "embedded-postgres",
            embeddedPostgresDataDir: cluster,
            embeddedPostgresPort: databasePort,
            backup: { enabled: false },
          },
          secrets: { provider: "local_encrypted", localEncrypted: { keyFilePath: key } },
        }),
      ),
    );
    writeFileSync(
      files[2],
      JSON.stringify({
        version: 1,
        owner: "embedded-owner",
        companies: { example: { fields: { name: "Embedded company" } } },
        agents: {
          worker: {
            company: "example",
            fields: { name: "Embedded worker", adapterType: "process", adapterConfig: { command: "false" } },
            credentials: { "env.FIXTURE_KEY": "fixture" },
          },
        },
      }),
    );
    writeFileSync(descriptorFile, JSON.stringify(descriptor));
    const logs = await start();
    expect(logs).not.toContain("disposable-embedded-database-password");
    expect(logs).not.toContain("Aa0@".repeat(8));
    const response = await fetch(`http://localhost:${port}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: `http://localhost:${port}` },
      body: JSON.stringify({ email: "operator@example.test", password: "entry-test-operator-password" }),
    });
    expect(response.status, await response.text()).toBe(200);
    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const experimental = await fetch(`http://localhost:${port}/api/instance/settings/experimental`, { headers: { cookie } });
    expect(experimental.status).toBe(200);
    expect(await experimental.json()).toMatchObject({ enableStatusCards: true });
    const bindingsFile = join(root, "instances/embedded/deployment-bindings.json");
    const bindings = JSON.parse(readFileSync(bindingsFile, "utf8")).bindings;
    const db = createDb(connectionString);
    const users = await db.select().from(authUsers);
    const secrets = await db.select().from(companySecretVersions);
    expect(users).toHaveLength(1);
    expect(secrets).toHaveLength(1);
    const config = loadConfig(paperclipConfigSchema.parse(JSON.parse(readFileSync(files[1], "utf8"))));
    const bundles = prepareBundledPluginStartup(db, { managedPluginAutoInstall: ["fixture"], bundledPluginCatalogRoot: bundle.root });
    vi.stubEnv("PAPERCLIP_DEPLOYMENT_FILE", descriptorFile);
    try {
      expect((await reconcileDeploymentOnStartup(db, config, bundles)).encryptionKeyDurable).toBe(true);
      writeFileSync(descriptorFile, JSON.stringify({
        ...descriptor, serverCredentials: { auth: descriptor.serverCredentials.auth },
      }));
      expect((await reconcileDeploymentOnStartup(db, config, bundles)).encryptionKeyDurable).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      writeFileSync(descriptorFile, JSON.stringify(descriptor));
    }
    const backup = await runDatabaseBackup({
      connectionString,
      backupDir: join(root, "backups"),
      backupEngine: "javascript",
      retention: { dailyDays: 30, weeklyWeeks: 0, monthlyMonths: 0 },
    });
    expect(backup.sizeBytes).toBeGreaterThan(0);
    await closeRegisteredClients(connectionString);
    await stop();
    expect(existsSync(join(cluster, "PG_VERSION"))).toBe(true);
    expect(existsSync(join(cluster, "postmaster.pid"))).toBe(false);
    for (const url of [connectionString, restoredUrl.toString()]) {
      await start();
      expect(JSON.parse(readFileSync(bindingsFile, "utf8")).bindings).toEqual(bindings);
      const listed = await fetch(`http://localhost:${port}/api/companies?scope=accessible`, { headers: { cookie } });
      expect(listed.status).toBe(200);
      expect(((await listed.json()) as { id: string }[]).map((company) => company.id)).toEqual([
        bindings["company/example"],
      ]);
      const current = createDb(url);
      expect((await current.select().from(authUsers)).map((user) => user.id)).toEqual(users.map((user) => user.id));
      expect(await current.select().from(companySecretVersions)).toEqual(secrets);
      const [agent] = await current.select().from(agents);
      const resolved = await secretService(current).resolveAdapterConfigForRuntime(
        agent.companyId,
        agent.adapterConfig,
        { consumerType: "agent", consumerId: agent.id },
        { adapterType: "process" },
      );
      expect(resolved.config.env).toEqual({ FIXTURE_KEY: "fixture-gateway-token" });
      if (url === connectionString) {
        await ensurePostgresDatabase(connectionString, "paperclip_restored");
        await runDatabaseRestore({ connectionString: restoredUrl.toString(), backupFile: backup.backupFile });
        descriptor.embedded.database = "paperclip_restored";
        writeFileSync(descriptorFile, JSON.stringify(descriptor));
      }
      await closeRegisteredClients(url);
      await stop();
      expect(existsSync(join(cluster, "postmaster.pid"))).toBe(false);
    }
  } finally {
    await closeRegisteredClients(connectionString);
    await closeRegisteredClients(restoredUrl.toString());
    await stop();
    files.forEach((file, index) => writeFileSync(file, original[index]));
    if (previousKey === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
    else process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = previousKey;
  }
}, 240000);
