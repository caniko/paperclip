import { randomUUID } from "node:crypto";
import { it, expect, vi } from "vitest";
import { deploymentDescriptorSchema, deploymentEnvironment, type AtlasT3CodeAdmission } from "../../deployment/runtime.js";
import { acquireAtlasExecution } from "./atlas-execution.js";

it("rejects an uncommissioned Canicode run before it can reserve or release a lease", async () => {
  const base = { version: 1, home: "/controller", instance: "one", configFile: "/config.json" };
  const binding: AtlasT3CodeAdmission = {
    companyId: randomUUID(), agentId: randomUUID(), environmentId: randomUUID(), adapterType: "t3code_local",
    command: "/bin/canicode", product: "canicode", baseDir: "/controller", provider: "ohmypi",
    model: "openai-codex/gpt-6.3-astra", options: { thinking: "medium" }, allowedWorkspaceRoots: ["/work"],
  };
  const acquireLease = vi.fn(), releaseLease = vi.fn();
  deploymentEnvironment(deploymentDescriptorSchema.parse({ ...base, executionProfile: "atlas-ssh",
    atlasExecutionPolicy: { admissions: [] } }), {});
  try {
    await expect(acquireAtlasExecution({ binding, runId: randomUUID(), issueId: randomUUID(),
      workspace: { issue: undefined, projectId: randomUUID(), projectWorkspaceId: null,
        canonicalSourcePath: "/work", cwd: "/work", checkoutKey: "/work", strategy: "project_primary",
        worktreeParentDir: null, gitOwnerRoot: null, baseRef: null, branchTemplate: null },
      environments: { acquireLease, releaseLease, getById: vi.fn().mockResolvedValue({
        id: binding.environmentId, status: "active", driver: "local", config: { capacity: { maxConcurrentRuns: 4 } },
      }) },
    })).rejects.toThrow("requires a pinned native policy");
    expect(acquireLease).not.toHaveBeenCalled();
    expect(releaseLease).not.toHaveBeenCalled();
  } finally {
    deploymentEnvironment(deploymentDescriptorSchema.parse(base), {});
  }
});
