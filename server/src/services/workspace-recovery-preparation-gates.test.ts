import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { agentWakeupRequests, heartbeatRuns } from "@paperclipai/db";
import type { AdapterSandboxExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { db, interruptedRemotePreparation, run, useWorkspaceRecoveryFixture } from "./__tests__/workspace-recovery-fixture.js";
import { readFreshWorkspaceReadiness } from "./fresh-workspace-continuation.js";
import { heartbeatService } from "./heartbeat.js";
import { requestTaskRetry } from "./task-retry.js";
import { recoverRetainedWorkspace } from "./workspace-recovery.js";

const targets = vi.hoisted(() => new Map<string, AdapterSandboxExecutionTarget>());
vi.mock("./environment-execution-target.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./environment-execution-target.js")>();
  return { ...actual, resolveEnvironmentExecutionTarget: async (input: Parameters<typeof actual.resolveEnvironmentExecutionTarget>[0]) =>
    (input.leaseId ? targets.get(input.leaseId) : undefined) ?? actual.resolveEnvironmentExecutionTarget(input) };
});

describe("automatic retained workspace recovery", () => {
  useWorkspaceRecoveryFixture(targets);

  it("uses a pending Retry as the sole successor after interrupted preparation recovers", async () => {
    const f = await interruptedRemotePreparation();
    const receipt = await requestTaskRetry({ db, companyId: f.companyId, issueId: f.issueId,
      actorId: "local-board", actorSource: "local_implicit", observedRunId: f.runId, idempotencyKey: randomUUID() });
    await recoverRetainedWorkspace(f.input);
    const heartbeat = heartbeatService(db);
    const source = await run(f.runId);
    // Force the interleaving where Retry consumes the wake before recovery scans it.
    await heartbeat.resumeTaskRetry(f.companyId, receipt.requestId!);
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, receipt.requestId!));
    expect(wake).toMatchObject({ status: "coalesced", runId: expect.any(String) });
    await heartbeat.resumeRemoteStopComments(source);
    const successors = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, f.companyId),
      inArray(heartbeatRuns.status, ["queued", "scheduled_retry"])));
    expect(successors).toHaveLength(1);
    expect(successors[0]).toMatchObject({ id: wake.runId, status: "queued" });
    expect(await readFreshWorkspaceReadiness(db, successors[0])).toMatchObject({ mode: "resume_preserved_workspace" });
  }, 30_000);
});
