import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { assertSameDeploymentDatabase, createDb, deploymentResources, instanceSettings, type Db } from "@paperclipai/db";
import { deploymentManifestSchema } from "@paperclipai/shared";
import { eq, ne, sql } from "drizzle-orm";
import type { Config } from "../config.js";
import type { BundledPluginStartup } from "../app.js";
import { assertDeploymentIdentity, DeploymentPolicyError, loadDeploymentDescriptor, readJson } from "./runtime.js";

function readStartupDeclaration() {
  const file = process.env.PAPERCLIP_DEPLOYMENT_FILE;
  if (!file) throw new Error("Declarative startup requires a deployment descriptor");
  const descriptor = loadDeploymentDescriptor(file);
  const manifest = descriptor.manifestFile ? readJson(descriptor.manifestFile)
    : { version: 1, owner: descriptor.instance, companies: {} };
  return { descriptor, manifest };
}

/** Both startup paths must hold the deployment lease before calling this. */
export async function assertDeploymentDatabaseBeforeMigrations(
  appUrl: string, migrationUrl: string, { descriptor, manifest } = readStartupDeclaration(),
) {
  const { owner } = deploymentManifestSchema.parse(manifest);
  const check = async (url: string) => {
    const db = createDb(url, { maxConnections: 1 });
    try {
      return await checkDeploymentNamespace(db, descriptor.instance, owner);
    } finally {
      await db.$client.end({ timeout: 5 });
    }
  };
  await assertSameDeploymentDatabase(appUrl, migrationUrl);
  const app = await check(appUrl);
  if (appUrl !== migrationUrl && app !== await check(migrationUrl)) {
    throw new DeploymentPolicyError("migrationNamespaceMismatch");
  }
}

async function checkDeploymentNamespace(db: Db, instance: string, owner: string) {
  // The migrator discovers journal tables through the catalogs (preferring
  // drizzle, then public), even if the app role has no USAGE on that schema.
  const [tables] = await db.execute<{ identity: string | null; ledger: string | null; namespace: string }>(sql`
    select to_regclass('instance_settings')::oid::text as identity,
           to_regclass('deployment_resources')::oid::text as ledger,
           jsonb_build_array(current_schema(), current_schemas(false),
             to_regclass('companies')::oid, to_regclass('__drizzle_migrations')::oid,
             (select array_agg(c.oid order by c.oid)
                from pg_class c
               where c.relname = '__drizzle_migrations' and c.relkind = 'r')
           )::text as namespace
  `);
  if (tables.identity !== null) {
    const [identity] = await db.select({ general: instanceSettings.general }).from(instanceSettings)
      .where(eq(instanceSettings.singletonKey, "deployment"));
    assertDeploymentIdentity(identity?.general, instance, owner);
  }
  if (tables.ledger !== null) {
    const [foreign] = await db.select({ owner: deploymentResources.owner }).from(deploymentResources)
      .where(ne(deploymentResources.owner, owner)).limit(1);
    if (foreign) throw new DeploymentPolicyError("ownerMismatch");
  }
  return JSON.stringify(tables);
}

export async function reconcileDeploymentOnStartup(db: Db, config: Config, bundles: BundledPluginStartup) {
  const { reconcileDeployment } = await import("./reconcile.js");
  const { descriptor, manifest } = readStartupDeclaration();
  const result = await reconcileDeployment(db, manifest, {
    apply: true, descriptor, config, singleOwner: true,
    provisionBundledPlugins: () => bundles.ensureManifests(),
  });
  await publishDeploymentBindings(descriptor, result);
  // Reconciliation has verified the explicitly provisioned key against the
  // local encrypted materials. A generated fallback is not a durability signal.
  return { encryptionKeyDurable: descriptor.serverCredentials.encryption !== undefined };
}

export async function publishDeploymentBindings(descriptor: import("./runtime.js").DeploymentDescriptor,
  result: { owner: string; bindings: Record<string, string> }) {
  const target = join(descriptor.home, "instances", descriptor.instance, "deployment-bindings.json");
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomUUID()}`;
  const output = await open(temp, "wx", 0o600);
  try {
    try {
      await output.writeFile(JSON.stringify({ version: 1, owner: result.owner, bindings: result.bindings }, null, 2) + "\n");
      await output.sync();
    } finally { await output.close(); }
    await rename(temp, target);
    const directory = await open(dirname(target), "r");
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { await rm(temp, { force: true }); }
}
