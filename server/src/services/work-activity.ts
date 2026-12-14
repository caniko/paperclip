import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { agents, automaticRunBrakes, companies, environmentLeases, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { notFound } from "../errors.js";
import { evaluateAgentInvokability } from "./agent-invokability.js";
import { executionIssueCondition } from "./issue-visibility.js";
import { issueService } from "./issues.js";
import { canicodeCapacity, canicodeRoute, usesCanicode } from "./heartbeat/canicode-readiness.js";
import { isProcessRunAdmissionClosed } from "./heartbeat/run-admission.js";
import { readTaskDrain } from "./task-admission.js";
import { readQueueRefusal } from "./heartbeat/queue-refusals.js";

const DAY = 86_400_000;
const LIMIT = 2_000;

// A company total is never a substitute for issue visibility. Apply the same
// predicate to the seed and both sides of every retry link before counting.
async function dailyActivity(db: Db, companyId: string, readable: SQL, now: number) {
  const start = new Date(Math.floor(now / DAY) * DAY - 13 * DAY).toISOString();
  const days = await db.execute<{ date: string; succeeded: number; failed: number; recovered: number;
    retries: number; waits: number; completed: number }>(sql`
    with recursive visible as (
      select id, completed_at, status from issues where company_id = ${companyId} and ${readable}
    ), runs as (
      select r.id, r.status, r.error_code, r.retry_of_run_id, (r.created_at at time zone 'UTC')::date as day
      from heartbeat_runs r left join visible i on i.id = r.issue_id
      where r.company_id = ${companyId} and r.created_at >= ${start}::timestamptz
        and (i.id is not null or (r.scope_kind = 'company' and r.issue_id is null))
    ), recovered(id) as (
      select retry_of_run_id from runs where status = 'succeeded' and retry_of_run_id is not null
      union select r.retry_of_run_id from runs r join recovered x on x.id = r.id where r.retry_of_run_id is not null
    ), counts as (
      select day, count(*) filter (where status = 'succeeded')::int as succeeded,
        count(*) filter (where status in ('failed','timed_out') and x.id is null)::int as failed,
        count(*) filter (where status in ('failed','timed_out','interrupted') and x.id is not null)::int as recovered,
        count(*) filter (where retry_of_run_id is not null and error_code is distinct from 'workspace_busy')::int as retries,
        count(*) filter (where error_code = 'workspace_busy')::int as waits
      from runs r left join recovered x on x.id = r.id group by day
    ), done as (
      select (completed_at at time zone 'UTC')::date as day, count(*)::int as completed from visible
      where status = 'done' and completed_at >= ${start}::timestamptz group by day
    )
    select to_char(day, 'YYYY-MM-DD') as date, coalesce(succeeded,0) as succeeded, coalesce(failed,0) as failed,
      coalesce(recovered,0) as recovered, coalesce(retries,0) as retries, coalesce(waits,0) as waits,
      coalesce(completed,0) as completed
    from (select ${start}::date + generate_series(0,13) as day) d
    left join counts using(day) left join done using(day) order by day`);
  return Array.from(days);
}

export async function workActivity(db: Db, companyId: string, readCondition: SQL, now = Date.now()) {
  const [company] = await db.select({ id: companies.id, name: companies.name, prefix: companies.issuePrefix, status: companies.status })
    .from(companies).where(eq(companies.id, companyId));
  if (!company) throw notFound("Company not found");
  const readable = and(executionIssueCondition(), readCondition)!;
  const since = new Date(now - DAY).toISOString();
  const staff = await db.select().from(agents).where(eq(agents.companyId, companyId));
  const byId = new Map(staff.map(agent => [agent.id, agent]));
  const [counts] = await db.select({
    blocked: sql<number>`count(*) filter (where ${issues.status} = 'blocked')::int`,
    review: sql<number>`count(*) filter (where ${issues.status} = 'in_review')::int`,
    completed: sql<number>`count(*) filter (where ${issues.status} = 'done' and ${issues.completedAt} >= ${since}::timestamptz)::int`,
    lastCompleted: sql<string | null>`max(${issues.completedAt}) filter (where ${issues.status} = 'done')`,
  }).from(issues).where(and(eq(issues.companyId, companyId), readable));
  // Assigned work without a run is demand, but only the recovery sweep can
  // establish that it may be resumed. Never call that time actionable idle.
  const unqueued = await db.select({
    agentId: issues.assigneeAgentId, projectId: issues.projectId,
    count: sql<number>`count(*)::int`,
  }).from(issues).where(and(eq(issues.companyId, companyId), readable, inArray(issues.status, ["todo", "in_progress"]),
    sql`not exists (select 1 from heartbeat_runs r where r.company_id = ${companyId} and r.issue_id = ${issues.id}
      and r.status in ('queued','running','scheduled_retry'))`))
    .groupBy(issues.assigneeAgentId, issues.projectId);
  const byAgent = await db.select({
    id: heartbeatRuns.agentId,
    succeeded: sql<number>`count(*) filter (where ${heartbeatRuns.status} = 'succeeded')::int`,
    failed: sql<number>`count(*) filter (where ${heartbeatRuns.status} in ('failed','timed_out'))::int`,
  }).from(heartbeatRuns).innerJoin(issues, and(eq(issues.id, heartbeatRuns.issueId), eq(issues.companyId, companyId)))
    .where(and(eq(heartbeatRuns.companyId, companyId), readable, sql`${heartbeatRuns.finishedAt} >= ${since}::timestamptz`))
    .groupBy(heartbeatRuns.agentId);
  const outcomes = new Map(byAgent.map(row => [row.id, row]));
  const periods = await db.select({
    runId: heartbeatRuns.id, agentId: heartbeatRuns.agentId, issue: issues.identifier,
    admitted: sql<string | null>`${environmentLeases.metadata}->>'providerAdmittedAt'`,
    stopped: sql<string | null>`${environmentLeases.metadata}->>'providerStoppedAt'`,
    active: sql<boolean>`${environmentLeases.status} = 'active' and ${heartbeatRuns.status} = 'running'
      and ${environmentLeases.metadata}->>'stopVerified' = 'false'`,
    held: sql<boolean>`${environmentLeases.status} in ('active','pending_cleanup') and ${heartbeatRuns.status} <> 'running'`,
  }).from(environmentLeases).innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, environmentLeases.heartbeatRunId),
    eq(heartbeatRuns.companyId, companyId))).innerJoin(issues, and(eq(issues.id, heartbeatRuns.issueId), eq(issues.companyId, companyId)))
    .where(and(eq(environmentLeases.companyId, companyId), readable,
      sql`(${environmentLeases.releasedAt} is null or ${environmentLeases.releasedAt} >= ${since}::timestamptz)`))
    .orderBy(desc(environmentLeases.createdAt)).limit(LIMIT + 1);
  const executions = periods.flatMap(row => {
    const start = Date.parse(row.admitted ?? "");
    const end = row.active && !row.stopped ? now : Date.parse(row.stopped ?? "");
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || end < now - DAY) return [];
    return [{ runId: row.runId, agentId: row.agentId, issue: row.issue, start, end: row.active && !row.stopped ? null : end }];
  });
  const running = new Set(executions.filter(row => row.end === null).map(row => row.runId));
  const queue = await db.select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId, issueId: issues.id,
    issue: issues.identifier, projectId: issues.projectId, createdAt: heartbeatRuns.createdAt, status: heartbeatRuns.status,
    source: heartbeatRuns.invocationSource, retry: heartbeatRuns.scheduledRetryReason, taskStatus: issues.status,
    held: sql<boolean>`exists (select 1 from issue_tree_hold_members m join issue_tree_holds h on h.id = m.hold_id
      where m.issue_id = ${issues.id} and h.company_id = ${companyId} and h.status = 'active' and h.mode = 'pause' and not m.skipped)`,
  }).from(heartbeatRuns).innerJoin(issues, and(eq(issues.id, heartbeatRuns.issueId), eq(issues.companyId, companyId)))
    .where(and(eq(heartbeatRuns.companyId, companyId), readable, inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"])))
    .orderBy(heartbeatRuns.createdAt, heartbeatRuns.id).limit(LIMIT + 1);
  const dependencies = queue.length ? await issueService(db).listDependencyReadiness(companyId, [...new Set(queue.map(row => row.issueId))]) : null;
  const [automatic] = await db.select({ state: automaticRunBrakes.state }).from(automaticRunBrakes)
    .where(eq(automaticRunBrakes.companyId, companyId));
  const draining = isProcessRunAdmissionClosed() || readTaskDrain(new Date(now)) !== null;
  const environments = [...new Set(staff.filter(usesCanicode).map(agent => agent.defaultEnvironmentId))];
  const capacity = environments.length === 1 ? await canicodeCapacity(db, environments[0]!) : null;
  const reasons = new Map<string, number>();
  for (const row of unqueued) {
    const agent = row.agentId && byId.get(row.agentId);
    const reason = !agent ? "unassigned" : !evaluateAgentInvokability(agent, staff).invokable ? "agent_held"
      : !row.projectId && usesCanicode(agent) ? "missing_project" : "awaiting_assignment_recovery";
    reasons.set(reason, (reasons.get(reason) ?? 0) + row.count);
  }
  const pending = [];
  const ready = new Set<string>();
  for (const row of queue) {
    if (running.has(row.id)) continue;
    const agent = byId.get(row.agentId);
    let reason: string | null = null;
    if (row.status === "running") reason = "preparing";
    else if (row.status === "scheduled_retry") reason = row.retry ?? "scheduled_retry";
    else if (draining || company.status !== "active" || row.held) reason = "paused";
    else if (!agent || agent.lifecycleHolds.length || !evaluateAgentInvokability(agent, staff).invokable) reason = "agent_held";
    else if (!["todo", "in_progress"].includes(row.taskStatus)) reason = row.taskStatus;
    else if (dependencies?.get(row.issueId)?.isDependencyReady === false) reason = "dependencies";
    else if (automatic?.state === "open" && row.source === "automation") reason = "automatic_work_paused";
    else if (!usesCanicode(agent)) reason = "unknown_capacity";
    else reason = readQueueRefusal(db, row.id, now) ?? await canicodeRoute(agent, row.projectId, row.id, row.issueId);
    if (!reason) {
      ready.add(row.issueId);
      reason = !capacity ? "unknown_capacity" : capacity.available ? "ready" : "capacity";
    }
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    if (pending.length < 20) pending.push({ runId: row.id, agentId: row.agentId, issue: row.issue, since: row.createdAt.getTime(), reason });
  }
  const partial = queue.length > LIMIT || periods.length > LIMIT;
  const paused = company.status !== "active" || draining || (staff.length > 0 && staff.every(agent => !evaluateAgentInvokability(agent, staff).invokable));
  const state = running.size ? "executing" : partial ? "unknown" : paused ? "paused" : reasons.has("preparing") ? "preparing"
    : ready.size ? !capacity ? "unknown" : capacity.available ? "idle" : "capacity"
    : reasons.has("route_not_qualified") || reasons.has("binding_mismatch") || reasons.has("missing_project") ? "uncommissioned"
    : reasons.has("unknown_capacity") || reasons.has("policy_unavailable") ? "unknown"
    : reasons.size || counts!.blocked || counts!.review ? "blocked" : "no_demand";
  return { ...company, sampledAt: now, state, partial, capacity: capacity && { ...capacity, id: environments[0] },
    ready: ready.size, queued: queue.filter(row => row.status === "queued").length,
    blocked: counts!.blocked, review: counts!.review, completed: counts!.completed,
    lastCompleted: counts!.lastCompleted ? new Date(counts!.lastCompleted).getTime() : null,
    held: periods.filter(row => row.held).length, agents: staff.map(({ id, name, status }) => ({
      id, name, status, succeeded: outcomes.get(id)?.succeeded ?? 0, failed: outcomes.get(id)?.failed ?? 0,
    })),
    reasons: Object.fromEntries(reasons), pending, executions, days: await dailyActivity(db, companyId, readable, now) };
}
