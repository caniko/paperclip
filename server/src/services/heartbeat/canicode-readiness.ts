import { readFile } from "node:fs/promises";
import { and, eq, inArray, sql } from "drizzle-orm";
import { agents, environments, environmentLeases, type Db } from "@paperclipai/db";
import { atlasExecutionPolicy, isAtlasT3CodeAdmission } from "../../deployment/runtime.js";
import { HttpError } from "../../errors.js";
import { atlasAdmissionForAgent } from "./atlas-execution.js";
import { evaluateCanicode, withinCanicodeAssignment } from "./canicode-policy.js";

// A negative scheduling hint, never a launch grant. Real admission and the
// reservation transaction both repeat native checks with the actual run id.
type RouteIndex = { tasks: Set<string>; qualified: Set<string> };
const routes = new WeakMap<object, Promise<RouteIndex>>();
const probes = new WeakMap<object, Map<string, { until: number; ready: Promise<boolean> }>>();

function routeIndex(policy: object, file: string) {
  const cached = routes.get(policy);
  if (cached) return cached;
  const index = readFile(file, "utf8").then(body => {
    const data = JSON.parse(body) as { tasks?: object; qualifications: { agentId: string; projectId: string }[] };
    return {
      tasks: new Set(Object.keys(data.tasks ?? {})),
      qualified: new Set(data.qualifications.map(row => `${row.agentId}:${row.projectId}`)),
    };
  });
  routes.set(policy, index);
  void index.catch(() => routes.delete(policy));
  return index;
}

export function usesCanicode(agent: Pick<typeof agents.$inferSelect, "companyId" | "id" | "adapterType">) {
  return agent.adapterType === "t3code_local" && Boolean(atlasExecutionPolicy()?.admissions.some(binding =>
    isAtlasT3CodeAdmission(binding) && binding.companyId === agent.companyId && binding.agentId === agent.id && binding.product === "canicode"));
}

export async function canicodeRoute(agent: Parameters<typeof atlasAdmissionForAgent>[0], projectId: string | null,
  runId: string, issueId: string | null) {
  if (!projectId || !issueId) return "missing_project";
  const policy = atlasExecutionPolicy()?.nativePolicy;
  if (!policy?.file || !policy.executable) return "policy_unavailable";
  try {
    const binding = atlasAdmissionForAgent(agent, agent.companyId);
    if (!binding || !isAtlasT3CodeAdmission(binding)) return "binding_mismatch";
    if (!withinCanicodeAssignment(binding, projectId, issueId)) return "route_not_qualified";
    // The pinned policy is immutable. Missing grants need no process; a
    // matching grant still needs the native decision. Exceptions key by run.
    const index = await routeIndex(policy, policy.file);
    if (!index.qualified.has(`${agent.id}:${projectId}`)) return "route_not_qualified";
    const specific = index.tasks.has(runId);
    const cache = probes.get(binding) ?? new Map<string, { until: number; ready: Promise<boolean> }>();
    let probe = specific ? undefined : cache.get(projectId);
    if (!probe || probe.until <= Date.now()) {
      probe = { until: Date.now() + 60_000, ready: evaluateCanicode(binding, projectId, runId, issueId)
        .then(() => true, error => {
          if (error instanceof HttpError) return false;
          throw error;
        }) };
      if (!specific) {
        cache.set(projectId, probe);
        probes.set(binding, cache);
      }
    }
    return await probe.ready ? null : "route_not_qualified";
  } catch (error) {
    if (error instanceof HttpError) return "binding_mismatch";
    return "policy_unavailable";
  }
}

export async function canicodeCapacity(db: Db, environmentId: string | null) {
  if (!environmentId) return null;
  const [row] = await db.select({ config: environments.config,
    occupied: sql<number>`(select count(*)::int from ${environmentLeases} where ${environmentLeases.environmentId} = ${environments.id}
      and ${inArray(environmentLeases.status, ["active", "pending_cleanup"])})`,
  }).from(environments).where(and(eq(environments.id, environmentId), eq(environments.driver, "local"), eq(environments.status, "active")));
  if (!row) return null;
  const capacity = (row.config?.capacity as { maxConcurrentRuns?: unknown } | undefined)?.maxConcurrentRuns;
  const total = typeof capacity === "number" && Number.isFinite(capacity) ? Math.max(1, Math.min(4, Math.floor(capacity))) : 1;
  return { total, available: Math.max(0, total - row.occupied) };
}
