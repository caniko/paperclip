import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { agents, environmentLeases, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { atlasExecutionPolicy, type AtlasT3CodeAdmission } from "../../deployment/runtime.js";
import { forbidden } from "../../errors.js";
import { EnvironmentCapacityExhaustedError } from "../environments.js";

const run = promisify(execFile);
const decision = z.object({
  ready: z.boolean(), receipt: z.string().min(1), canDelegate: z.boolean(),
  permissions: z.enum(["read_only", "scoped_edit"]), pool: z.string(),
  provider: z.string().min(1),
  task: z.object({ options: z.record(z.string(), z.string()), receipt: z.string().min(1) }).strict().optional(),
}).strict();

interface Queue {
  occupied: (string | null)[];
  ready: { runId: string; agentId: string; projectId: string | null; ageSeconds: number }[];
  runId: string;
}

// A controller restriction can narrow a native project grant, never replace it.
export function withinCanicodeAssignment(binding: AtlasT3CodeAdmission, projectId: string | null, issueId: string | null) {
  const scope = binding.assignedWorktrees;
  return !scope || (projectId === scope.projectId && issueId !== null && scope.issueIds.includes(issueId));
}

// The controller transports observed facts. Only the pinned native helper decides
// eligibility, capacity and delegation; a missing/old helper is not a fallback.
export async function evaluateCanicode(
  binding: AtlasT3CodeAdmission, projectId: string | null, runId: string, issueId: string | null, queue?: Queue,
) {
  if (!withinCanicodeAssignment(binding, projectId, issueId)) throw forbidden("Canicode assignment not commissioned");
  const policy = atlasExecutionPolicy()?.nativePolicy;
  if (!policy?.executable || !policy.file || !projectId) throw forbidden("Canicode requires a pinned native policy and Board project");
  const { companyId, agentId, environmentId, command, adapterType, provider, model, options } = binding;
  const request = { companyId, agentId, environmentId, command, adapterType, provider, model, options,
    projectId, runId, issueId, mode: "standard" };
  const process = run(policy.executable, ["paperclip-policy", "--policy", policy.file], {
    env: {}, timeout: 2000, maxBuffer: 8192, encoding: "utf8",
  });
  const { stdout } = await Promise.all([
    process, pipeline([JSON.stringify({ ...request, queue })], process.child.stdin!),
  ]).then(([result]) => result, (error: { stderr?: string }) => {
    throw forbidden(`Canicode policy rejected prelaunch: ${error.stderr?.trim() || "decision unavailable"}`);
  });
  const result = decision.parse(JSON.parse(stdout));
  if (!result.ready) throw new EnvironmentCapacityExhaustedError(environmentId);
  const snapshot = createHash("sha256").update(JSON.stringify([policy, binding, projectId, runId, issueId, result])).digest("hex");
  return {
    snapshot, canDelegate: result.canDelegate, permissions: result.permissions,
    binding: { ...binding, provider: result.provider, ...(result.task ? { options: result.task.options } : {}) },
    taskSnapshot: result.task ? snapshot : undefined,
  };
}

// Called under the same environment lock as lease insertion. Only runnable
// controllers already attempting admission contend; queued tickets hold nothing.
async function contenders(tx: Db, environmentId: string, runId: string) {
  const occupied = await tx.select({ agentId: sql<string | null>`${environmentLeases.metadata}->>'agentId'` })
    .from(environmentLeases).where(and(eq(environmentLeases.environmentId, environmentId),
      inArray(environmentLeases.status, ["active", "pending_cleanup"])));
  const ready = await tx.select({
    runId: heartbeatRuns.id, agentId: agents.id, projectId: issues.projectId,
    ageSeconds: sql<number>`greatest(0, floor(extract(epoch from (now() - ${heartbeatRuns.createdAt}))))::int`,
  }).from(heartbeatRuns)
    .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, heartbeatRuns.companyId)))
    .innerJoin(issues, and(eq(issues.companyId, heartbeatRuns.companyId),
      sql`${issues.id}::text = coalesce(${heartbeatRuns.issueId}::text, ${heartbeatRuns.nativeIssueId}::text, ${heartbeatRuns.contextSnapshot}->>'issueId')`))
    .leftJoin(environmentLeases, and(eq(environmentLeases.heartbeatRunId, heartbeatRuns.id),
      inArray(environmentLeases.status, ["active", "pending_cleanup"])))
    // Admission precedes the transition to running. A recoverable setup error
    // must not exclude an otherwise invokable worker from its own reservation.
    .where(and(eq(agents.defaultEnvironmentId, environmentId), inArray(agents.status, ["active", "idle", "running", "error"]),
      eq(heartbeatRuns.status, "running"), isNull(environmentLeases.id)));
  return { occupied: occupied.map(row => row.agentId), ready: ready.filter(row => row.projectId !== null), runId };
}

export function checkCanicodeCapacity(
  binding: AtlasT3CodeAdmission, projectId: string | null, runId: string, issueId: string | null, snapshot: string,
) {
  return async (tx: Db) => {
    const queue = await contenders(tx, binding.environmentId, runId);
    if (!queue.ready.some(row => row.runId === runId)) throw forbidden("Canicode run no longer eligible");
    const current = await evaluateCanicode(binding, projectId, runId, issueId, queue);
    if (current.snapshot !== snapshot) throw forbidden("Canicode policy changed during reservation");
  };
}
