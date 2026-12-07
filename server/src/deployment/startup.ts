import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { deploymentResources, instanceSettings, type Db } from "@paperclipai/db";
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

/** Under the startup lease, refuse a foreign database even if it would otherwise be migrated. */
export async function assertDeploymentDatabaseBeforeMigrations(db: Db) {
  const { descriptor, manifest } = readStartupDeclaration();
  const { owner } = deploymentManifestSchema.parse(manifest);
  const [tables] = await db.execute<{ identity: boolean; ledger: boolean }>(sql`
    select to_regclass('instance_settings') is not null as identity,
           to_regclass('deployment_resources') is not null as ledger
  `);
  if (tables?.identity) {
    const [identity] = await db.select({ general: instanceSettings.general }).from(instanceSettings)
      .where(eq(instanceSettings.singletonKey, "deployment"));
    assertDeploymentIdentity(identity?.general, descriptor.instance, owner);
  }
  if (tables?.ledger) {
    const [foreign] = await db.select({ owner: deploymentResources.owner }).from(deploymentResources)
      .where(ne(deploymentResources.owner, owner)).limit(1);
    if (foreign) throw new DeploymentPolicyError("ownerMismatch");
  }
}

export async function reconcileDeploymentOnStartup(db: Db, config: Config, bundles: BundledPluginStartup) {
  const { reconcileDeployment } = await import("./reconcile.js");
  const { descriptor, manifest } = readStartupDeclaration();
  const result = await reconcileDeployment(db, manifest, {
    apply: true, descriptor, config, singleOwner: true,
    provisionBundledPlugins: (tx) => bundles.ensureManifests(undefined, undefined, tx),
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
