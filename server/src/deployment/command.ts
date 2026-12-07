import { channel } from "node:diagnostics_channel";
import {
  acquireDeploymentLease, applyPendingMigrations, assertDeploymentSchemaCompatible, assertSameDeploymentDatabase,
  createDb, closeRegisteredClients, inspectMigrations, resolveMigrationConnection,
} from "@paperclipai/db";
import { loadConfig } from "../config.js";
import { embeddedDeploymentIdentity, readJson, type DeploymentDescriptor } from "./runtime.js";
import { reconcileDeployment } from "./reconcile.js";
import { assertDeploymentDatabaseBeforeMigrations, publishDeploymentBindings } from "./startup.js";

const startup = channel("paperclip.deployment.startup");

/** Plans/checks never initialize a cluster, migrate, bootstrap or publish files. */
export async function deploymentCommand(command: "plan" | "apply" | "check", descriptor: DeploymentDescriptor) {
  startup.publish({ phase: "database-preflight" });
  const config = loadConfig();
  const apply = command === "apply";
  const manifest = descriptor.manifestFile ? readJson(descriptor.manifestFile)
    : { version: 1, owner: descriptor.instance, companies: {} };
  let stop: (() => Promise<void>) | undefined;
  let release: (() => Promise<void>) | undefined;
  let db: ReturnType<typeof createDb> | undefined;
  let connectionUrl: string | undefined;
  try {
    let url = config.databaseUrl;
    if (!url) {
      if (config.databaseMode === "postgres") throw new Error("External PostgreSQL requires a database credential file");
      const identity = embeddedDeploymentIdentity();
      if (apply) {
        const connection = await resolveMigrationConnection({ ...identity, strictPort: true });
        url = connection.connectionString; stop = connection.stop;
      } else url = identity.url(config.embeddedPostgresPort);
    }
    if (!url) throw new Error("Missing database connection");
    connectionUrl = url;
    if (apply) release = await acquireDeploymentLease(url, () => {
      console.error("Declarative database lease was lost; aborting offline apply");
      process.exit(1);
    });
    const migrationUrl = config.databaseMigrationUrl ?? url;
    if (apply) await assertDeploymentDatabaseBeforeMigrations(url, migrationUrl, { descriptor, manifest });
    else await assertSameDeploymentDatabase(url, migrationUrl);
    await assertDeploymentSchemaCompatible(migrationUrl);
    if (apply) {
      await applyPendingMigrations(migrationUrl);
    } else if ((await inspectMigrations(migrationUrl)).status !== "upToDate") {
      throw new Error("Database requires migrations; plan and check never migrate");
    }
    db = createDb(url);
    startup.publish({ phase: "reconciliation" });
    const result = await reconcileDeployment(db, manifest, { apply, descriptor, config, singleOwner: true });
    if (apply) await publishDeploymentBindings(descriptor, result);
    return { result, exitCode: command === "check" && result.differences.length ? 2 : 0 };
  } finally {
    startup.publish({ phase: "cleanup" });
    if (db && connectionUrl) await closeRegisteredClients(connectionUrl);
    await release?.();
    await stop?.();
    startup.publish({ phase: "cleanup-complete" });
  }
}
