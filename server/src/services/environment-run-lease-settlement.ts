import { and, eq, inArray, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { environmentLeases, environments, heartbeatRuns, nativeRunFinalizations, nativeRunResults, type Db } from "@paperclipai/db";
import { currentControllerBootId } from "./controller-process-identity.js";
import { writeEnvironmentCleanup } from "./environment-cleanup-notifications.js";
import { pendingCleanupMetadataObjectSql } from "./environment-cleanup-state.js";
import { readEnvironmentLeaseController } from "./environment-lease-controller.js";
import { allowLegacyShutdownWorkspaceCleanup } from "./legacy-shutdown-workspace-settlement.js";
import { nativeWorkspaceExportPendingForLease } from "./native-runtime/native-workspace-finalization-state.js";
import { OPERATOR_ATTESTED_PROCESS_SPACE, type OwnerProof } from "./owner-proof.js";
import { OWNER_GONE_ATTESTATION_KEY } from "./recovery/owner-gone-attestation.js";
import type { InProgressRecord, SettleOutcome } from "./recovery/ownership-registry.js";
import { isBuiltinSandboxProvider } from "./sandbox-provider-runtime.js";
import { prepareSandboxStopAndRetain } from "./sandbox-stop-and-retain.js";
import { atlasM3LeaseCanRelease } from "./environment-lease-release-state.js";
import { confirmRefusedStart, inspectPinnedThread, nativeProduct, pinnedNativeHomeEnv, recoverPaperclipAdmission, stopNativeThread } from "@paperclipai/adapter-t3code-local/server";
import { resolveAdmissionLauncher } from "@paperclipai/adapter-t3code-local/admission";
import { atlasExecutionPolicy, atlasLocalWritableRoots, isAtlasT3CodeAdmission } from "../deployment/runtime.js";
import { hostname } from "node:os";
import { isAbsolute } from "node:path";
import { environmentService } from "./environments.js";
import { logger } from "../middleware/logger.js";

/** Failure reason written on a run lease the shared ownership path settled. */
export const ORPHANED_RUN_LEASE_FAILURE_REASON = "orphaned_active_lease_recovered";

const TERMINAL_RUN_STATUSES = ["succeeded", "failed", "cancelled", "timed_out", "interrupted"];
const TERMINAL_NATIVE_PHASES = ["committed", "terminal_failure", "applied"];

type LeaseRow = typeof environmentLeases.$inferSelect;

/** Verify drain before releasing a terminal Atlas checkout. Only Canicode supports guarded Stop. */
export async function recheckHeldAtlasM3Lease(
  db: Db, lease: LeaseRow, verify = inspectPinnedThread, options: { stop?: boolean } = {},
): Promise<boolean> {
  const { heartbeatRunId } = lease;
  let metadata = lease.metadata;
  if (lease.provider !== "local" || !heartbeatRunId || metadata?.atlasM3 !== true) return false;
  const kept = (reason: "missing_receipt" | "wrong_host" | "rpc_failure" | "projection_mismatch" | "active_work") => {
    logger.warn({ leaseId: lease.id, reason }, "Atlas M3 checkout lease retained");
    return false;
  };
  if (typeof metadata.stopVerificationRequired !== "boolean" || typeof metadata.stopVerified !== "boolean") {
    return kept("missing_receipt");
  }
  if (metadata.stopVerificationRequired === false || metadata.stopVerified === true) return false;
  const receipt = metadata.atlasM3StopReceipt;
  if (!receipt || typeof receipt !== "object") return kept("missing_receipt");
  const { threadId, runId, command, baseDir, product, lookup } = receipt as Record<string, unknown>;
  if (typeof command !== "string" || !isAbsolute(command) || typeof baseDir !== "string" || !isAbsolute(baseDir)) {
    return kept("missing_receipt");
  }
  // RPC goes to a daemon on this host. Unlike a PID proof it can survive reboot.
  if (metadata.atlasM3Host !== hostname()) return kept("wrong_host");
  const unchanged = () => and(eq(environmentLeases.id, lease.id), eq(environmentLeases.status, "active"),
    eq(environmentLeases.heartbeatRunId, heartbeatRunId),
    sql`exists (select 1 from ${heartbeatRuns} where ${heartbeatRuns.id} = ${environmentLeases.heartbeatRunId}
      and ${inArray(heartbeatRuns.status, TERMINAL_RUN_STATUSES)})`,
    sql`${environmentLeases.metadata} = ${JSON.stringify(metadata)}::jsonb`);
  const [held] = await db.select({ id: environmentLeases.id }).from(environmentLeases).where(unchanged());
  if (!held) return false;
  let daemonProduct;
  try {
    daemonProduct = nativeProduct(command, {}, product);
  } catch {
    return kept("missing_receipt");
  }
  const bindings = atlasExecutionPolicy()?.admissions ?? [];
  const writableRoots = atlasLocalWritableRoots(bindings);
  if (typeof metadata.atlasM3WorkspacePath === "string") writableRoots.push(metadata.atlasM3WorkspacePath);
  let native;
  for (const binding of bindings) {
    if (!isAtlasT3CodeAdmission(binding) || binding.companyId !== lease.companyId || binding.baseDir !== baseDir ||
        nativeProduct(binding.command, {}, binding.product) !== daemonProduct) continue;
    const env = pinnedNativeHomeEnv(binding.command, baseDir, daemonProduct);
    try {
      const executable = resolveAdmissionLauncher(binding.command, baseDir, writableRoots, env);
      native = { runId: heartbeatRunId, command: binding.command, cwd: baseDir, product: daemonProduct, env, executable };
      break;
    } catch {
      // Another current binding for the same daemon may have a working launcher.
    }
  }
  if (!native) return kept("rpc_failure");
  const deadline = options.stop && native.product === "canicode" ? Date.now() + 15_000 : undefined;
  // Compare the lease and any historical rejection again after the daemon RPC.
  const releaseVerified = (proof: Record<string, unknown>, rejection?: SQL) => db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    const [verified] = await tx.update(environmentLeases).set({
      metadata: { ...metadata, stopVerified: true, atlasM3StopReceipt: proof },
    }).where(and(unchanged(), rejection)).returning({ id: environmentLeases.id });
    if (!verified) return false;
    return await environmentService(tx).releaseLease(lease.id, "released", { cleanupStatus: "success" }) !== null;
  });
  let exact = typeof threadId === "string" && threadId && typeof runId === "string" && runId
    ? { threadId, admittedRunId: runId } : null;
  const recoveringIdentity = exact === null;
  if (!exact && native.product === "canicode" && lookup && typeof lookup === "object") {
    const request = lookup as Record<string, unknown>;
    // Older adapters held rejected starts as if Stop had failed. Only a Board
    // retry may reconcile these, after the signed launch window has expired.
    if (deadline && request.action === "start" && request.requestId === heartbeatRunId &&
        threadId == null && runId == null && typeof metadata.atlasM3WorkspacePath === "string") {
      const failedStart = and(
        eq(heartbeatRuns.id, heartbeatRunId), eq(heartbeatRuns.companyId, lease.companyId),
        eq(heartbeatRuns.status, "failed"), eq(heartbeatRuns.errorCode, "t3code_stop_unverified"),
        eq(heartbeatRuns.exitCode, 1), sql`${heartbeatRuns.signal} is null and ${heartbeatRuns.sessionIdAfter} is null`,
        sql`${heartbeatRuns.finishedAt} < now() - interval '5 minutes'`,
      );
      const [run] = await db.select({ result: heartbeatRuns.resultJson }).from(heartbeatRuns).where(failedStart);
      const result = run?.result;
      if (result?.threadId === null && result.runId === null && result.admittedRunId == null &&
          result.status === null && result.timeoutFired === false && typeof result.stderr === "string" &&
          await confirmRefusedStart({ ...native, cwd: metadata.atlasM3WorkspacePath }, writableRoots,
            result.stderr.trim(), deadline)) {
        return releaseVerified({ ...receipt, refusedBeforeLaunch: true },
          sql`exists (select 1 from ${heartbeatRuns} where ${failedStart}
            and ${heartbeatRuns.resultJson} = ${JSON.stringify(result)}::jsonb)`);
      }
    }
    if (typeof request.requestId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(request.requestId)) {
      const target = request.threadId;
      const payload = request.action === "start" ? { action: "start" as const, requestId: request.requestId }
        : request.action === "send" && typeof target === "string" && target
          ? { action: "send" as const, requestId: request.requestId, threadId: target } : null;
      if (payload) exact = await recoverPaperclipAdmission(native, payload, deadline).catch(() => null);
    }
  }
  if (!exact) return kept("missing_receipt");
  const exactReceipt = { ...(receipt as Record<string, unknown>), command: native.command, executable: native.executable,
    threadId: exact.threadId, runId: exact.admittedRunId };
  let observedDrain = false;
  if (recoveringIdentity) {
    const recovered = { ...metadata, atlasM3StopReceipt: exactReceipt };
    const [persisted] = await db.update(environmentLeases).set({ metadata: recovered })
      .where(unchanged()).returning({ id: environmentLeases.id });
    if (!persisted) return false;
    metadata = recovered;
    const proof = await verify(native, exact.threadId, exact.admittedRunId).catch(() => null);
    if (!proof) return kept("rpc_failure");
    if (proof.stopFailureReason && proof.stopFailureReason !== "active_work") return kept(proof.stopFailureReason);
    observedDrain = proof.stopped && !proof.stopFailureReason;
  }
  if (!observedDrain && deadline !== undefined) {
    const error = await stopNativeThread({ ...native, threadId: exact.threadId, daemonRunId: exact.admittedRunId,
      deadline, budgetSec: 15, pinned: true }).catch(() => "RPC failed");
    if (error) return kept("rpc_failure");
  } else if (!observedDrain) {
    if (recoveringIdentity) return kept("active_work");
    const proof = await verify(native, exact.threadId, exact.admittedRunId).catch(() => null);
    if (!proof) return kept("rpc_failure");
    if (!proof.stopped || proof.stopFailureReason) return kept(proof.stopFailureReason ?? "active_work");
  }
  return releaseVerified(exactReceipt);
}

/**
 * Settle of the `environment_run_lease_active` ownership kind (plan Phase 2).
 *
 * A run's executor writes the terminal run status and then releases the run's
 * environment lease from its `finally`. A crash between the two writes, or a
 * release that skipped the lease, leaves the lease `active` with no holder.
 * Previously a sweep released such a lease once it had been idle for five
 * minutes. The shared reconciler now calls this only after the lease holder
 * (the run while it is active, then the stamped lease holder) is proven gone.
 *
 * The settle compares and swaps on the exact lease row the proof judged: the
 * same run, status `active`, and the same metadata (which holds the holder
 * stamp). It settles ownership only:
 * - a sandbox is stopped and kept (the stop-and-retain intent), never
 *   destroyed: deciding whether its files are still needed is the workspace
 *   preservation obligation, not this one;
 * - a lease without a remote sandbox moves to `pending_cleanup`, as before;
 * - a lease still needed by another obligation is left alone: a pending native
 *   workspace export, a legacy shutdown fence, another live lease on the same
 *   provider resource, or an accepted native result whose settlement can
 *   release the lease (its environment still exists) with the run's own
 *   resource disposition.
 */
export async function settleEnvironmentRunLease(db: Db, record: InProgressRecord,
  context: { now: Date; proof: OwnerProof }): Promise<SettleOutcome> {
  if (!record.runId) return { settled: false, reason: "lease_has_no_run" };
  const runId = record.runId;
  return db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    const [lease] = await tx.select().from(environmentLeases)
      .where(and(eq(environmentLeases.id, record.recordId), eq(environmentLeases.status, "active"),
        eq(environmentLeases.heartbeatRunId, runId)))
      .for("update");
    if (!lease) return { settled: false, reason: "lease_no_longer_active" };
    if (!holderUnchanged(lease, record)) return { settled: false, reason: "owner_changed_since_proof" };
    const [run] = await tx.select({ status: heartbeatRuns.status, controllerBootId: heartbeatRuns.controllerBootId })
      .from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    if (run && !TERMINAL_RUN_STATUSES.includes(run.status)) return { settled: false, reason: "owner_run_active" };
    // The Paperclip process disappearing is not evidence that the M3 daemon stopped.
    const metadata = lease.metadata;
    if (metadata?.atlasM3 === true && (typeof metadata.stopVerificationRequired !== "boolean" ||
        typeof metadata.stopVerified !== "boolean" || (metadata.stopVerificationRequired && !metadata.stopVerified))) {
      return { settled: false, reason: "t3code_stop_unverified" };
    }
    if (record.owner.kind === "run" && !context.proof.localExecutionsKnown
      && await currentBootOwnsRun(tx, lease, run?.controllerBootId ?? null)) {
      // A lease saved before holders were stamped: this boot may be releasing
      // it right now (a hot-restart adoption), so only an earlier boot's
      // lease is released by the run fact alone, unless the caller named every
      // run this process executes.
      return { settled: false, reason: "current_boot_owns_run" };
    }
    const kept = await keptByAnotherObligation(tx, lease);
    if (kept) return { settled: false, reason: kept };

    const recovery = { recoveredOrphanedRunLease: true, ownerProof: context.proof.reason };
    if (await stopsASandbox(tx, lease)) {
      const stopped = await prepareSandboxStopAndRetain(tx, lease, recovery);
      return stopped ? { settled: true, reason: context.proof.reason } : { settled: false, reason: "lease_no_longer_active" };
    }
    // Keep the row's updatedAt, so the pending_cleanup sweep accepts it in the
    // same tick instead of waiting out its own retry backoff.
    const flipped = await writeEnvironmentCleanup(tx, write => write.update(environmentLeases)
      .set({ status: "pending_cleanup", failureReason: ORPHANED_RUN_LEASE_FAILURE_REASON,
        // When the first cleanup attempt became due (the row keeps updatedAt).
        // A scalar or array root reads as an empty object, so the key is top level.
        metadata: sql`${pendingCleanupMetadataObjectSql()} || ${JSON.stringify({
          pendingCleanupRecoveredAtMs: context.now.getTime() })}::jsonb` })
      .where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.status, "active"),
        eq(environmentLeases.heartbeatRunId, runId),
        atlasM3LeaseCanRelease(),
        sql`${environmentLeases.metadata} is not distinct from ${lease.metadata === null ? null : JSON.stringify(lease.metadata)}::jsonb`))
      .returning({ id: environmentLeases.id }), { companyId: lease.companyId, runId, leaseId: lease.id });
    return flipped.length ? { settled: true, reason: context.proof.reason } : { settled: false, reason: "lease_no_longer_active" };
  });
}

/** The proof judged a holder stamp (or its absence, for a legacy row); a lease
 * re-stamped since then belongs to someone else. */
export function holderUnchanged(lease: LeaseRow, record: InProgressRecord): boolean {
  const holder = readEnvironmentLeaseController(lease.metadata);
  if (record.owner.kind === "run") return holder === null;
  if (record.owner.kind !== "process") return false;
  const stamp = record.owner.stamp;
  // The board attested that the unrecorded holder stopped; still no holder stamped since.
  if (stamp.processSpace === OPERATOR_ATTESTED_PROCESS_SPACE) return holder === null && Boolean(lease.metadata?.[OWNER_GONE_ATTESTATION_KEY]);
  return holder !== null && holder.bootId === stamp.bootId && holder.pid === stamp.pid
    && holder.hostHash === stamp.processSpace && holder.processStartedAt === (stamp.processStartedAt ?? null);
}

async function currentBootOwnsRun(tx: Db, lease: LeaseRow, runControllerBootId: string | null): Promise<boolean> {
  const bootId = currentControllerBootId();
  if (runControllerBootId === bootId) return true;
  const [native] = await tx.select({ controllerBootId: nativeRunFinalizations.controllerBootId })
    .from(nativeRunFinalizations).where(and(eq(nativeRunFinalizations.runId, lease.heartbeatRunId!),
      eq(nativeRunFinalizations.companyId, lease.companyId)));
  return native?.controllerBootId === bootId;
}

export function sharesRemoteWorkspaceInsteadOfSandbox(lease: Pick<LeaseRow, "provider" | "metadata">): boolean {
  return lease.provider === "ssh" || lease.metadata?.driver === "ssh";
}

async function keptByAnotherObligation(tx: Db, lease: LeaseRow): Promise<string | null> {
  if (await nativeWorkspaceExportPendingForLease(tx, lease, { destructive: false })) return "workspace_export_pending";
  if (!(await allowLegacyShutdownWorkspaceCleanup(tx, lease))) return "legacy_shutdown_fence";
  // One provider resource id names one physical sandbox; another live lease
  // on it still owns that sandbox.
  if (lease.provider && lease.providerLeaseId && !sharesRemoteWorkspaceInsteadOfSandbox(lease)) {
    const [other] = await tx.select({ id: environmentLeases.id }).from(environmentLeases).where(and(
      ne(environmentLeases.id, lease.id), eq(environmentLeases.provider, lease.provider),
      eq(environmentLeases.providerLeaseId, lease.providerLeaseId),
      inArray(environmentLeases.status, ["active", "retained", "pending_cleanup"]))).limit(1);
    if (other) return "provider_resource_shared";
  }
  // An accepted native result is finalized and then releases this lease with
  // the run's resource disposition (native environment settlement).
  const [accepted] = await tx.select({ runId: nativeRunFinalizations.runId }).from(nativeRunFinalizations)
    .innerJoin(nativeRunResults, and(eq(nativeRunResults.id, nativeRunFinalizations.resultId),
      eq(nativeRunResults.runId, nativeRunFinalizations.runId), eq(nativeRunResults.companyId, nativeRunFinalizations.companyId),
      eq(nativeRunResults.schemaStatus, "accepted")))
    .where(and(eq(nativeRunFinalizations.runId, lease.heartbeatRunId!), eq(nativeRunFinalizations.companyId, lease.companyId),
      or(notInArray(nativeRunFinalizations.phase, TERMINAL_NATIVE_PHASES), eq(nativeRunFinalizations.phase, "committed"),
        and(eq(nativeRunFinalizations.phase, "terminal_failure"),
          sql`${nativeRunFinalizations.failureDetail} ? 'workspaceFinalizeAttempt'`)))).limit(1);
  // Native settlement releases through the lease's environment; with the
  // environment row gone it skips the lease, so this settle must not wait.
  if (accepted && lease.environmentId) {
    const [environment] = await tx.select({ id: environments.id }).from(environments)
      .where(eq(environments.id, lease.environmentId));
    if (environment) return "native_result_settles_lease";
  }
  return null;
}

/** A sandbox lease whose stop can be dispatched from the recorded lease alone
 * (the same pins the stop-only cleanup requires). */
async function stopsASandbox(tx: Db, lease: LeaseRow): Promise<boolean> {
  if (!lease.provider || lease.provider === "local" || !lease.providerLeaseId) return false;
  let driver = typeof lease.metadata?.driver === "string" ? lease.metadata.driver : null;
  if (!driver && lease.environmentId) {
    const [environment] = await tx.select({ driver: environments.driver }).from(environments)
      .where(eq(environments.id, lease.environmentId));
    driver = environment?.driver ?? null;
  }
  if ((driver ?? "sandbox") !== "sandbox") return false;
  const plugin = lease.metadata?.pluginId;
  if (isBuiltinSandboxProvider(lease.provider)) return plugin == null && !lease.metadata?.sandboxProviderPlugin;
  return typeof plugin === "string" && plugin.length > 0;
}
