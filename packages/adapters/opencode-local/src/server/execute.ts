import { createProviderStoppedBoundary } from "@paperclipai/adapter-utils/provider-stopped-boundary";
import { ATLAS_OPENCODE_ENV } from "@paperclipai/adapter-utils/remote-execution-env";
import { readAtlasInstructionsFile } from "@paperclipai/adapter-utils/ssh";
import { createUsageCheckpointLog } from "@paperclipai/adapter-utils/usage-checkpoint";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inferOpenAiCompatibleBiller, type AdapterExecutionContext, type AdapterExecutionResult } from "@paperclipai/adapter-utils";
import {
  adapterExecutionTargetIsRemote,
  adapterExecutionTargetRemoteCwd,
  overrideAdapterExecutionTargetRemoteCwd,
  adapterExecutionTargetSessionIdentity,
  adapterExecutionTargetSessionMatches,
  adapterExecutionTargetUsesManagedHome,
  adapterExecutionTargetUsesPaperclipBridge,
  describeAdapterExecutionTarget,
  ensureAdapterExecutionTargetCommandResolvable,
  ensureAdapterExecutionTargetLocalWorkspace,
  ensureAdapterExecutionTargetRuntimeCommandInstalled,
  prepareAdapterExecutionTargetRuntime,
  adapterExecutionTargetDuplexObservabilityRecorder,
  adapterExecutionTargetEnablesSandboxDuplexBridge,
  readAdapterExecutionTarget,
  resolveAdapterExecutionTargetTimeout,
  resolveAdapterExecutionTargetCommandForLogs,
  runAdapterExecutionTargetProcess,
  startAdapterExecutionTargetPaperclipBridge,
  type AdapterExecutionTarget,
} from "@paperclipai/adapter-utils/execution-target";
import {
  asString,
  asNumber,
  asStringArray,
  parseObject,
  buildPaperclipEnv,
  buildRuntimeToolsEnv,
  joinPromptSections,
  buildInvocationEnvForLogs,
  ensureAbsoluteDirectory,
  ensurePathInEnv,
  refreshPaperclipWorkspaceEnvForExecution,
  renderTemplate,
  hydrateFreshSessionHandoff,
  selectPaperclipPromptSections,
  selectInitialCommunicationGuidance,
  isPaperclipRecoveryWakePayload,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE,
  runChildProcess,
  isPaperclipSkillSourceMissing,
  readPaperclipRuntimeSkillEntries,
  readPaperclipIssueWorkModeFromContext,
  resolveLegacyPaperclipDesiredSkillNames,
} from "@paperclipai/adapter-utils/server-utils";
import { isOpenCodeUnknownSessionError, parseOpenCodeJsonl, createOpenCodeJsonlParser } from "./parse.js";
import {
  ensureOpenCodeModelConfiguredAndAvailable,
  isTruthyEnvFlag,
  openCodeCatalogModelId,
  parseOpenCodeModelsOutput,
  requireOpenCodeModelId,
} from "./models.js";
import { apiKeyBillingType } from "@paperclipai/adapter-utils/api-billing-type";
import { atlasOpenCodeRunArgs, prepareOpenCodeRuntimeConfig, prepareManagedOpenCodeRemoteHomes } from "./runtime-config.js";
import { SANDBOX_INSTALL_COMMAND } from "../index.js";
import { executeManaged, validateManagedConfig } from "./managed.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

function firstNonEmptyLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}

function parseModelProvider(model: string | null): string | null {
  if (!model) return null;
  const trimmed = model.trim();
  if (!trimmed.includes("/")) return null;
  return trimmed.slice(0, trimmed.indexOf("/")).trim() || null;
}

function resolveOpenCodeBiller(env: Record<string, string>, provider: string | null): string {
  return provider === "openai" ? inferOpenAiCompatibleBiller(env, "openai") ?? "unknown" : provider ?? "unknown";
}

const REMOTE_OPENCODE_MODELS_PROBE_DEFAULT_TIMEOUT_SEC = 20;
const REMOTE_OPENCODE_MODELS_PROBE_SANDBOX_TIMEOUT_SEC = 120;

export async function ensureRemoteOpenCodeModelConfiguredAndAvailable(input: {
  runId: string;
  executionTarget: NonNullable<AdapterExecutionContext["executionTarget"]>;
  command: string;
  model: string;
  cwd: string;
  env: Record<string, string>;
  timeoutSec: number;
  graceSec: number;
}) {
  const model = requireOpenCodeModelId(input.model);
  const catalogId = openCodeCatalogModelId(model);
  const target = input.executionTarget;
  const atlas = target.kind === "remote" && target.transport === "ssh" && target.spec.atlas;

  // When the caller opts into OPENCODE_ALLOW_ALL_MODELS, OpenCode accepts any
  // provider/model at run time (e.g. gateway-routed models that never appear in
  // `opencode models` output). Honour that on the REMOTE path too by skipping the
  // remote availability probe; we still enforce the provider/model format above.
  // Mirrors the local ensureOpenCodeModelConfiguredAndAvailable bypass. Prefer the
  // explicit run env, then the process env.
  if (!atlas && isTruthyEnvFlag(input.env.OPENCODE_ALLOW_ALL_MODELS ?? process.env.OPENCODE_ALLOW_ALL_MODELS)) {
    return;
  }

  const defaultProbeTimeoutSec =
    input.executionTarget.kind === "remote" && input.executionTarget.transport === "sandbox"
      ? REMOTE_OPENCODE_MODELS_PROBE_SANDBOX_TIMEOUT_SEC
      : REMOTE_OPENCODE_MODELS_PROBE_DEFAULT_TIMEOUT_SEC;
  const probeTimeoutSec = input.timeoutSec > 0
    ? Math.min(input.timeoutSec, defaultProbeTimeoutSec)
    : defaultProbeTimeoutSec;
  const probe = await runAdapterExecutionTargetProcess(
    input.runId,
    atlas ? { ...target, spec: { ...target.spec, atlas: { ...atlas, probe: true } } } : target,
    input.command,
    atlas ? ["models", "--standalone"] : ["models"],
    {
      cwd: input.cwd,
      env: atlas ? ATLAS_OPENCODE_ENV : input.env,
      timeoutSec: probeTimeoutSec,
      graceSec: input.graceSec,
      onLog: async () => {},
    },
  );

  // The non-Atlas remote availability probe is a best-effort pre-flight guard.
  // If `opencode models` itself cannot run on the target — timeout, transient CLI
  // error, provider hiccup — do NOT abort the run. The real invocation is
  // authoritative there. Atlas must prove that the worker recognizes the pin.
  if (probe.timedOut) {
    if (atlas) throw new Error("Atlas OpenCode model probe timed out");
    console.warn(
      `[opencode-local] Remote model availability probe for "${model}" timed out after ${probeTimeoutSec}s; proceeding with the configured model.`,
    );
    return;
  }

  if ((probe.exitCode ?? 1) !== 0) {
    if (atlas) throw new Error("Atlas OpenCode model probe failed");
    const detail = firstNonEmptyLine(probe.stderr) || firstNonEmptyLine(probe.stdout);
    console.warn(
      `[opencode-local] Remote \`opencode models\` could not run for "${model}"${
        detail ? ` (${detail})` : ""
      }; proceeding with the configured model.`,
    );
    return;
  }

  const models = parseOpenCodeModelsOutput(probe.stdout);
  if (models.length === 0) {
    if (atlas) throw new Error("Atlas OpenCode model probe returned no models");
    console.warn(
      `[opencode-local] Remote \`opencode models\` returned no models; proceeding with the configured model "${model}".`,
    );
    return;
  }

  if (!models.some((entry) => entry.id === catalogId)) {
    const sample = models.slice(0, 12).map((entry) => entry.id).join(", ");
    throw new Error(
      `Configured OpenCode model is unavailable on the remote execution target: ${model}. Available models: ${sample}${models.length > 12 ? ", ..." : ""}`,
    );
  }
}

async function buildOpenCodeSkillsDir(entries: Array<{ runtimeName: string; source: string }>): Promise<string> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-skills-"));
  const target = path.join(tmp, "skills");
  try {
    await fs.mkdir(target);
    for (const entry of entries) await fs.symlink(entry.source, path.join(target, entry.runtimeName));
    return target;
  } catch (error) {
    await fs.rm(tmp, { recursive: true, force: true });
    throw error;
  }
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const providerStop = createProviderStoppedBoundary(ctx.onProviderStopped);
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn, authToken } = ctx;
  const declaredTarget = readAdapterExecutionTarget({
    executionTarget: ctx.executionTarget,
    legacyRemoteExecution: ctx.executionTransport?.remoteExecution,
  });
  const atlas = declaredTarget?.kind === "remote" && declaredTarget.transport === "ssh" && declaredTarget.spec.atlas;
  const atlasArgs = atlas ? atlasOpenCodeRunArgs(config) : null;
  if (atlas && (config.managedService === true || !atlasArgs || atlas.probe)) {
    throw new Error("Atlas OpenCode requires a standalone run with a pinned model and variant");
  }
  const executionTarget: AdapterExecutionTarget | null = atlas
    ? { ...declaredTarget, spec: { ...declaredTarget.spec, atlas: { ...atlas, adapterType: "opencode_local" } } }
    : declaredTarget;
  if (config.managedService === true) validateManagedConfig(ctx);
  const executionTargetIsRemote = adapterExecutionTargetIsRemote(executionTarget);

  const promptTemplate = asString(
    config.promptTemplate,
    context.conversationMode === true
      ? DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE
      : DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  );
  const command = asString(config.command, "opencode");
  const model = asString(config.model, "").trim();
  const variant = asString(config.variant, "").trim();

  const workspaceContext = parseObject(context.paperclipWorkspace);
  const workspaceCwd = asString(workspaceContext.cwd, "");
  const workspaceSource = asString(workspaceContext.source, "");
  const workspaceId = asString(workspaceContext.workspaceId, "");
  const workspaceRepoUrl = asString(workspaceContext.repoUrl, "");
  const workspaceRepoRef = asString(workspaceContext.repoRef, "");
  const agentHome = asString(workspaceContext.agentHome, "");
  const workspaceHints = Array.isArray(context.paperclipWorkspaces)
    ? context.paperclipWorkspaces.filter(
        (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
      )
    : [];
  const configuredCwd = asString(config.cwd, "");
  const useConfiguredInsteadOfAgentHome = workspaceSource === "agent_home" && configuredCwd.length > 0;
  const effectiveWorkspaceCwd = useConfiguredInsteadOfAgentHome ? "" : workspaceCwd;
  const cwd = (atlas && atlas.scratchDir) || effectiveWorkspaceCwd || configuredCwd || process.cwd();
  let effectiveExecutionCwd = adapterExecutionTargetRemoteCwd(executionTarget, cwd);
  if (atlas) await ensureAbsoluteDirectory(cwd, { createIfMissing: false });
  else await ensureAdapterExecutionTargetLocalWorkspace(executionTarget, cwd);
  const openCodeSkillEntries = await readPaperclipRuntimeSkillEntries(config, __moduleDir);
  const desiredOpenCodeSkillNames = new Set(resolveLegacyPaperclipDesiredSkillNames(config, openCodeSkillEntries));
  const selectedSkills = openCodeSkillEntries.filter(entry =>
    desiredOpenCodeSkillNames.has(entry.key) && !isPaperclipSkillSourceMissing(entry));

  const envConfig = atlas ? {} : parseObject(config.env);
  const env: Record<string, string> = {
    ...buildPaperclipEnv(agent, ctx.agentIdentity),
    ...buildRuntimeToolsEnv(ctx.runtimeTools),
  };
  env.PAPERCLIP_RUN_ID = runId;
  const wakeTaskId =
    (typeof context.taskId === "string" && context.taskId.trim().length > 0 && context.taskId.trim()) ||
    (typeof context.issueId === "string" && context.issueId.trim().length > 0 && context.issueId.trim()) ||
    null;
  const wakeReason =
    typeof context.wakeReason === "string" && context.wakeReason.trim().length > 0
      ? context.wakeReason.trim()
      : null;
  const wakeCommentId =
    (typeof context.wakeCommentId === "string" && context.wakeCommentId.trim().length > 0 && context.wakeCommentId.trim()) ||
    (typeof context.commentId === "string" && context.commentId.trim().length > 0 && context.commentId.trim()) ||
    null;
  const approvalId =
    typeof context.approvalId === "string" && context.approvalId.trim().length > 0
      ? context.approvalId.trim()
      : null;
  const approvalStatus =
    typeof context.approvalStatus === "string" && context.approvalStatus.trim().length > 0
      ? context.approvalStatus.trim()
      : null;
  const linkedIssueIds = Array.isArray(context.issueIds)
    ? context.issueIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  const issueWorkMode = readPaperclipIssueWorkModeFromContext(context);
  if (wakeTaskId) env.PAPERCLIP_TASK_ID = wakeTaskId;
  if (issueWorkMode) env.PAPERCLIP_ISSUE_WORK_MODE = issueWorkMode;
  if (wakeReason) env.PAPERCLIP_WAKE_REASON = wakeReason;
  if (wakeCommentId) env.PAPERCLIP_WAKE_COMMENT_ID = wakeCommentId;
  if (approvalId) env.PAPERCLIP_APPROVAL_ID = approvalId;
  if (approvalStatus) env.PAPERCLIP_APPROVAL_STATUS = approvalStatus;
  if (linkedIssueIds.length > 0) env.PAPERCLIP_LINKED_ISSUE_IDS = linkedIssueIds.join(",");
  refreshPaperclipWorkspaceEnvForExecution({
    env,
    envConfig,
    workspaceCwd: effectiveWorkspaceCwd,
    workspaceSource,
    workspaceId,
    workspaceRepoUrl,
    workspaceRepoRef,
    workspaceHints,
    agentHome,
    executionTargetIsRemote,
    executionCwd: effectiveExecutionCwd,
  });
  if (config.managedService === true) {
    if (executionTarget?.kind === "remote" && executionTarget.transport !== "ssh")
      throw new Error("Managed OpenCode requires a native SSH environment");
    await hydrateFreshSessionHandoff(ctx, { resumedSession: false });
    const sections = selectPaperclipPromptSections(context, { resumedSession: false, includeCommunicationGuidance: false });
    const instructions = asString(config.instructionsFilePath, "").trim();
    const prompt = joinPromptSections([
      instructions ? await fs.readFile(path.resolve(cwd, instructions), "utf8") : "",
      selectInitialCommunicationGuidance(context, { resumedSession: false }),
      asString(config.bootstrapPromptTemplate, "") ? renderTemplate(asString(config.bootstrapPromptTemplate, ""), { agent, context, runId }) : "",
      sections.wakePrompt,
      sections.taskContextNote,
      asString(context.paperclipSessionHandoffMarkdown, ""),
      isPaperclipRecoveryWakePayload(context.paperclipWake) ? "" : renderTemplate(promptTemplate, {
        agentId: agent.id, companyId: agent.companyId, runId, company: { id: agent.companyId }, agent, run: { id: runId, source: "on_demand" }, context,
      }),
    ]);
    if (authToken) env.PAPERCLIP_API_KEY = authToken;
    try {
      return await executeManaged(ctx, { command, cwd, target: executionTarget, prompt,
        files: selectedSkills.map(skill => path.join(skill.source, "SKILL.md")), environment: env,
        onSettled: providerStop.beginInvocation() });
    } finally {
      await providerStop.collectBeforeRestore();
    }
  }
  env.PWD = effectiveExecutionCwd;
  // Prevent OpenCode from writing an opencode.json config file into the
  // project working directory (which would pollute the git repo).  Model
  // selection is already handled via the --model CLI flag.  Set after the
  // envConfig loop so user overrides cannot disable this guard.
  if (!atlas) env.OPENCODE_DISABLE_PROJECT_CONFIG = "true";
  if (authToken && !atlas) {
    env.PAPERCLIP_API_KEY = authToken;
  }
  const preparedRuntimeConfig = await prepareOpenCodeRuntimeConfig({
    env,
    config,
    targetIsRemote: executionTargetIsRemote,
    targetIsAtlas: Boolean(atlas),
    includeOperatorGitConfig: !executionTargetIsRemote,
    useSourceGlobalPaths: !executionTargetIsRemote,
    sandboxToolOomPreference: executionTarget?.kind === "remote" && executionTarget.transport === "sandbox",
  });
  const localRuntimeConfigHome =
    preparedRuntimeConfig.notes.length > 0 ? preparedRuntimeConfig.env.XDG_CONFIG_HOME : "";
  let localSkillsDir: string | null = null;
  try {
    const runtimeEnv = atlas ? {} : Object.fromEntries(
      Object.entries(ensurePathInEnv({ ...process.env, ...preparedRuntimeConfig.env })).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
    const adapterExecutionTimeout = resolveAdapterExecutionTargetTimeout(
      executionTarget,
      asNumber(config.timeoutSec, 0),
    );
    const timeoutSec = adapterExecutionTimeout.timeoutSec;
    const graceSec = asNumber(config.graceSec, 20);
    await ensureAdapterExecutionTargetRuntimeCommandInstalled({
      runId,
      target: executionTarget,
      installCommand: ctx.runtimeCommandSpec?.installCommand,
    detectCommand: ctx.runtimeCommandSpec?.detectCommand,
      cwd,
      env: runtimeEnv,
      timeoutSec,
      graceSec,
      onLog,
    });
    await ensureAdapterExecutionTargetCommandResolvable(command, executionTarget, cwd, runtimeEnv, {
      installCommand: SANDBOX_INSTALL_COMMAND,
      timeoutSec,
    });
    const resolvedCommand = await resolveAdapterExecutionTargetCommandForLogs(command, executionTarget, cwd, runtimeEnv);
    let loggedEnv = buildInvocationEnvForLogs(preparedRuntimeConfig.env, {
      runtimeEnv,
      includeRuntimeKeys: ["HOME"],
      resolvedCommand,
    });
    if (!executionTargetIsRemote) {
      await ensureOpenCodeModelConfiguredAndAvailable({
        model,
        command,
        cwd,
        env: runtimeEnv,
      });
    }

    const extraArgs = atlas ? [] : (() => {
      const fromExtraArgs = asStringArray(config.extraArgs);
      if (fromExtraArgs.length > 0) return fromExtraArgs;
      return asStringArray(config.args);
    })();
    const instructionsFilePath = atlas ? atlas.instructionsFilePath ?? "" : asString(config.instructionsFilePath, "").trim();
    const resolvedInstructionsFilePath = !atlas && instructionsFilePath
      ? path.resolve(cwd, instructionsFilePath)
      : instructionsFilePath;
    const instructionsDir = resolvedInstructionsFilePath ? `${path.dirname(resolvedInstructionsFilePath)}/` : "";
    let instructionsPrefix = "";
    if (resolvedInstructionsFilePath) {
      try {
        const instructionsContents = atlas
          ? await readAtlasInstructionsFile(resolvedInstructionsFilePath)
          : await fs.readFile(resolvedInstructionsFilePath, "utf8");
        instructionsPrefix = atlas
          ? `${instructionsContents}\n\n`
          : `${instructionsContents}\n\n` +
            `The above agent instructions were loaded from ${resolvedInstructionsFilePath}. ` +
            `Resolve any relative file references from ${instructionsDir}.\n\n`;
      } catch (err) {
        if (atlas) throw err;
        const reason = err instanceof Error ? err.message : String(err);
        await onLog(
          "stdout",
          `[paperclip] Warning: could not read agent instructions file "${resolvedInstructionsFilePath}": ${reason}\n`,
        );
      }
    }

    let restoreRemoteWorkspace: (() => Promise<void>) | null = null;
    localSkillsDir = await buildOpenCodeSkillsDir(selectedSkills);
    let effectiveSkillsDir = localSkillsDir;
    let remoteRuntimeRootDir: string | null = null;
    let paperclipBridge: Awaited<ReturnType<typeof startAdapterExecutionTargetPaperclipBridge>> = null;
    let runtimeExecutionTarget = executionTarget;

    try {
      if (executionTarget?.kind === "remote") {
        await onLog(
          "stdout",
          `[paperclip] Syncing workspace and OpenCode runtime assets to ${describeAdapterExecutionTarget(executionTarget)}.\n`,
        );
        const preparedExecutionTargetRuntime = await prepareAdapterExecutionTargetRuntime({
          privateRuntime: !atlas && Boolean(config.managedAiConnection),
          runId,
          target: executionTarget,
          adapterKey: "opencode",
          timeoutSec,
          workspaceLocalDir: cwd,
          syncWorkspace: executionTarget.workspaceRealization?.mode !== "in_place",
          installCommand: SANDBOX_INSTALL_COMMAND,
          detectCommand: command,
          onProgress: (line) => onLog("stdout", line),
          onRuntimeProgress: ctx.onRuntimeProgress,
          assets: [
            {
              key: "skills",
              localDir: localSkillsDir,
              followSymlinks: true,
            },
            ...(localRuntimeConfigHome
              ? [{
                key: "xdgConfig",
                localDir: localRuntimeConfigHome,
              }]
              : []),
          ],
        });
        restoreRemoteWorkspace = () =>
          preparedExecutionTargetRuntime.restoreWorkspace((line) => onLog("stdout", line));
        if (atlas && !preparedExecutionTargetRuntime.workspaceRemoteDir) {
          throw new Error("Atlas OpenCode requires a realized scratch directory");
        }
        effectiveExecutionCwd = preparedExecutionTargetRuntime.workspaceRemoteDir ?? effectiveExecutionCwd;
        runtimeExecutionTarget = overrideAdapterExecutionTargetRemoteCwd(executionTarget, effectiveExecutionCwd) ?? null;
        remoteRuntimeRootDir = preparedExecutionTargetRuntime.runtimeRootDir;
        if (atlas) {
          preparedRuntimeConfig.env.PAPERCLIP_WORKSPACE_CWD = effectiveExecutionCwd;
        } else {
          refreshPaperclipWorkspaceEnvForExecution({
            env: preparedRuntimeConfig.env,
            envConfig,
            workspaceCwd: effectiveWorkspaceCwd,
            workspaceSource,
            workspaceId,
            workspaceRepoUrl,
            workspaceRepoRef,
            workspaceHints,
            agentHome,
            executionTargetIsRemote,
            executionCwd: effectiveExecutionCwd,
          });
          preparedRuntimeConfig.env.PWD = effectiveExecutionCwd;
          if (adapterExecutionTargetUsesManagedHome(executionTarget, Boolean(config.managedAiConnection)) && remoteRuntimeRootDir) {
            preparedRuntimeConfig.env.HOME = remoteRuntimeRootDir;
          }
          if (localRuntimeConfigHome && preparedExecutionTargetRuntime.assetDirs.xdgConfig) {
            preparedRuntimeConfig.env.XDG_CONFIG_HOME = preparedExecutionTargetRuntime.assetDirs.xdgConfig;
          }
          prepareManagedOpenCodeRemoteHomes({
            env: preparedRuntimeConfig.env,
            config,
            runtimeRootDir: remoteRuntimeRootDir,
            runId,
            configDir: preparedExecutionTargetRuntime.assetDirs.xdgConfig,
          });
        }
        effectiveSkillsDir = preparedExecutionTargetRuntime.assetDirs.skills;
        if (!effectiveSkillsDir) throw new Error("OpenCode runtime skills were not staged on the execution target.");
        await ensureRemoteOpenCodeModelConfiguredAndAvailable({
          runId,
          executionTarget: atlas ? runtimeExecutionTarget! : executionTarget,
          command,
          model,
          cwd: atlas ? effectiveExecutionCwd : cwd,
          env: preparedRuntimeConfig.env,
          timeoutSec,
          graceSec,
        });
      }
      if (executionTargetIsRemote && adapterExecutionTargetUsesPaperclipBridge(runtimeExecutionTarget)) {
        paperclipBridge = await startAdapterExecutionTargetPaperclipBridge({
          runId,
          target: runtimeExecutionTarget,
          enableSandboxDuplexBridge: adapterExecutionTargetEnablesSandboxDuplexBridge(runtimeExecutionTarget),
          duplexObservabilityRecorder: adapterExecutionTargetDuplexObservabilityRecorder(runtimeExecutionTarget),
          runtimeRootDir: remoteRuntimeRootDir,
          adapterKey: "opencode",
          timeoutSec,
          hostApiToken: atlas ? authToken : preparedRuntimeConfig.env.PAPERCLIP_API_KEY,
          onLog,
        });
      }
      if (atlas && (!paperclipBridge?.env.PAPERCLIP_ATLAS_BRIDGE_TOKEN_FILE || "PAPERCLIP_API_KEY" in paperclipBridge.env)) {
        throw new Error("Atlas requires a protected callback bridge");
      }
      if (paperclipBridge) {
        Object.assign(preparedRuntimeConfig.env, paperclipBridge.env);
        loggedEnv = buildInvocationEnvForLogs(preparedRuntimeConfig.env, {
          runtimeEnv: atlas ? preparedRuntimeConfig.env : Object.fromEntries(
            Object.entries(ensurePathInEnv({ ...process.env, ...preparedRuntimeConfig.env })).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          ),
          includeRuntimeKeys: ["HOME"],
          resolvedCommand,
        });
      }

      const runtimeSessionParams = parseObject(runtime.sessionParams);
      const runtimeSessionId = atlas ? "" : asString(runtimeSessionParams.sessionId, runtime.sessionId ?? "");
      const runtimeSessionCwd = asString(runtimeSessionParams.cwd, "");
      const runtimeRemoteExecution = parseObject(runtimeSessionParams.remoteExecution);
      const canResumeSession =
        runtimeSessionId.length > 0 &&
        !runtimeSessionId.startsWith("ses_external_") &&
        !runtimeSessionParams.managedBackendID &&
        (runtimeSessionCwd.length === 0 || path.resolve(runtimeSessionCwd) === path.resolve(effectiveExecutionCwd)) &&
        adapterExecutionTargetSessionMatches(runtimeRemoteExecution, runtimeExecutionTarget);
      const sessionId = canResumeSession ? runtimeSessionId : null;
      if (executionTargetIsRemote && runtimeSessionId && !canResumeSession) {
        await onLog(
          "stdout",
          `[paperclip] OpenCode session "${runtimeSessionId}" does not match the current remote execution identity and will not be resumed in "${effectiveExecutionCwd}". Starting a fresh remote session.\n`,
        );
      } else if (runtimeSessionId && !canResumeSession) {
        await onLog(
          "stdout",
          `[paperclip] OpenCode session "${runtimeSessionId}" was saved for cwd "${runtimeSessionCwd}" and will not be resumed in "${effectiveExecutionCwd}".\n`,
        );
      }
      const commandNotes = (() => {
        const notes = [...preparedRuntimeConfig.notes];
        if (!resolvedInstructionsFilePath) return notes;
        if (instructionsPrefix.length > 0) {
          notes.push(`Loaded agent instructions from ${resolvedInstructionsFilePath}`);
          if (!atlas) {
            notes.push(
              `Prepended instructions + path directive to stdin prompt (relative references from ${instructionsDir}).`,
            );
          }
          return notes;
        }
        notes.push(
          `Configured instructionsFilePath ${resolvedInstructionsFilePath}, but file could not be read; continuing without injected instructions.`,
        );
        return notes;
      })();

      const bootstrapPromptTemplate = asString(config.bootstrapPromptTemplate, "");
      const templateData = {
        agentId: agent.id,
        companyId: agent.companyId,
        runId,
        company: { id: agent.companyId },
        agent,
        run: { id: runId, source: "on_demand" },
        context,
      };
      const buildPrompt = (resumedSession: boolean) => {
        const renderedBootstrapPrompt =
          !resumedSession && bootstrapPromptTemplate.trim().length > 0
            ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
            : "";
        const { taskContextNote, wakePrompt } = selectPaperclipPromptSections(context, {
          resumedSession,
          includeCommunicationGuidance: false,
        });
        const shouldUseResumeDeltaPrompt = resumedSession && wakePrompt.length > 0;
        const renderedPrompt = shouldUseResumeDeltaPrompt || isPaperclipRecoveryWakePayload(context.paperclipWake)
          ? ""
          : renderTemplate(promptTemplate, templateData);
        const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();
        const basePrompt = joinPromptSections([
          instructionsPrefix,
          renderedBootstrapPrompt,
          wakePrompt,
          taskContextNote,
          sessionHandoffNote,
          renderedPrompt,
        ]);
        return {
          basePrompt,
          promptMetrics: {
            promptChars: basePrompt.length,
            instructionsChars: instructionsPrefix.length,
            bootstrapPromptChars: renderedBootstrapPrompt.length,
            wakePromptChars: wakePrompt.length,
            taskContextChars: taskContextNote.length,
            sessionHandoffChars: sessionHandoffNote.length,
            heartbeatPromptChars: renderedPrompt.length,
          },
        };
      };

      // Optional diagnostic: surface OpenCode's own logs on stderr (captured into the
      // run result) so failures that OpenCode otherwise wraps as an opaque
      // "Unexpected server error" can be diagnosed in remote/sandbox runs where the
      // log file is unreachable. Toggle via PAPERCLIP_OPENCODE_PRINT_LOGS (run env,
      // then process env).
      const printLogs = !atlas && isTruthyEnvFlag(
        env.PAPERCLIP_OPENCODE_PRINT_LOGS ?? process.env.PAPERCLIP_OPENCODE_PRINT_LOGS,
      );
      const buildArgs = (resumeSessionId: string | null) => {
        if (atlasArgs) return atlasArgs;
        const args = ["run", "--format", "json"];
        if (printLogs) args.push("--print-logs");
        if (resumeSessionId) args.push("--session", resumeSessionId);
        if (model) args.push("--model", model);
        const modelHasVariant = model !== openCodeCatalogModelId(model);
        if (variant && !modelHasVariant) args.push("--variant", variant);
        // OpenCode prefers the inherited PWD over process.cwd(). Use the realized
        // workspace unless the operator already selected a directory explicitly.
        const optionTerminator = extraArgs.indexOf("--");
        const extraOptionArgs = optionTerminator === -1 ? extraArgs : extraArgs.slice(0, optionTerminator);
        if (executionTargetIsRemote && !modelHasVariant && !extraOptionArgs.some((arg) => arg === "--dir" || arg.startsWith("--dir="))) {
          args.push("--dir", effectiveExecutionCwd);
        }
        // Attach only this run's assets; never install into a shared personal home.
        for (const skill of selectedSkills) {
          const paths = executionTargetIsRemote ? path.posix : path;
          args.push("--file", paths.join(effectiveSkillsDir, skill.runtimeName, "SKILL.md"));
        }
        if (extraArgs.length > 0) args.push(...extraArgs);
        return args;
      };

      // Remote targets receive only the prepared environment, never host keys.
      const accountingEnv = executionTargetIsRemote ? preparedRuntimeConfig.env : runtimeEnv;
      const runAttempt = async (resumeSessionId: string | null) => {
        await hydrateFreshSessionHandoff(ctx, { resumedSession: Boolean(resumeSessionId) });
        const { basePrompt, promptMetrics } = buildPrompt(Boolean(resumeSessionId));
        const prompt = joinPromptSections([
          selectInitialCommunicationGuidance(context, { resumedSession: Boolean(resumeSessionId) }),
          basePrompt,
        ]);
        const args = buildArgs(resumeSessionId);
        if (onMeta) {
          await onMeta({
            adapterType: "opencode_local",
            command: resolvedCommand,
            cwd: effectiveExecutionCwd,
            commandNotes,
            commandArgs: [...args, `<stdin prompt ${prompt.length} chars>`],
            env: loggedEnv,
            prompt,
            promptMetrics: { ...promptMetrics, promptChars: prompt.length },
            context,
          });
        }

        const consumeAccounting = createOpenCodeJsonlParser();
        let hasAccounting = false;
        const accountingLog = createUsageCheckpointLog(onLog, ctx.onUsage ?? (async () => {}), stdout => {
          hasAccounting = true;
          const parsed = consumeAccounting(stdout);
          const provider = parseModelProvider(model || null);
          return { usage: parsed.usageReported ? parsed.usage : undefined, costUsd: parsed.costUsd,
            costStatus: parsed.usageComplete || parsed.costUsd != null ? undefined : "unpriced",
            usageBasis: "per_run", provider, biller: resolveOpenCodeBiller(accountingEnv, provider), billingType: apiKeyBillingType(provider, accountingEnv), model, complete: false };
        });
        const proc = await runAdapterExecutionTargetProcess(runId, runtimeExecutionTarget, command, args, {
          onProcessStopped: providerStop.beginInvocation(),
          // Keep a long sandbox run off the synchronous command HTTP request.
          // Probes and preparation keep their existing execution paths.
          ...(runtimeExecutionTarget?.kind === "remote" && runtimeExecutionTarget.transport === "sandbox"
            && runtimeExecutionTarget.providerKey === "daytona" ? { useSession: true } : {}),
          cwd: atlas ? effectiveExecutionCwd : cwd,
          env: preparedRuntimeConfig.env,
          stdin: prompt,
          timeoutSec,
          graceSec,
          onSpawn,
          onRuntimeProgress: ctx.onRuntimeProgress,
          onLog: accountingLog,
          runLogTail: paperclipBridge?.runLogTail,
          settleRunDisposition: paperclipBridge?.settleRunDisposition,
        });
        // Parse any unterminated final record before deciding whether its usage
        // is complete. A clean exit alone cannot turn absent counters into zero.
        await accountingLog.flush();
        const retainedAccounting = consumeAccounting("");
        await accountingLog.flush({ complete: proc.exitCode === 0 && !proc.timedOut && !proc.signal
          && (retainedAccounting.usageComplete || retainedAccounting.costUsd != null) });
        // Display output is capped by the process transport. Keep accounting
        // from the full stream, including when no checkpoint callback is installed.
        const parsed = parseOpenCodeJsonl(proc.stdout);
        if (hasAccounting) {
          const retained = consumeAccounting("");
          parsed.usage = retained.usage;
          parsed.usageReported = retained.usageReported;
          parsed.usageComplete = retained.usageComplete;
          parsed.costUsd = retained.costUsd;
        }
        return { proc, rawStderr: proc.stderr, parsed };
      };

      const toResult = (
        attempt: {
          proc: { exitCode: number | null; signal: string | null; timedOut: boolean; stdout: string; stderr: string; errorCode?: string | null };
          rawStderr: string;
          parsed: ReturnType<typeof parseOpenCodeJsonl>;
        },
        clearSessionOnMissingSession = false,
      ): AdapterExecutionResult => {
        if (attempt.proc.timedOut) {
          return {
            exitCode: attempt.proc.exitCode,
            signal: attempt.proc.signal,
            timedOut: true,
            usageComplete: false,
            usage: attempt.parsed.usageReported ? attempt.parsed.usage : undefined,
            usageBasis: "per_run",
            provider: parseModelProvider(model || null),
            biller: resolveOpenCodeBiller(accountingEnv, parseModelProvider(model || null)),
            model,
            billingType: apiKeyBillingType(parseModelProvider(model || null), accountingEnv),
            costUsd: attempt.parsed.costUsd,
            costStatus: attempt.parsed.usageComplete || attempt.parsed.costUsd != null ? undefined : "unpriced",
            // A provider or output-observation timeout can arrive before the
            // configured execution deadline. The boolean does not prove which
            // timer fired, and provider stderr is not safe exception text.
            errorMessage: "OpenCode execution timed out",
            resultJson: { adapterExecutionTimeout },
            clearSession: clearSessionOnMissingSession,
          };
        }

        const resolvedSessionId =
          attempt.parsed.sessionId ??
          (clearSessionOnMissingSession ? null : sessionId);
        const resolvedSessionParams = resolvedSessionId
          ? ({
              sessionId: resolvedSessionId,
              cwd: effectiveExecutionCwd,
              ...(workspaceId ? { workspaceId } : {}),
              ...(workspaceRepoUrl ? { repoUrl: workspaceRepoUrl } : {}),
              ...(workspaceRepoRef ? { repoRef: workspaceRepoRef } : {}),
              ...(executionTargetIsRemote
                ? {
                    remoteExecution: adapterExecutionTargetSessionIdentity(runtimeExecutionTarget),
                  }
                : {}),
            } as Record<string, unknown>)
          : null;

        const parsedError = typeof attempt.parsed.errorMessage === "string" ? attempt.parsed.errorMessage.trim() : "";
        const stderrLine = firstNonEmptyLine(attempt.proc.stderr);
        const rawExitCode = attempt.proc.exitCode;
        const synthesizedExitCode = parsedError && (rawExitCode ?? 0) === 0 ? 1 : rawExitCode;
        const fallbackErrorMessage =
          parsedError ||
          stderrLine ||
          `OpenCode exited with code ${synthesizedExitCode ?? -1}`;
        const modelId = model || null;

        return {
          exitCode: synthesizedExitCode,
          signal: attempt.proc.signal,
          timedOut: false,
          usageComplete: attempt.proc.exitCode === 0 && !attempt.proc.signal
            && (attempt.parsed.usageComplete || attempt.parsed.costUsd != null),
          usageBasis: "per_run",
          errorMessage: (synthesizedExitCode ?? 0) === 0 ? null : fallbackErrorMessage,
          // Forward the transport-level error code from the run-disposition seam.
          // A lost duplex control channel surfaces the typed `duplex_channel_lost`
          // code; every other result carries no code here.
          errorCode: attempt.proc.errorCode ?? null,
          usage: attempt.parsed.usageReported ? attempt.parsed.usage : undefined,
          sessionId: resolvedSessionId,
          sessionParams: resolvedSessionParams,
          sessionDisplayId: resolvedSessionId,
          provider: parseModelProvider(modelId),
          biller: resolveOpenCodeBiller(accountingEnv, parseModelProvider(modelId)),
          model: modelId,
          billingType: apiKeyBillingType(parseModelProvider(modelId), accountingEnv),
          costUsd: attempt.parsed.costUsd,
          costStatus: attempt.parsed.usageComplete || attempt.parsed.costUsd != null ? undefined : "unpriced",
          resultJson: {
            adapterExecutionTimeout,
            stdout: attempt.proc.stdout,
            stderr: attempt.proc.stderr,
            ...(synthesizedExitCode === 0 && !attempt.proc.signal && attempt.parsed.finalResponseText
              ? { finalResponse: { disposition: "final", text: attempt.parsed.finalResponseText } }
              : {}),
          },
          summary: attempt.parsed.summary,
          clearSession: Boolean((clearSessionOnMissingSession || (runtimeSessionId && !canResumeSession)) && !attempt.parsed.sessionId),
        };
      };

      const initial = await runAttempt(sessionId);
      const initialFailed =
        !initial.proc.timedOut && ((initial.proc.exitCode ?? 0) !== 0 || Boolean(initial.parsed.errorMessage));
      if (
        sessionId &&
        initialFailed &&
        isOpenCodeUnknownSessionError(initial.proc.stdout, initial.rawStderr)
      ) {
        await onLog(
          "stdout",
          `[paperclip] OpenCode session "${sessionId}" is unavailable; retrying with a fresh session.\n`,
        );
        const retry = await runAttempt(null);
        return toResult(retry, true);
      }

      return toResult(initial);
    } finally {
      try {
        await providerStop.collectBeforeRestore();
      } finally {
        try {
          await paperclipBridge?.stop();
        } finally {
          await restoreRemoteWorkspace?.();
        }
      }
    }
  } finally {
    try {
      if (localSkillsDir) await fs.rm(path.dirname(localSkillsDir), { recursive: true, force: true });
    } finally {
      await preparedRuntimeConfig.cleanup();
    }
  }
}
