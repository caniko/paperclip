import { agents, environments, heartbeatRuns, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { and, eq, notInArray, sql } from "drizzle-orm";
import { maxConcurrentRunsSql } from "./timer-policy.js";
import { canicodeCapacity, usesCanicode } from "./canicode-readiness.js";

export class AgentRunSlotsFull extends Error {
  constructor(readonly agentId: string, readonly running: number, readonly limit: number) {
    super("The agent already runs as many runs at once as it allows.");
    this.name = "AgentRunSlotsFull";
  }
}

type ClaimingRun = Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId" | "retryOfRunId" | "contextSnapshot">;

export async function assertAgentRunSlotFree(tx: Pick<Db, "select">, run: ClaimingRun) {
  const previousRunId = (run.contextSnapshot as Record<string, unknown> | null)?.previousRunId;
  const replaced = [run.id, run.retryOfRunId, typeof previousRunId === "string" ? previousRunId : null]
    .filter((id): id is string => typeof id === "string" && isUuidLike(id));
  const [running] = await tx.select({ count: sql<number>`count(*)::int` }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.agentId, run.agentId), eq(heartbeatRuns.status, "running"),
    notInArray(heartbeatRuns.id, replaced)));
  const [agent] = await tx.select({ limit: maxConcurrentRunsSql(), id: agents.id, companyId: agents.companyId,
    adapterType: agents.adapterType, defaultEnvironmentId: agents.defaultEnvironmentId }).from(agents)
    .where(and(eq(agents.id, run.agentId), eq(agents.companyId, run.companyId)));
  if (!agent) return;
  const count = Number(running?.count ?? 0);
  const limit = Number(agent.limit);
  if (count >= limit) throw new AgentRunSlotsFull(run.agentId, count, limit);
  if (usesCanicode(agent) && agent.defaultEnvironmentId) {
    // Agent locks do not serialize peers. Take the reservation row lock,
    // then read a fresh snapshot including claims not yet backed by leases.
    await tx.select({ id: environments.id }).from(environments)
      .where(eq(environments.id, agent.defaultEnvironmentId)).for("no key update");
    const capacity = await canicodeCapacity(tx, agent.defaultEnvironmentId, "dispatch");
    if (capacity?.available === 0) throw new AgentRunSlotsFull(run.agentId, capacity.total, capacity.total);
  }
}
