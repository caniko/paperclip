import { and, eq, lte, or, sql } from "drizzle-orm";
import { environmentLeases, type Db } from "@paperclipai/db";
import type { ProviderResourceDisposition } from "./environment-runtime.js";
import { ENVIRONMENT_CLEANUP_RETRY_MS, pendingCleanupDeadlineSql } from "./environment-cleanup-state.js";

// Missing proof on a legacy Atlas M3 run is unverified, not permission to release.
export function atlasM3LeaseCanRelease() {
  return sql`(${environmentLeases.metadata}->'atlasM3' is distinct from 'true'::jsonb
    or (jsonb_typeof(${environmentLeases.metadata}->'stopVerificationRequired') = 'boolean'
      and jsonb_typeof(${environmentLeases.metadata}->'stopVerified') = 'boolean'
      and (${environmentLeases.metadata}->'stopVerificationRequired' = 'false'::jsonb
        or ${environmentLeases.metadata}->'stopVerified' = 'true'::jsonb))) is true`;
}

export function pendingRunLeaseReleaseCondition(destroy: boolean) {
  return and(atlasM3LeaseCanRelease(), or(eq(environmentLeases.status, "active"),
    and(eq(environmentLeases.status, "pending_cleanup"),
      sql`(${environmentLeases.metadata} ? 'nativeWorkspaceExportResume' or ${environmentLeases.metadata} ? 'sandboxStopAndRetain')`),
    destroy ? and(eq(environmentLeases.status, "retained"), eq(environmentLeases.cleanupStatus, "failed")) : undefined));
}

export function runLeaseReleaseDeadlineSql(now = Date.now()) {
  return sql`case when ${environmentLeases.status} = 'pending_cleanup' then greatest(
    extract(epoch from ${environmentLeases.updatedAt}) * 1000 + ${ENVIRONMENT_CLEANUP_RETRY_MS},
    ${pendingCleanupDeadlineSql(now)}) else 0 end`;
}

export function dueRunLeaseReleaseCondition(now = Date.now()) {
  return lte(runLeaseReleaseDeadlineSql(now), now);
}

export async function nextRunLeaseReleaseAt(db: Db, companyId: string, runId: string,
  disposition: ProviderResourceDisposition): Promise<number | null> {
  const [row] = await db.select({ due: sql<string | null>`min(${runLeaseReleaseDeadlineSql()})` }).from(environmentLeases)
    .where(and(eq(environmentLeases.companyId, companyId), eq(environmentLeases.heartbeatRunId, runId),
      pendingRunLeaseReleaseCondition(disposition === "destroy")));
  return row?.due == null ? null : Number(row.due);
}
