import { assertProviderApiPlacementPolicy, resolveProviderApiPlacement } from "../native-runtime/provider-api-placement.js";
import { heartbeatExternalProvider, nativeExecutionUsesTaskWorkspace } from "./external-provider.js";
import { heartbeatRuns, issues, type Db, type agents } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { readGitCacheExpiration } from "../git-workspace-restoration.js";
import { readRemoteWorkspaceAuthority, type ExecutionWorkspace, type InstanceSettings, type IssueExecutionWorkspaceSettings, type ProjectExecutionWorkspacePolicy } from "@paperclipai/shared";
import { parseObject } from "../../adapters/utils.js";
import { logger } from "../../middleware/logger.js";
import { parseNativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import { isExecutionForcedToKubernetes } from "../execution-allowlist.js";
import { parseExecutionPolicyBootstrapEnv } from "../execution-policy-bootstrap.js";
import {
  parseIssueExecutionWorkspaceSettings,
  resolveEffectiveWorkspaceStrategyType,
  resolveExecutionWorkspaceEnvironmentId,
  resolveExecutionWorkspaceMode,
  resolveSharedWorkspaceConcurrency,
  type ParsedExecutionWorkspaceMode,
} from "../execution-workspace-policy.js";
import { assertTaskWorkspaceExecutionAccess, assertTaskWorkspaceSourceProjectAccess } from "../task-workspace-access.js";
import { isBoundIsolatedTaskDirectory, shouldUseIsolatedTaskDirectory } from "../isolated-task-directory.js";
import { readTaskDirectoryRetention } from "../isolated-task-directory-retention.js";
import { isBoundPluginTaskDirectory } from "../provider-fresh-workspace.js";
import {
  findNativeChatWorkspaceScope,
  nativeChatWorkspaceCwd,
  nativeChatWorkspaceMatches,
} from "../native-runtime/native-chat-workspace.js";
import { readNativeWorkspaceSyncReference } from "../native-runtime/native-workspace-sync.js";
import { NativeRunnerOwnershipUnverifiedError } from "../native-runtime/native-runner-ownership.js";
import { assertEnvironmentCompanyBinding, environmentService } from "../environments.js";
import type { executionWorkspaceService } from "../execution-workspaces.js";
import type { instanceSettingsService } from "../instance-settings.js";
import type { TrustPresetResolution } from "../trust-preset-resolver.js";
import { WORKSPACE_BUSY_RETRY_REASON } from "../../modules/run-dispatch/index.js";
import { WorkspaceBusyDeferral, environmentCapacityDeferral, type createHeartbeatRetries } from "./retries.js";
import { ConfigurationIncompleteFailure } from "./run-preparation.js";
import { resolveNativeRecoveryExecutionWorkspaceBinding, resolveExecutionWorkspaceReuseRequestForIssue, WorkspaceValidationFailure } from "./workspaces.js";
import { environmentOverflowDeps, selectOverflowEnvironmentId } from "./environment-overflow.js";
import { assertAtlasEnvironment, atlasAdmissionForAgent, resolveAtlasT3Workspace } from "./atlas-execution.js";
import { nativeProduct } from "@paperclipai/adapter-t3code-local/admission";
import { isAtlasT3CodeAdmission } from "../../deployment/runtime.js";
import { isDeepStrictEqual } from "node:util";

type Issue = typeof issues.$inferSelect;

export async function selectHeartbeatOverflowEnvironmentId(
  db: Db,
  input: {
    primaryEnvironmentId: string;
    run: HeartbeatEnvironmentSelectionInput["run"];
    agent: HeartbeatEnvironmentSelectionInput["agent"];
    issueId: string | null;
    wasIssueAssignee: boolean;
    getEnvironment: ReturnType<typeof environmentService>["getById"];
  },
): Promise<string> {
  const { primaryEnvironmentId, run, agent, issueId, wasIssueAssignee } = input;
  const fallbackEnvironmentIds = parseObject(agent.runtimeConfig).fallbackEnvironmentIds;
  if (!Array.isArray(fallbackEnvironmentIds) || !fallbackEnvironmentIds.length) return primaryEnvironmentId;
  const environments = environmentService(db);
  const admitted = await selectOverflowEnvironmentId({
    primaryEnvironmentId,
    fallbackEnvironmentIds: fallbackEnvironmentIds.filter((id): id is string => typeof id === "string"),
  }, environmentOverflowDeps(db, {
    companyId: agent.companyId, agentId: agent.id, runId: run.id, issueId,
    getEnvironment: async (id) => {
      const environment = await input.getEnvironment(id);
      const companies = environment ? await environments.listBoundCompanyIds(id) : [];
      return companies.length && !companies.includes(agent.companyId) ? null : environment;
    },
  }));
  if (!admitted) throw environmentCapacityDeferral({ run, environmentId: primaryEnvironmentId, wasIssueAssignee });
  return admitted;
}

function gitCacheExpirationRemovedWorkspace(workspace: Parameters<typeof readGitCacheExpiration>[0]) {
  if (!readRemoteWorkspaceAuthority(workspace.metadata)) return readGitCacheExpiration(workspace)?.workspaceRemoved === true;
  const expiration = parseObject(workspace.metadata?.gitCacheExpiration);
  return expiration.schema === "paperclip.git-cache-expiration.v1" && expiration.workspaceRemoved === true
    && Number.isSafeInteger(expiration.generation) && expiration.generation === workspace.metadata?.lifecycleGeneration;
}

export async function resolveSshAuthenticationBeforeRouting(input: {
  agentDefaultEnvironmentId: string | null;
  lowTrustIssueEnvironmentId: string | null;
  resolveAgentEnvironmentId?: (defaultEnvironmentId: string) => Promise<string>;
  environmentsSvc: Pick<ReturnType<typeof environmentService>, "getById">;
  instanceSettings: { get(): Promise<{
    defaultEnvironmentId: InstanceSettings["defaultEnvironmentId"];
    general: Pick<InstanceSettings["general"], "executionMode">;
  }> };
}): Promise<"host" | "managed" | null> {
  const settings = await input.instanceSettings.get();
  if (isExecutionForcedToKubernetes({ executionMode: settings.general.executionMode })) return null;
  const id = input.lowTrustIssueEnvironmentId ??
    (input.agentDefaultEnvironmentId && input.resolveAgentEnvironmentId
      ? await input.resolveAgentEnvironmentId(input.agentDefaultEnvironmentId)
      : input.agentDefaultEnvironmentId) ?? settings.defaultEnvironmentId;
  if (!id) return null;
  const environment = await input.environmentsSvc.getById(id);
  return environment?.driver === "ssh" ? environment.config.useHostAuth === false ? "managed" : "host" : null;
}

/** Selects policy and reuse inputs; lease acquisition and cleanup belong to the executor. */
export interface HeartbeatEnvironmentSelectionInput {
  run: Pick<typeof heartbeatRuns.$inferSelect,
    "id" | "companyId" | "runtimeMode" | "runnerProfileJson" | "scheduledRetryReason" | "scheduledRetryAttempt"> & { contextSnapshot?: Record<string, unknown> | null };
  agent: Pick<typeof agents.$inferSelect,
    "id" | "companyId" | "adapterType" | "adapterConfig" | "runtimeConfig" | "defaultEnvironmentId">;
  task: {
    freshWorkspace?: import("../fresh-workspace-continuation.js").ContinuationReadiness | null;
    issueRef: Pick<Issue, "id" | "projectWorkspaceId" | "executionWorkspaceId" | "executionWorkspacePreference"> | null;
    issueContext: Pick<Issue, "assigneeAgentId" | "executionWorkspaceSettings"> | null;
    issueId: string | null;
    context: Record<string, unknown>;
    executionProjectId: string | null;
    workspaceProjectContext: { hasWorkspace: boolean } | null;
    boundSourceWorkspace: ExecutionWorkspace | null;
    hasSelectedWorkspaceSource: boolean;
    taskWorkspaceIntent: Issue["workspaceSelection"];
    responsibleUserId: string | null;
  };
  policy: {
    trustPreset: TrustPresetResolution;
    requestedExecutionWorkspaceMode: ParsedExecutionWorkspaceMode;
    isolatedWorkspacesEnabled: boolean;
    projectExecutionWorkspacePolicy: ProjectExecutionWorkspacePolicy | null;
    issueExecutionWorkspaceSettings: IssueExecutionWorkspaceSettings | null;
  };
  config: {
    config: Record<string, unknown>;
    sourceWorkspaceConfig: Record<string, unknown>;
    issueAssigneeOverrides: { adapterConfig: Record<string, unknown> | null } | null;
    overflowPlacement?: { primaryEnvironmentId: string; selectedEnvironmentId: string };
  };
  services: {
    executionWorkspacesSvc: Pick<ReturnType<typeof executionWorkspaceService>, "getStoredById" | "validateStoredSelectionForRun"
      | "reopenClosedIsolatedExecutionWorkspaceForIssue" | "clearReopenPendingConsumptionForUnconsumedReopen">;
    environmentsSvc: Pick<ReturnType<typeof environmentService>,
      "ensureLocalEnvironment" | "findManagedSandboxEnvironment" | "findKubernetesEnvironment" | "ensureKubernetesEnvironment" | "getById" | "getLeaseById">;
    instanceSettings: Pick<ReturnType<typeof instanceSettingsService>, "get" | "getExperimental">;
    findSharedWorkspaceHolder: ReturnType<typeof createHeartbeatRetries>["findSharedWorkspaceHolder"];
    findExecutionWorkspaceHolder: ReturnType<typeof createHeartbeatRetries>["findExecutionWorkspaceHolder"];
  };
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export async function selectHeartbeatEnvironment(db: Db, input: HeartbeatEnvironmentSelectionInput) {
  const { run, agent } = input;
  const { issueRef, issueContext, issueId, context, executionProjectId, workspaceProjectContext, boundSourceWorkspace, hasSelectedWorkspaceSource, taskWorkspaceIntent, responsibleUserId } = input.task;
  const {
    trustPreset, requestedExecutionWorkspaceMode, isolatedWorkspacesEnabled: runtimeWorkspaceSelectionEnabled,
    projectExecutionWorkspacePolicy, issueExecutionWorkspaceSettings,
  } = input.policy;
  const { config, sourceWorkspaceConfig, issueAssigneeOverrides } = input.config;
  const { executionWorkspacesSvc, environmentsSvc, instanceSettings, findSharedWorkspaceHolder, findExecutionWorkspaceHolder } = input.services;
  const atlasBinding = atlasAdmissionForAgent(agent, run.companyId);
  if (atlasBinding) {
    const local = isAtlasT3CodeAdmission(atlasBinding);
    const resolvedAtlas = local ? await resolveAtlasT3Workspace(db, atlasBinding, issueId, executionWorkspacesSvc) : null;
    const atlasWorkspace = resolvedAtlas?.identity ?? null;
    const worktree = resolvedAtlas?.worktree ?? null;
    const intent = taskWorkspaceIntent?.selection;
    const isolated = atlasWorkspace?.strategy === "git_worktree";
    const retry = input.task.freshWorkspace;
    const canRetry = retry && local && !atlasBinding.assignedWorktrees && isolated && issueId &&
      issueRef?.projectWorkspaceId && nativeProduct(atlasBinding.command, {}, atlasBinding.product) === "canicode";
    // A previous writer may still own the issue's usual branch. Reserve a new one for this run.
    const atlasFreshBranch = canRetry && !worktree && retry?.mode === "fresh_isolated_workspace"
      ? `paperclip-retry-${run.id}` : null;
    const verifiedReuse = canRetry && worktree && retry?.mode === "reuse_issue_workspace" &&
      retry.workspaceId === worktree.id && retry.cwd === atlasWorkspace.cwd && worktree.sourceIssueId === issueId;
    const registeredIntent = taskWorkspaceIntent?.source !== "operator_cwd" && (
      intent?.kind === "configured_source" && intent.mode === (isolated ? "managed_isolated" : "shared") &&
        intent.projectWorkspaceId === issueRef?.projectWorkspaceId ||
      intent?.kind === "existing" && worktree && intent.workspaceId === worktree.id ||
      intent?.kind === "task_directory" && issueRef?.projectWorkspaceId == null && !worktree && !isolated
    );
    const mode = isolated ? "isolated_workspace" : "shared_workspace";
    const strategy = isolated ? "git_worktree" : "project_primary";
    const compatibleSettings = (value: unknown) => Object.entries(parseObject(value)).every(([key, setting]) =>
      setting == null || (key === "mode" && (setting === mode || setting === "inherit" || (worktree && setting === "reuse_existing"))) ||
      (key === "sharedWorkspaceConcurrency" && (setting === "auto" || setting === "serialize" || setting === "allow")) ||
      (key === "workspaceStrategy" && parseObject(setting).type === strategy &&
        Object.entries(parseObject(setting)).every(([name, value]) => name === "type" || value == null ||
          (name === "baseRef" && isolated && value === atlasWorkspace.baseRef))),
    );
    const unsupportedWorkspace = local
      ? ((issueRef?.executionWorkspaceId || boundSourceWorkspace) && !worktree) ||
        (issueRef?.projectWorkspaceId && !worktree && !hasSelectedWorkspaceSource) ||
        (taskWorkspaceIntent && !registeredIntent) ||
        !compatibleSettings(issueContext?.executionWorkspaceSettings) || !compatibleSettings(issueExecutionWorkspaceSettings) ||
        Boolean(projectExecutionWorkspacePolicy?.storageProviderPluginId || projectExecutionWorkspacePolicy?.environmentId) ||
        context.cwd != null || context.paperclipWorkspace != null ||
        (context.projectWorkspaceId != null && context.projectWorkspaceId !== issueRef?.projectWorkspaceId)
      : issueRef?.projectWorkspaceId || issueRef?.executionWorkspaceId || boundSourceWorkspace ||
        hasSelectedWorkspaceSource || workspaceProjectContext?.hasWorkspace || taskWorkspaceIntent || projectExecutionWorkspacePolicy;
    if (run.runtimeMode === "native" || heartbeatExternalProvider({ run, agent }) || resolveProviderApiPlacement({ run, agent }) ||
        trustPreset.kind !== "standard" || issueAssigneeOverrides || unsupportedWorkspace ||
        (!local && issueExecutionWorkspaceSettings) || (retry && !atlasFreshBranch && !verifiedReuse)) {
      throw new Error(local
        ? "Atlas M3 permits only its controller-allowed workspace without execution overrides"
        : "Atlas permits only fresh controller-selected scratch without execution overrides");
    }
    if (local) {
      const actor = { type: "agent" as const, agentId: agent.id, companyId: agent.companyId,
        source: "agent_jwt" as const, runId: run.id, onBehalfOfUserId: responsibleUserId === "local-board" ? null : responsibleUserId };
      if (issueId && (worktree || issueRef?.projectWorkspaceId)) {
        await assertTaskWorkspaceExecutionAccess(db, actor, agent.companyId, { issueId,
          workspaceId: worktree?.id, projectWorkspaceId: worktree ? null : issueRef?.projectWorkspaceId });
      } else if (issueId && atlasWorkspace?.taskDirectory && taskWorkspaceIntent?.selection.kind === "task_directory") {
        await assertTaskWorkspaceExecutionAccess(db, actor, agent.companyId, { issueId,
          persistedSelection: taskWorkspaceIntent.selection });
      } else if (issueId && executionProjectId && workspaceProjectContext?.hasWorkspace) {
        await assertTaskWorkspaceSourceProjectAccess(db, actor, agent.companyId, executionProjectId);
      }
    }
    const selectedEnvironmentForConfig = await environmentsSvc.getById(atlasBinding.environmentId);
    assertAtlasEnvironment(atlasBinding, selectedEnvironmentForConfig);
    const resolvedInstanceSettings = await instanceSettings.get();
    const executionPolicy = {
      executionMode: resolvedInstanceSettings.general.executionMode,
      managedSandboxOnly: (await instanceSettings.getExperimental()).enableManagedSandboxOnly === true,
    };
    if (executionPolicy.managedSandboxOnly || isExecutionForcedToKubernetes(executionPolicy)) {
      throw new Error("Instance execution policy conflicts with the Atlas execution profile");
    }
    const workspaceReuseRequest = resolveExecutionWorkspaceReuseRequestForIssue({
      issueExecutionWorkspaceId: null, issueExecutionWorkspacePreference: null, existingExecutionWorkspaceStatus: null,
    });
    if (atlasWorkspace && (
      (atlasWorkspace.issue?.executionWorkspaceId ?? null) !== (issueRef?.executionWorkspaceId ?? null) ||
      (atlasWorkspace.issue?.projectWorkspaceId ?? null) !== (issueRef?.projectWorkspaceId ?? null) ||
      (atlasWorkspace.projectWorkspaceId !== null && atlasWorkspace.projectId !== executionProjectId) ||
      (atlasWorkspace.issue && (!isDeepStrictEqual(atlasWorkspace.issue.intent, taskWorkspaceIntent) ||
        !isDeepStrictEqual(atlasWorkspace.issue.settings, issueContext?.executionWorkspaceSettings ?? null))) ||
      (context.projectId != null && context.projectId !== atlasWorkspace.issue?.projectId)
    )) throw new Error("Atlas M3 issue workspace binding changed during selection");
    // The local lease uses this canonical workspace snapshot as its lock key.
    // Preparation and dispatch must re-resolve it, not derive another path.
    return {
      atlasWorkspace, atlasFreshBranch,
      persistedRunnerProfile: {}, persistedNativeExecutionInput: null, isDotRun: false, providerApiPlacement: null,
      existingExecutionWorkspace: null, nativeRecoveryExecutionWorkspaceId: null, workspaceReuseRequest,
      requestedShouldReuseExisting: false, reusableExistingExecutionWorkspace: worktree, requestedReusableExecutionWorkspaceConfig: null,
      localEnvironment: selectedEnvironmentForConfig, resolvedInstanceSettings,
      environmentResolution: { source: "agent" as const, environmentId: atlasBinding.environmentId },
      effectiveExecutionWorkspaceMode: !local || isolated || atlasWorkspace?.taskDirectory ? "isolated_workspace" as const : "shared_workspace" as const,
      executionPolicy, selectedEnvironmentId: atlasBinding.environmentId, selectedEnvironmentForConfig,
      nativeChatWorkspaceScope: null, nativeChatExpectedCwd: null, materializeNativeChatWorktree: false,
      explicitTaskDirectory: Boolean(atlasWorkspace?.taskDirectory), useIsolatedTaskDirectory: false,
    };
  }
  // A native run's execution input is immutable once persisted. Recovery must therefore
  // restore the workspace bound to that input rather than consulting the issue's current
  // workspace pointer: a newer run may already have moved or cleared the issue binding while
  // this older provider session is still recoverable.
  const persistedRunnerProfile = parseObject(run.runnerProfileJson);
  const persistedNativeExecutionInput =
    run.runtimeMode === "native" &&
    persistedRunnerProfile.nativeExecutionInput !== undefined
      ? parseNativeExecutionInput(
          persistedRunnerProfile.nativeExecutionInput,
        )
      : null;
  // This retained name covers both external bridges; neither adopts task files.
  const isDotRun = heartbeatExternalProvider({ run, agent }) !== null;
  const providerApiPlacement = resolveProviderApiPlacement({ run, agent });
  const controllerOnly = isDotRun || providerApiPlacement !== null;
  const persistedNativeExecutionWorkspaceId =
    providerApiPlacement ? null : persistedNativeExecutionInput?.binding.executionWorkspaceId ?? null;
  const fresh = input.task.freshWorkspace?.mode === "fresh_isolated_workspace";
  const requestedExecutionWorkspaceId = controllerOnly ? null :
    persistedNativeExecutionWorkspaceId ??
    readNonEmptyString(issueRef?.executionWorkspaceId);
  let existingExecutionWorkspace = requestedExecutionWorkspaceId
    ? await executionWorkspacesSvc.getStoredById(agent.companyId, requestedExecutionWorkspaceId)
    : null;
  if (existingExecutionWorkspace && issueId && !controllerOnly && !fresh
    && existingExecutionWorkspace.id === readNonEmptyString(issueRef?.executionWorkspaceId)
    && (existingExecutionWorkspace.status === "archived" || existingExecutionWorkspace.status === "cleanup_failed")
    && (gitCacheExpirationRemovedWorkspace(existingExecutionWorkspace as Parameters<typeof readGitCacheExpiration>[0])
      || readTaskDirectoryRetention(existingExecutionWorkspace) !== null
      || (existingExecutionWorkspace.sourceIssueId === issueId
        && existingExecutionWorkspace.cleanupReason?.startsWith("issue_terminal") === true))) {
    const [boundIssue] = await db.select({ id: issues.id, companyId: issues.companyId, projectId: issues.projectId })
      .from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, agent.companyId)));
    if (!boundIssue) throw new Error("Execution workspace issue is unavailable");
    const actor = { agentId: agent.id, actorType: "agent" };
    const reopened = await executionWorkspacesSvc.reopenClosedIsolatedExecutionWorkspaceForIssue({
      workspaceId: existingExecutionWorkspace.id,
      issue: boundIssue,
      actor,
      authorizationActor: { type: "agent", agentId: agent.id, companyId: agent.companyId, source: "agent_jwt", runId: run.id,
        onBehalfOfUserId: responsibleUserId === "local-board" ? null : responsibleUserId },
    });
    if (!reopened.ok) throw new Error(reopened.message);
    if (reopened.reopened) {
      await executionWorkspacesSvc.clearReopenPendingConsumptionForUnconsumedReopen({
        workspaceId: existingExecutionWorkspace.id, issue: boundIssue, actor, expectedGeneration: reopened.generation,
      });
    }
    existingExecutionWorkspace = await executionWorkspacesSvc.getStoredById(agent.companyId, existingExecutionWorkspace.id);
  }
  const retainedDirectory = input.task.freshWorkspace?.mode === "reuse_current_workspace" ? input.task.freshWorkspace : null;
  const retainedWorkspace = input.task.freshWorkspace?.mode === "resume_stopped_native_workspace"
    || input.task.freshWorkspace?.mode === "reuse_issue_workspace" ? input.task.freshWorkspace : retainedDirectory;
  if (retainedWorkspace && (issueRef?.executionWorkspaceId !== retainedWorkspace.workspaceId ||
      existingExecutionWorkspace?.id !== retainedWorkspace.workspaceId || existingExecutionWorkspace.cwd !== retainedWorkspace.cwd)) {
    throw new WorkspaceValidationFailure("The saved Retry workspace binding changed.", {
      workspaceValidation: { reason: retainedDirectory ? "isolated_task_directory_binding_mismatch"
        : retainedWorkspace.mode === "reuse_issue_workspace" ? "retry_workspace_binding_mismatch" : "stopped_native_workspace_binding_mismatch", issueId },
    });
  }
  const nativeRecoveryExecutionWorkspaceId =
    resolveNativeRecoveryExecutionWorkspaceBinding({
      bindingId: persistedNativeExecutionWorkspaceId,
      persistedWorkspaceFound: existingExecutionWorkspace !== null,
    });
  const workspaceReuseRequest =
    resolveExecutionWorkspaceReuseRequestForIssue({
      issueExecutionWorkspaceId: requestedExecutionWorkspaceId,
      issueExecutionWorkspacePreference: controllerOnly ? null : nativeRecoveryExecutionWorkspaceId || retainedWorkspace
        ? "reuse_existing"
        : (issueRef?.executionWorkspacePreference ?? null),
      existingExecutionWorkspaceStatus:
        existingExecutionWorkspace?.status ?? null,
    });
  const requestedShouldReuseExisting =
    workspaceReuseRequest.requestedShouldReuseExisting;
  const reusableExistingExecutionWorkspace =
    workspaceReuseRequest.existingExecutionWorkspaceAvailable
      ? existingExecutionWorkspace
      : null;
  const workspaceAuthorizationActor = { type: "agent" as const, agentId: agent.id, companyId: agent.companyId,
    source: "agent_jwt" as const, runId: run.id, onBehalfOfUserId: responsibleUserId === "local-board" ? null : responsibleUserId };
  if (!controllerOnly && !persistedNativeExecutionInput && !nativeRecoveryExecutionWorkspaceId) {
    const workspaceRequiringAccess = reusableExistingExecutionWorkspace ?? boundSourceWorkspace;
    if (workspaceRequiringAccess && issueId) {
      await assertTaskWorkspaceExecutionAccess(db, workspaceAuthorizationActor, agent.companyId, { issueId, workspaceId: workspaceRequiringAccess.id });
    } else if (!controllerOnly && executionProjectId && (hasSelectedWorkspaceSource || workspaceProjectContext?.hasWorkspace)) {
      await assertTaskWorkspaceSourceProjectAccess(db, workspaceAuthorizationActor, agent.companyId, executionProjectId);
    }
  }
  const requestedReusableExecutionWorkspaceConfig =
    reusableExistingExecutionWorkspace?.config ?? null;
  const localEnvironment = await environmentsSvc.ensureLocalEnvironment(
    agent.companyId,
  );
  const resolvedInstanceSettings = await instanceSettings.get();
  // Managed-sandbox-only policy: a run that would land on the local
  // environment is redirected onto the platform-managed sandbox row, and
  // with no active managed row the resolution fails closed
  // (ManagedSandboxUnavailableError) — never local. Mirrors the forced
  // kubernetes execution mode below, which takes precedence when both
  // regimes are active.
  const managedSandboxOnly =
    (await instanceSettings.getExperimental()).enableManagedSandboxOnly ===
    true;
  const managedSandboxEnvironment = managedSandboxOnly && !providerApiPlacement
    ? await environmentsSvc.findManagedSandboxEnvironment(agent.companyId)
    : null;
  const savedEnvironment = parseObject(parseObject(run.contextSnapshot).paperclipEnvironment);
  const admittedLeaseId = persistedNativeExecutionInput && !controllerOnly
    ? readNonEmptyString(savedEnvironment.leaseId) ?? readNativeWorkspaceSyncReference(persistedRunnerProfile.nativeWorkspaceSync)?.leaseId
    : null;
  const admittedLease = admittedLeaseId ? await environmentsSvc.getLeaseById(admittedLeaseId) : null;
  if (admittedLeaseId && (!admittedLease?.environmentId || admittedLease.companyId !== agent.companyId
    || admittedLease.heartbeatRunId !== run.id || admittedLease.issueId !== issueId || admittedLease.metadata?.agentId !== agent.id
    || (typeof savedEnvironment.id === "string" && savedEnvironment.id !== admittedLease.environmentId))) {
    throw new ConfigurationIncompleteFailure("Cannot restore the admitted execution environment.", {
      configurationIncomplete: { reason: "native_recovery_environment_binding_mismatch" },
    });
  }
  const environmentResolution = providerApiPlacement
    ? { environmentId: null, source: "default" as const }
    : admittedLease?.environmentId ? { environmentId: admittedLease.environmentId, source: "run" as const }
    : resolveExecutionWorkspaceEnvironmentId({
    lowTrustIssueEnvironmentId: trustPreset.kind === "low_trust_review"
      ? parseIssueExecutionWorkspaceSettings(issueContext?.executionWorkspaceSettings, {includeEnvironmentId: true})?.environmentId : null,
    agentDefaultEnvironmentId: agent.defaultEnvironmentId,
    instanceDefaultEnvironmentId:
      resolvedInstanceSettings.defaultEnvironmentId ?? null,
    localDefaultEnvironmentId: localEnvironment.id,
    managedSandboxOnly,
    managedSandboxEnvironmentId: managedSandboxEnvironment?.id ?? null,
  });
  const effectiveExecutionWorkspaceMode: ReturnType<
    typeof resolveExecutionWorkspaceMode
  > = requestedExecutionWorkspaceMode;
  const executionPolicy = {
    executionMode: resolvedInstanceSettings.general.executionMode,
    // Backstop behind the resolver's local→managed redirect: the run-time
    // allowlist below fails any run that still resolved to a `local`
    // environment under managed-sandbox-only, so no selection path or
    // tenant-set env var can land untrusted execution on the tenant
    // container.
    managedSandboxOnly,
  };
  const executionForcedToKubernetes =
    isExecutionForcedToKubernetes(executionPolicy);
  if (providerApiPlacement) assertProviderApiPlacementPolicy(executionPolicy);
  let selectedEnvironmentId = environmentResolution.environmentId;
  // Overflow applies only to the agent's own default; issue and platform
  // placements are explicit and never fall back to another host.
  if (selectedEnvironmentId && environmentResolution.source === "agent" && !controllerOnly && !managedSandboxOnly && !executionForcedToKubernetes) {
    const preview = input.config.overflowPlacement;
    selectedEnvironmentId = preview && preview.primaryEnvironmentId === selectedEnvironmentId ? preview.selectedEnvironmentId
      : await selectHeartbeatOverflowEnvironmentId(db, {
        primaryEnvironmentId: selectedEnvironmentId, run, agent, issueId,
        wasIssueAssignee: issueContext?.assigneeAgentId === agent.id,
        getEnvironment: async (id) => id === localEnvironment.id ? localEnvironment : await environmentsSvc.getById(id),
      });
  }
  if (executionForcedToKubernetes && !providerApiPlacement) {
    let kubernetesEnvironment =
      await environmentsSvc.findKubernetesEnvironment(agent.companyId);
    if (!kubernetesEnvironment) {
      // Lazy recovery for companies created after the startup bootstrap ran
      // (the boot hook only provisions environments for companies that exist
      // at boot). Re-derive the managed-env config from the bootstrap env.
      // If the process env no longer forces Kubernetes (rollback / config
      // drift relative to the persisted executionMode setting), skip the
      // provisioning gracefully: the guard below still refuses local
      // fallback with the explicit error, instead of crashing here on
      // undefined config.
      let bootstrap: ReturnType<typeof parseExecutionPolicyBootstrapEnv> =
        null;
      let bootstrapSkipReason: string | null = null;
      try {
        bootstrap = parseExecutionPolicyBootstrapEnv(process.env);
        if (!bootstrap) {
          bootstrapSkipReason =
            'PAPERCLIP_EXECUTION_MODE bootstrap env is not kubernetes-forced (absent or "any")';
        }
      } catch (err) {
        bootstrapSkipReason = `PAPERCLIP_EXECUTION_MODE bootstrap env failed to parse: ${
          err instanceof Error ? err.message : String(err)
        }`;
      }
      if (bootstrap) {
        await environmentsSvc.ensureKubernetesEnvironment(
          agent.companyId,
          bootstrap.kubernetesConfig,
        );
        kubernetesEnvironment =
          await environmentsSvc.findKubernetesEnvironment(agent.companyId);
      } else {
        logger.warn(
          {
            runId: run.id,
            agentId: agent.id,
            companyId: agent.companyId,
            reason: bootstrapSkipReason,
          },
          "executionMode=kubernetes is persisted but the bootstrap env cannot provision a managed Kubernetes environment; skipping lazy provisioning for this company (the run will fail with the explicit no-managed-environment error)",
        );
      }
    }
    if (!kubernetesEnvironment) {
      throw new Error(
        "Instance execution policy requires the Kubernetes sandbox provider " +
          "(executionMode=kubernetes) but no managed Kubernetes environment is " +
          "configured for this company. Configure one (PAPERCLIP_K8S_* env on the " +
          "cloud instance) before running agents; refusing to fall back to local execution.",
      );
    }
    if (kubernetesEnvironment.id !== selectedEnvironmentId) {
      logger.info(
        {
          runId: run.id,
          issueId,
          agentId: agent.id,
          resolvedEnvironmentId: selectedEnvironmentId,
          forcedKubernetesEnvironmentId: kubernetesEnvironment.id,
        },
        "Forcing run onto the managed Kubernetes environment (executionMode=kubernetes)",
      );
    }
    selectedEnvironmentId = kubernetesEnvironment.id;
  }
  const selectedEnvironmentForConfig =
    selectedEnvironmentId === localEnvironment.id
      ? localEnvironment
      : selectedEnvironmentId
        ? await environmentsSvc.getById(selectedEnvironmentId)
        : null;
  if (selectedEnvironmentForConfig && selectedEnvironmentForConfig.id !== localEnvironment.id) {
    await assertEnvironmentCompanyBinding(db, selectedEnvironmentForConfig.id, agent.companyId);
  }
  const nativeChatWorkspaceScope = controllerOnly ? null : await findNativeChatWorkspaceScope(db, {
    adapterType: agent.adapterType,
    environmentDriver: selectedEnvironmentForConfig?.driver ?? null,
    companyId: agent.companyId,
    agentId: agent.id,
    issueId,
    ...(fresh ? { freshAttemptId: run.id } : {}),
    admittedCwd: nativeExecutionUsesTaskWorkspace(persistedNativeExecutionInput)
      ? persistedNativeExecutionInput.workspace.cwd : null,
  });
  let nativeChatExpectedCwd = nativeChatWorkspaceScope
    ? nativeChatWorkspaceCwd(
        nativeChatWorkspaceScope,
        reusableExistingExecutionWorkspace,
        requestedShouldReuseExisting,
      )
    : null;
  if (
    nativeChatWorkspaceScope &&
    nativeExecutionUsesTaskWorkspace(persistedNativeExecutionInput) &&
    !nativeChatWorkspaceMatches({
      scope: nativeChatWorkspaceScope,
      expectedCwd: nativeChatExpectedCwd,
      execution: persistedNativeExecutionInput,
    })
  ) {
    // Never rewrite an admitted provider input or release ownership of an
    // older process whose permissions still include the shared agent home.
    throw new NativeRunnerOwnershipUnverifiedError(
      "native_chat_workspace_scope_mismatch",
    );
  }
  const materializeNativeChatWorktree = Boolean(
    nativeChatWorkspaceScope?.projectId && !persistedNativeExecutionInput && !existingExecutionWorkspace &&
    taskWorkspaceIntent?.selection.kind === "configured_source" &&
    taskWorkspaceIntent.selection.mode === "managed_isolated" &&
    requestedExecutionWorkspaceMode === "isolated_workspace" &&
    resolveEffectiveWorkspaceStrategyType(requestedExecutionWorkspaceMode, sourceWorkspaceConfig) === "git_worktree",
  );
  if (
    nativeChatWorkspaceScope &&
    ((!nativeChatExpectedCwd && !materializeNativeChatWorktree) ||
      executionProjectId !== nativeChatWorkspaceScope.projectId)
  ) {
    throw new ConfigurationIncompleteFailure(
      "External chat requires a task-owned isolated workspace. Select a managed isolated source or an existing task-owned isolated worktree; shared project workspaces cannot be used for external chat.",
      {
        configurationIncomplete: {
          reason: "native_chat_workspace_isolation_required",
          issueId,
        },
      },
    );
  }
  const sharedWorkspaceConcurrency = resolveSharedWorkspaceConcurrency({
    projectPolicy: projectExecutionWorkspacePolicy,
    issueSettings: issueExecutionWorkspaceSettings,
  });
  // A reused shared execution workspace (for example one a child task inherited from a
  // parent whose run is still live) follows the same policy as a shared project workspace:
  // only an explicit "allow" is unsupported outside local/SSH; otherwise wait for the holder.
  // A holder silent past the staleness cutoff is still running, so its folder is not free:
  // fail rather than overlap it or wait on it forever.
  if (!nativeRecoveryExecutionWorkspaceId && reusableExistingExecutionWorkspace &&
      effectiveExecutionWorkspaceMode === "shared_workspace" &&
      selectedEnvironmentForConfig?.driver !== "local" && selectedEnvironmentForConfig?.driver !== "ssh") {
    const executionWorkspaceHolder = await findExecutionWorkspaceHolder({
      companyId: agent.companyId,
      executionWorkspaceId: reusableExistingExecutionWorkspace.id,
      excludeRunId: run.id,
    });
    if (executionWorkspaceHolder) {
      if (executionWorkspaceHolder.stale) {
        throw new ConfigurationIncompleteFailure(`This environment cannot place concurrent agents in one physical shared folder, and run ${executionWorkspaceHolder.runId} still holds this shared execution workspace after more than an hour without output. Use local/SSH sharing or isolated task workspaces.`, {
          configurationIncomplete: { reason: "shared_realization_unsupported", issueId, holderRunId: executionWorkspaceHolder.runId, holderStale: true },
        });
      }
      if (sharedWorkspaceConcurrency === "allow") {
        throw new ConfigurationIncompleteFailure("This environment cannot place concurrent agents in one physical shared folder. Use local/SSH sharing or isolated task workspaces.", {
          configurationIncomplete: { reason: "shared_realization_unsupported", issueId },
        });
      }
      throw new WorkspaceBusyDeferral({
        holder: executionWorkspaceHolder,
        executionWorkspaceId: reusableExistingExecutionWorkspace.id,
        deferralAttempt:
          run.scheduledRetryReason === WORKSPACE_BUSY_RETRY_REASON
            ? (run.scheduledRetryAttempt ?? 0)
            : 0,
        wasIssueAssignee: issueContext?.assigneeAgentId === agent.id,
      });
    }
  }
  // A live holder is always consulted for shared workspaces. Depending on policy and the final
  // execution target it either remains the existing deferral gate or becomes dispatch context.
  // Local/SSH folders never take an exclusive workspace lock, including when older
  // project or issue settings request serialization. Sandbox protection still uses
  // the existing holder staleness and workspace_busy retry ladder.
  if (
    !controllerOnly && issueRef?.projectWorkspaceId &&
    effectiveExecutionWorkspaceMode === "shared_workspace"
  ) {
    const workspaceHolder = await findSharedWorkspaceHolder({
      companyId: agent.companyId,
      projectWorkspaceId: issueRef.projectWorkspaceId,
      excludeIssueId: issueRef.id,
      excludeRunId: run.id,
      honorIsolatedWorkspaceModes: runtimeWorkspaceSelectionEnabled,
    });
    if (workspaceHolder) {
      const environmentDriver =
        selectedEnvironmentForConfig?.driver ?? null;
      if (!nativeRecoveryExecutionWorkspaceId && sharedWorkspaceConcurrency === "allow" &&
          (executionForcedToKubernetes || (environmentDriver !== "local" && environmentDriver !== "ssh"))) {
        throw new ConfigurationIncompleteFailure("This environment cannot place concurrent agents in one physical shared folder. Use local/SSH sharing or isolated task workspaces.", {
          configurationIncomplete: { reason: "shared_realization_unsupported", issueId },
        });
      }
      const shouldSerialize =
        sharedWorkspaceConcurrency !== "allow" &&
        (executionForcedToKubernetes ||
          (environmentDriver !== "local" &&
            environmentDriver !== "ssh"));
      if (shouldSerialize) {
        throw new WorkspaceBusyDeferral({
          holder: workspaceHolder,
          projectWorkspaceId: issueRef.projectWorkspaceId,
          deferralAttempt:
            run.scheduledRetryReason === WORKSPACE_BUSY_RETRY_REASON
              ? (run.scheduledRetryAttempt ?? 0)
              : 0,
          wasIssueAssignee: issueContext?.assigneeAgentId === agent.id,
        });
      }

      const holderIssueLabel =
        workspaceHolder.issueIdentifier ?? workspaceHolder.issueId;
      const concurrentWorkspaceNote =
        `shared workspace is concurrently held by run ${workspaceHolder.runId} (issue ${holderIssueLabel}); ` +
        "expect concurrent mutations, coordinate via commits";
      const appendConcurrentWorkspaceNote = (value: unknown) => {
        const existing = typeof value === "string" ? value.trimEnd() : "";
        return existing
          ? `${existing}\n${concurrentWorkspaceNote}`
          : concurrentWorkspaceNote;
      };
      context.paperclipTaskMarkdown = appendConcurrentWorkspaceNote(
        context.paperclipTaskMarkdown,
      );
      context.paperclipTaskMarkdownAssignment = appendConcurrentWorkspaceNote(
        context.paperclipTaskMarkdownAssignment,
      );
      if (typeof context.paperclipTaskMarkdownCompact === "string") {
        context.paperclipTaskMarkdownCompact =
          appendConcurrentWorkspaceNote(
            context.paperclipTaskMarkdownCompact,
          );
      }
      if (typeof context.paperclipTaskMarkdownAssignmentCompact === "string") {
        context.paperclipTaskMarkdownAssignmentCompact =
          appendConcurrentWorkspaceNote(
            context.paperclipTaskMarkdownAssignmentCompact,
          );
      }
      logger.info(
        {
          event: "shared_workspace_concurrent_dispatch",
          runId: run.id,
          issueId: issueRef.id,
          projectWorkspaceId: issueRef.projectWorkspaceId,
          holderRunId: workspaceHolder.runId,
          holderIssueId: workspaceHolder.issueId,
          sharedWorkspaceConcurrency,
          environmentDriver,
          executionForcedToKubernetes,
        },
        "Dispatching alongside a live shared-workspace holder",
      );
    }
  }
  if (!controllerOnly && taskWorkspaceIntent && !boundSourceWorkspace && !nativeRecoveryExecutionWorkspaceId) {
    await executionWorkspacesSvc.validateStoredSelectionForRun({ companyId: agent.companyId,
      actor: { type: "agent", agentId: agent.id, companyId: agent.companyId, runId: run.id, source: "agent_jwt", onBehalfOfUserId: responsibleUserId === "local-board" ? null : responsibleUserId },
      selection: taskWorkspaceIntent.selection, issueId,
      preserveImplicitDefaultSettings: ["project", "task_default"].includes(taskWorkspaceIntent.source) });
  }
  const explicitTaskDirectory = !controllerOnly && taskWorkspaceIntent?.selection.kind === "task_directory";
  const explicitDirectoryStrategies = [
    ...(reusableExistingExecutionWorkspace?.providerType === "adapter_managed" ? [config.workspaceStrategy] : []),
    issueAssigneeOverrides?.adapterConfig?.workspaceStrategy,
    projectExecutionWorkspacePolicy?.workspaceStrategy, issueExecutionWorkspaceSettings?.workspaceStrategy];
  // RC-58: a native restart re-prepares its admitted workspace. When that is
  // the task's own bound directory (for example a fresh Retry attempt), it keeps
  // its directory strategy; it never becomes the base of a new git worktree.
  const boundTaskDirectory = !controllerOnly && !fresh && issueId !== null && issueRef !== null &&
    (!nativeRecoveryExecutionWorkspaceId || nativeRecoveryExecutionWorkspaceId === issueRef.executionWorkspaceId) &&
    requestedShouldReuseExisting && requestedExecutionWorkspaceMode === "isolated_workspace" &&
    !workspaceProjectContext?.hasWorkspace && !issueRef.projectWorkspaceId &&
    taskWorkspaceIntent?.selection.kind !== "configured_source" &&
    (taskWorkspaceIntent?.selection.kind !== "existing" || taskWorkspaceIntent.selection.workspaceId === issueRef.executionWorkspaceId) &&
    (await isBoundIsolatedTaskDirectory({ companyId: agent.companyId, issueId,
      workspaceId: issueRef.executionWorkspaceId, workspace: reusableExistingExecutionWorkspace }) ||
      (selectedEnvironmentForConfig?.driver === "plugin" && agent.adapterType === "paperclip_runner" &&
        isBoundPluginTaskDirectory({ companyId: agent.companyId, issueId,
          workspaceId: issueRef.executionWorkspaceId, workspace: reusableExistingExecutionWorkspace,
          owner: { agentId: agent.id, environmentId: selectedEnvironmentForConfig.id,
            pluginKey: parseObject(selectedEnvironmentForConfig.config).pluginKey ?? null,
            driverKey: parseObject(selectedEnvironmentForConfig.config).driverKey ?? null } })));
  const reuseTaskDirectory = boundTaskDirectory && explicitDirectoryStrategies.every(value => {
    const strategy = parseObject(value);
    return Object.keys(strategy).length === 0 || (Object.keys(strategy).length === 1 && strategy.type === "project_primary");
  });
  if (retainedDirectory && !boundTaskDirectory) throw new WorkspaceValidationFailure("The saved Retry task directory is unavailable.", {
    workspaceValidation: { reason: "isolated_task_directory_binding_mismatch", issueId },
  });
  const useIsolatedTaskDirectory = !controllerOnly && issueRef !== null && (reuseTaskDirectory || (fresh && !workspaceProjectContext?.hasWorkspace && !issueRef.projectWorkspaceId) || shouldUseIsolatedTaskDirectory({
    trustPreset: trustPreset.kind,
    environmentDriver: selectedEnvironmentForConfig?.driver ?? null,
    mode: requestedExecutionWorkspaceMode,
    hasProjectWorkspace: workspaceProjectContext?.hasWorkspace ?? false,
    projectWorkspaceId: issueRef.projectWorkspaceId,
    hasSelectedExecutionWorkspace: Boolean(issueRef.executionWorkspaceId || boundSourceWorkspace) ||
      requestedShouldReuseExisting || taskWorkspaceIntent?.selection.kind === "existing",
    workspaceStrategies: [
      config.workspaceStrategy,
      issueAssigneeOverrides?.adapterConfig?.workspaceStrategy,
      projectExecutionWorkspacePolicy?.workspaceStrategy,
      issueExecutionWorkspaceSettings?.workspaceStrategy,
    ],
  }));
  return {
    atlasWorkspace: null, atlasFreshBranch: null,
    persistedRunnerProfile,
    persistedNativeExecutionInput,
    isDotRun,
    providerApiPlacement,
    existingExecutionWorkspace,
    nativeRecoveryExecutionWorkspaceId,
    workspaceReuseRequest,
    requestedShouldReuseExisting,
    reusableExistingExecutionWorkspace,
    requestedReusableExecutionWorkspaceConfig,
    localEnvironment,
    resolvedInstanceSettings,
    environmentResolution,
    effectiveExecutionWorkspaceMode,
    executionPolicy,
    selectedEnvironmentId,
    selectedEnvironmentForConfig,
    nativeChatWorkspaceScope,
    nativeChatExpectedCwd,
    materializeNativeChatWorktree,
    explicitTaskDirectory,
    useIsolatedTaskDirectory,
  };
}
