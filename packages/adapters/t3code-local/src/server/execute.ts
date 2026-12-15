import { createHash, randomUUID, sign, type KeyObject } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import {
  adapterExecutionTargetIsRemote,
  readAdapterExecutionTarget,
} from "@paperclipai/adapter-utils/execution-target";
import { createProviderStoppedBoundary } from "@paperclipai/adapter-utils/provider-stopped-boundary";
import { readAtlasInstructionsFile } from "@paperclipai/adapter-utils/ssh";
import {
  asNumber,
  asString,
  buildInvocationEnvForLogs,
  ChildProcessDidNotStartError,
  ensureAbsoluteDirectory,
  ensureCommandResolvable,
  ensurePathInEnv,
  hydrateFreshSessionHandoff,
  isForbiddenConfigEnvKey,
  isPaperclipRecoveryWakePayload,
  joinPromptSections,
  parseObject,
  renderTemplate,
  resolveCommandForLogs,
  runChildProcess,
  selectInitialCommunicationGuidance,
  selectPaperclipPromptSections,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE,
  type RunProcessResult,
} from "@paperclipai/adapter-utils/server-utils";
import { inspectPinnedThread, readNativeServerOrigin, recoverPaperclipAdmission, resolvePinnedProject, stopNativeThread, type AdmissionLookup, type PinnedProject } from "./native-rpc.js";
import { nativeProduct, readAdmissionKey, resolveAdmissionLauncher } from "./admission.js";
import { readT3Options, resolveT3Options, T3_OPTIONS_INVALID, T3_OPTIONS_NEED_MODEL } from "./options.js";
import { canonicalT3Workspace } from "./workspace.js";
import {
  firstNonEmptyLine,
  isPaperclipAdmissionDaemonError,
  isT3ProjectNotFound,
  isT3ServerUnavailable,
  isT3ThreadNotFound,
  parseT3AdmissionReceipt,
  parseT3RunResult,
  parseT3ThreadList,
  T3_STOPPED_STATUSES,
  type T3RunResult,
} from "./parse.js";

const HELPER_TIMEOUT_SEC = 30;
const STOP_POLL_MS = 1000;
const ADMISSION_LIFETIME_SEC = 180;
const T3_MESSAGE_LIMIT = 120_000;

function admissionRequestId(runId: string): string {
  return /^[A-Za-z0-9_-]{1,128}$/.test(runId)
    ? runId
    : createHash("sha256").update(runId).digest("hex");
}

interface Attempt {
  proc: RunProcessResult;
  result: T3RunResult | null;
  threadId: string | null;
  admittedRunId: string | null;
  stopDeadline?: number;
  earlyStop?: Promise<string | null>;
  markStopped: () => void;
}

function configError(message: string): AdapterExecutionResult {
  return {
    exitCode: 1,
    signal: null,
    timedOut: false,
    errorCode: "t3code_config_invalid",
    errorMessage: message,
    executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
  };
}

function exitedCleanly(proc: RunProcessResult): boolean {
  return !proc.timedOut && proc.signal === null && proc.exitCode !== null;
}

const T3_THREAD_READ_LINKS_HINT =
  " Thread ids belong to one environment: for a thread on a linked one, find it with `t3_environment_links` and pass its `environmentId` to a tool that takes one.";

function pinnedThreadShowUnavailable(preflight: RunProcessResult, threadId: string): boolean {
  if (!exitedCleanly(preflight) || preflight.exitCode === 0 || preflight.stdout.length !== 0) return false;
  const diagnostic = preflight.stderr.replace(/\r?\n$/, "");
  const unavailable = `Thread ${threadId} is no longer available.`;
  return diagnostic === unavailable || diagnostic === `${unavailable}${T3_THREAD_READ_LINKS_HINT}`;
}

function failedBeforeLaunch(proc: RunProcessResult): boolean {
  return exitedCleanly(proc) && (
    isT3ServerUnavailable(proc.stderr) || isT3ProjectNotFound(proc.stderr) || isT3ThreadNotFound(proc.stderr)
  );
}

function pinnedAdmissionRejection(
  proc: RunProcessResult, provider: string, model: string, projectRef: string,
  { product, env, cwd }: { product: "canicode" | "m3" | "t3"; env: Record<string, string>; cwd: string },
  threadId: string | null,
): string | null {
  if (!exitedCleanly(proc) || proc.exitCode === 0) return null;
  const stdout = proc.stdout.trim();
  const diagnostic = proc.stderr.trim() || stdout;
  // Phase 1A emits these before the launch/send is accepted. Any other stdout
  // may include a launch identity, even if it is not a full --wait result.
  if (stdout && stdout !== diagnostic) return null;
  if (isPaperclipAdmissionDaemonError(diagnostic)) return diagnostic;
  const canicode = product === "canicode";
  const baseDir = canicode ? env.CANICODE_HOME : env.M3CODE_BASE_DIR || env.T3CODE_HOME;
  const cliBrand = canicode ? "T3 Code" : "M3 Code";
  if (proc.stdout.length === 0 && baseDir && !/[\r\n]/.test(diagnostic) && (
    diagnostic === `No running ${cliBrand} server uses ${baseDir}. Start ${cliBrand}, then retry.` ||
    diagnostic === `No running ${cliBrand} server uses ${path.resolve(cwd, baseDir.trim())}. Start ${cliBrand}, then retry.`
  )) return diagnostic;
  if (canicode && proc.stdout.length === 0 &&
      diagnostic === `No T3 Code project matches '${projectRef}'. Pass a project id or a path inside a project.`) return diagnostic;
  // Canicode checks the project's provider before creating the thread. A send
  // can target an existing session, so it still needs the ordinary Stop proof.
  if (canicode && !threadId && proc.exitCode === 1 && !proc.stdout &&
      diagnostic === `Provider instance "${provider}" is disabled for project ${projectRef}.`) return diagnostic;
  switch (diagnostic) {
    case "Could not read the Paperclip admission file.":
    case "Paperclip admission must be used outside a provider's scoped MCP session.":
    case "Paperclip requires its admitted primary tuple and pinned project checkout.":
    case "The Paperclip project or checkout no longer matches the admission.":
    case "Sending to a Paperclip thread requires its signed continuation admission.":
      return diagnostic;
    default:
      return !diagnostic.includes("\n") && (
        diagnostic.startsWith(`Model ${model} is not advertised by provider ${provider}. `) ||
        diagnostic.startsWith(`Model ${model} needs provider ${provider} at `) ||
        diagnostic.startsWith(`Model ${model} on provider ${provider} rejected options: `)
      ) ? diagnostic : null;
  }
}

function cancellationAcknowledged() {
  return { executionCancellation: { state: "acknowledged", acknowledgedAt: new Date().toISOString(), forced: false } };
}

function stoppedBeforeTurn(): AdapterExecutionResult {
  return {
    exitCode: null,
    signal: null,
    timedOut: false,
    errorCode: "cancelled",
    errorMessage: "Stopped before T3 Code started a turn",
    executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    resultJson: cancellationAcknowledged(),
  };
}

function shellWord(value: string) {
  return /^[a-zA-Z0-9_./:@%-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  if (!ctx.authToken) return executeTurn(ctx, "");

  const authId = randomUUID();
  const name = `paperclip-t3-auth-${authId}`;
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  const scoped = ctx.config.sandboxPermissions !== undefined;
  if (scoped && (!runtimeDir || !path.isAbsolute(runtimeDir))) {
    return configError("Canicode sandbox requires a private runtime directory.");
  }
  const createAuthDir = async (parent: string) => {
    const dir = path.join(parent, name);
    await fs.mkdir(dir, { mode: 0o700 });
    return dir;
  };
  let authDir: string | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let replacingToken: Promise<void> | undefined;
  let active = true;
  try {
    authDir = runtimeDir && path.isAbsolute(runtimeDir)
      ? scoped ? await createAuthDir(runtimeDir) : await createAuthDir(runtimeDir).catch(() => createAuthDir(os.tmpdir()))
      : await createAuthDir(os.tmpdir());
    const tokenPath = path.join(authDir, "token");
    await fs.writeFile(tokenPath, ctx.authToken, { mode: 0o600, flag: "wx" });
    const refresh = ctx.authTokenRefresh;
    if (refresh) {
      const scheduleRefresh = () => {
        refreshTimer = setTimeout(async () => {
          if (!active || ctx.signal?.aborted) return;
          try {
            const token = await refresh.refresh();
            if (!token || !active || ctx.signal?.aborted) return;
            const nextTokenPath = path.join(authDir!, `token-${randomUUID()}`);
            replacingToken = fs.writeFile(nextTokenPath, token, { mode: 0o600, flag: "wx" })
              .then(() => fs.rename(nextTokenPath, tokenPath))
              .finally(() => fs.rm(nextTokenPath, { force: true }));
            await replacingToken;
          } catch {
            // A transient failure leaves the previous token intact until it expires.
          }
          if (active && !ctx.signal?.aborted) scheduleRefresh();
        }, refresh.intervalMs);
        refreshTimer.unref();
      };
      scheduleRefresh();
    }
    const apiUrl = asString(ctx.context.paperclipApiBaseUrl, "").trim() ||
      asString(ctx.context.paperclipApiUrl, "").trim() || process.env.PAPERCLIP_API_URL || "";
    const runTokenPath = scoped ? "/run/paperclip/token" : tokenPath;
    return await executeTurn(ctx, [
      "# Paperclip run context",
      `PAPERCLIP_API_URL=${apiUrl}`,
      `PAPERCLIP_COMPANY_ID=${ctx.agent.companyId}`,
      `PAPERCLIP_AGENT_ID=${ctx.agent.id}`,
      `PAPERCLIP_RUN_ID=${ctx.runId}`,
      `PAPERCLIP_API_KEY_FILE=${runTokenPath}`,
      "For stock scripts (such as paperclip-issue-update.sh) and direct HTTP requests, run:",
      `export PAPERCLIP_API_URL=${shellWord(apiUrl)} PAPERCLIP_RUN_ID=${shellWord(ctx.runId)} PAPERCLIP_API_KEY_FILE=${shellWord(runTokenPath)}`,
      'Read the current key from "$PAPERCLIP_API_KEY_FILE" for each request; for scripts that require the key in the environment, prefix the command with PAPERCLIP_API_KEY="$(cat "$PAPERCLIP_API_KEY_FILE")".',
      'For write requests, include -H "X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID".',
      "Do not use the bare paperclip CLI wrapper's default authentication: it pins the operator key. Do not print or persist the run key.",
    ].join("\n"), authId);
  } finally {
    active = false;
    clearTimeout(refreshTimer);
    await replacingToken?.catch(() => undefined);
    if (authDir) await fs.rm(authDir, { recursive: true, force: true });
  }
}

async function executeTurn(ctx: AdapterExecutionContext, runContext: string, authId?: string): Promise<AdapterExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn, signal } = ctx;
  await ctx.onCancellationReady?.();
  if (signal?.aborted) {
    return stoppedBeforeTurn();
  }
  const executionTarget = readAdapterExecutionTarget({
    executionTarget: ctx.executionTarget,
    legacyRemoteExecution: ctx.executionTransport?.remoteExecution,
  });
  if (adapterExecutionTargetIsRemote(executionTarget)) {
    return configError("t3code_local runs only on the Paperclip host; it needs the local T3 Code server.");
  }

  const command = asString(config.command, "t3");
  const env = Object.fromEntries(
    Object.entries(parseObject(config.env)).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && !isForbiddenConfigEnvKey(entry[0]),
    ),
  );
  const runtimeEnv = ensurePathInEnv({ ...process.env, ...env });
  let product: "canicode" | "m3" | "t3";
  try {
    product = nativeProduct(command, runtimeEnv, config.product);
  } catch (error) {
    return configError((error as Error).message);
  }
  const canicode = product === "canicode";
  const pinnedProduct = canicode ? "Canicode" : "M3";
  const provider = asString(config.provider, "").trim();
  const model = asString(config.model, "").trim();
  if (Boolean(provider) !== Boolean(model)) {
    return configError("T3 Code needs provider and model together. Set both, or neither to use the project's default model.");
  }
  const options = resolveT3Options(config);
  if (options === null) return configError(T3_OPTIONS_INVALID);
  const pinned = config.enforcePinnedSession === true;
  const canDelegate = canicode && config.canDelegate === true;
  const taskSnapshot = config.taskSnapshot;
  const permissions = config.sandboxPermissions;
  if (permissions !== undefined && (!authId || taskSnapshot === undefined ||
      (permissions !== "read_only" && permissions !== "scoped_edit"))) {
    return configError("Canicode sandbox requires authenticated, scoped single-run admission.");
  }
  if (taskSnapshot !== undefined) {
    if (!pinned || !canicode || typeof taskSnapshot !== "string" ||
        taskSnapshot.length !== 64 || /[^0-9a-f]/.test(taskSnapshot)) {
      return configError("taskSnapshot must be a lowercase SHA-256 digest for pinned Canicode.");
    }
    if (canDelegate) return configError("Pinned Canicode taskSnapshot launches cannot delegate.");
  }
  if ((options || pinned) && (!provider || !model)) return configError(T3_OPTIONS_NEED_MODEL);
  const timeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 15);
  const promptTemplate = asString(
    config.promptTemplate,
    context.conversationMode === true
      ? DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE
      : DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  );

  const workspaceContext = parseObject(context.paperclipWorkspace);
  const configuredCwd = asString(config.cwd, "");
  const useConfiguredInsteadOfAgentHome =
    asString(workspaceContext.source, "") === "agent_home" && configuredCwd.length > 0;
  const allowedRoots: unknown[] = Array.isArray(config.allowedWorkspaceRoots) ? config.allowedWorkspaceRoots : [];
  const cwd = pinned
    ? canonicalT3Workspace(configuredCwd, allowedRoots)
    : (useConfiguredInsteadOfAgentHome ? "" : asString(workspaceContext.cwd, "")) || configuredCwd || process.cwd();
  if (!cwd || (pinned && cwd !== configuredCwd)) {
    return configError(`Pinned ${pinnedProduct} workspace must be an existing canonical directory inside an allowed workspace root.`);
  }
  await ensureAbsoluteDirectory(cwd, {
    createIfMissing: !pinned && executionTarget?.workspaceRealization?.mode !== "in_place",
  });

  let admissionKey: KeyObject | undefined;
  let executable = command;
  try {
    if (pinned) {
      admissionKey = await readAdmissionKey(asString(config.admissionPrivateKeyFile, ""), pinnedProduct);
      executable = resolveAdmissionLauncher(command, cwd, [cwd, ...allowedRoots,
        ...(Array.isArray(config.launcherExcludedWorkspaceRoots) ? config.launcherExcludedWorkspaceRoots : []),
      ], runtimeEnv);
    } else {
      await ensureCommandResolvable(command, cwd, runtimeEnv);
    }
  } catch (error) {
    return configError((error as Error).message);
  }
  if (signal?.aborted) return stoppedBeforeTurn();
  const resolvedCommand = pinned ? executable : await resolveCommandForLogs(command, cwd, runtimeEnv);

  const sessionParams = parseObject(runtime.sessionParams);
  const storedThreadId = taskSnapshot === undefined ? asString(sessionParams.threadId, runtime.sessionId ?? "").trim() : "";
  const storedCwd = asString(sessionParams.cwd, "");
  const cwdMatches = storedCwd.length === 0 || path.resolve(storedCwd) === path.resolve(cwd);
  const storedSelection = `${asString(sessionParams.provider, "")}/${asString(sessionParams.model, "")}`;
  const selectionMatches = asString(sessionParams.provider, "") === provider && asString(sessionParams.model, "") === model;
  const optionsMatch = JSON.stringify(readT3Options(sessionParams.options)) === JSON.stringify(options);
  const canResume = !pinned && storedThreadId.length > 0 && cwdMatches && selectionMatches && optionsMatch;
  const optionIds = options ? Object.keys(options).sort() : [];
  if (storedThreadId && !cwdMatches) {
    await onLog(
      "stdout",
      `[paperclip] T3 Code thread "${storedThreadId}" was saved for cwd "${storedCwd}" and will not be resumed in "${cwd}".\n`,
    );
  } else if (storedThreadId && !selectionMatches) {
    await onLog(
      "stdout",
      `[paperclip] T3 Code thread "${storedThreadId}" used provider/model "${storedSelection}"; starting a new thread for "${provider}/${model}".\n`,
    );
  } else if (storedThreadId && !optionsMatch) {
    await onLog("stdout", `[paperclip] T3 Code options changed; starting a new thread instead of resuming "${storedThreadId}".\n`);
  }

  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  let instructionsPrefix = "";
  if (instructionsFilePath) {
    const instructionsDir = `${path.dirname(instructionsFilePath)}/`;
    try {
      instructionsPrefix =
        `${await (pinned ? readAtlasInstructionsFile(instructionsFilePath) : fs.readFile(instructionsFilePath, "utf8"))}\n\n` +
        `The above agent instructions were loaded from ${instructionsFilePath}. ` +
        `Resolve any relative file references from ${instructionsDir}.\n\n`;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return configError(`Could not read agent instructions file "${instructionsFilePath}": ${reason}`);
    }
  }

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
  const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();

  const buildPrompt = async (resumed: boolean) => {
    await hydrateFreshSessionHandoff(ctx, { resumedSession: resumed });
    const bootstrapPrompt = !resumed && bootstrapPromptTemplate.trim().length > 0
      ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
      : "";
    const guidance = selectInitialCommunicationGuidance(context, { resumedSession: resumed });
    const renderPrompt = (input: typeof context) => {
      const { wakePrompt, taskContextNote } = selectPaperclipPromptSections(input, {
        resumedSession: resumed,
        includeCommunicationGuidance: false,
      });
      const renderedPrompt = (resumed && wakePrompt.length > 0)
        || isPaperclipRecoveryWakePayload(input.paperclipWake)
        ? ""
        : renderTemplate(promptTemplate, templateData);
      return joinPromptSections([
        runContext,
        guidance,
        instructionsPrefix,
        bootstrapPrompt,
        wakePrompt,
        taskContextNote,
        sessionHandoffNote,
        renderedPrompt,
      ]);
    };
    const prompt = renderPrompt(context);
    if (prompt.length <= T3_MESSAGE_LIMIT) return prompt;

    // Keep every decision and its record ID. Only the stored proof bodies are
    // optional on the wire; the brief, messages and approvals must stay intact.
    const wake = parseObject(context.paperclipWake);
    const continuation = parseObject(wake.executionContinuation);
    if (!Array.isArray(continuation.recoveryOutcomes)) return prompt;
    const recoveryOutcomes = continuation.recoveryOutcomes.map((outcome) => {
      const { outcomeEvidence, workspaceRepairEvidence, ...decision } = parseObject(outcome.decision);
      if (outcomeEvidence == null && workspaceRepairEvidence == null) return outcome;
      return { ...outcome, decision: { ...decision, contentOmitted: true } };
    });
    return renderPrompt({
      ...context,
      paperclipWake: { ...wake, executionContinuation: { ...continuation, recoveryOutcomes } },
    });
  };

  const runT3 = (args: string[], options: { helper?: string; stdin?: string; timeoutSec?: number; signal?: AbortSignal; onSpawn?: typeof onSpawn; onStdoutChunk?: (chunk: string) => void } = {}) =>
    runChildProcess(options.helper ? `${runId}:${options.helper}` : runId, executable, args, {
      cwd,
      env,
      stdin: options.stdin,
      signal: options.signal,
      timeoutSec: options.timeoutSec ?? (options.helper ? HELPER_TIMEOUT_SEC : timeoutSec),
      graceSec: options.helper ? 1 : graceSec,
      onLog,
      onStdoutChunk: options.onStdoutChunk,
      onSpawn: options.helper ? undefined : options.onSpawn ?? onSpawn,
    });

  const title = `Paperclip: ${agent.name} (${runId})`;
  const stopBudgetSec = Math.max(graceSec, 5);
  const providerStop = createProviderStoppedBoundary(ctx.onProviderStopped);
  const nativeSession = { runId, command, executable, cwd, env, product };
  let projectRef = cwd;
  let project: PinnedProject | null = null;
  let bootstrapError: string | null = null;

  const runTurn = async (threadId: string | null): Promise<Attempt | null> => {
    if (signal?.aborted) return null;
    const prompt = await buildPrompt(Boolean(threadId));
    if (signal?.aborted) return null;
    if (prompt.length > T3_MESSAGE_LIMIT) {
      bootstrapError = `T3 Code message exceeds ${T3_MESSAGE_LIMIT} characters after recovery evidence compaction.`;
      return null;
    }
    const args = threadId
      ? ["thread", "send", threadId, "-", "--wait", "--json"]
      : [
        "thread", "start", projectRef, "-",
        ...(provider ? ["--provider", provider, "--model", model] : []),
        ...optionIds.flatMap((id) => ["--option", `${id}=${options![id]}`]),
        "--title", title, "--wait", "--json",
      ];
    let lookup: AdmissionLookup | undefined;
    let revoke: (() => Promise<void>) | undefined;
    const revokeProjectRead = () => {
      if (!revoke) return;
      void revoke().catch(() => undefined);
      revoke = undefined;
    };
    let admissionDir: string | undefined;
    try {
      let launchArgs = args;
      if (project && admissionKey) {
        const requestId = admissionRequestId(runId);
        const request: AdmissionLookup = threadId ? { action: "send", threadId, requestId } : { action: "start", requestId };
        if (canicode) lookup = request;
        const environmentId = canicode ? asString(config.canicodeEnvironmentId, "").trim() : "";
        const claim = {
          ...request,
          ...(environmentId ? { environmentId } : {}),
          ...(canDelegate ? { canDelegate: true } : {}),
          ...(request.action === "start" && taskSnapshot !== undefined ? { taskSnapshot } : {}),
          ...(permissions !== undefined ? { sandbox: { permissions, authId } } : {}),
          projectId: project.id,
          projectUpdatedAt: project.updatedAt,
          workspaceRoot: cwd,
          primary: {
            providerInstanceId: provider,
            model,
            options: optionIds.map((id) => ({ id, value: options![id] })),
          },
          expiresAt: Math.floor(Date.now() / 1000) + ADMISSION_LIFETIME_SEC,
        };
        const payload = Buffer.from(JSON.stringify(claim)).toString("base64url");
        const domain = permissions !== undefined ? "canicode-paperclip-sandbox-v1"
          : canicode ? "canicode-paperclip-launch-v1" : "m3-paperclip-launch-v1";
        const signature = sign(null, Buffer.from(`${domain}.${payload}`), admissionKey).toString("base64url");
        try {
          admissionDir = await fs.mkdtemp(path.join(os.tmpdir(), `paperclip-${canicode ? "canicode" : "m3"}-admission-`));
          const admissionFile = path.join(admissionDir, "launch");
          await fs.writeFile(admissionFile, `${payload}.${signature}`, { mode: 0o600, flag: "wx" });
          launchArgs = [...args, "--admission", admissionFile];
        } catch {
          bootstrapError = `Pinned ${pinnedProduct} could not stage the signed admission file.`;
          return null;
        }
      }
      if (signal?.aborted) return null;
      // The controller arms the stop hold in onMeta, after staging succeeds.
      await onMeta?.({
        adapterType: "t3code_local",
        command: resolvedCommand,
        cwd,
        commandArgs: args,
        commandNotes: [
          threadId
            ? `Queued the message on T3 Code thread ${threadId}.`
            : pinned ? `Started a new ${canicode ? "Canicode" : "M3 Code"} thread in the verified project.` : "Started a new T3 Code thread in the project containing the cwd.",
          "The message is passed on stdin.",
        ],
        env: buildInvocationEnvForLogs(env, { resolvedCommand }),
        prompt,
        promptMetrics: { promptChars: prompt.length, instructionsChars: instructionsPrefix.length },
        context,
        ...(pinned ? { admissionExecutable: executable } : {}),
        ...(lookup ? { admissionLookup: lookup } : {}),
      });
      if (signal?.aborted) return null;
      if (project) {
        if (canonicalT3Workspace(cwd, allowedRoots) !== cwd) {
          bootstrapError = `Pinned ${pinnedProduct} workspace changed before thread start`;
          return null;
        }
        // The daemon also verifies the signed revision at launch.
        const snapshot = await resolvePinnedProject(nativeSession, allowedRoots);
        revoke = snapshot?.revoke;
        if (signal?.aborted) return null;
        if (canonicalT3Workspace(cwd, allowedRoots) !== cwd) {
          bootstrapError = `Pinned ${pinnedProduct} workspace changed before thread start`;
          return null;
        }
        const current = snapshot?.project;
        if (current?.id !== project.id || current.updatedAt !== project.updatedAt) {
          bootstrapError = `Pinned ${pinnedProduct} project changed before thread start`;
          return null;
        }
      }
      const markStopped = providerStop.beginInvocation();
      const receipt: { current?: { threadId: string; admittedRunId: string }; persistence?: Promise<void> } = {};
      let earlyStop: Promise<string | null> | undefined;
      const beginGuardedStop = () => {
        const exact = receipt.current;
        if (!signal?.aborted || !exact || earlyStop) return;
        earlyStop = stopNativeThread({ ...nativeSession, threadId: exact.threadId, daemonRunId: exact.admittedRunId,
          deadline: Date.now() + stopBudgetSec * 1000, budgetSec: stopBudgetSec, pinned: true })
          .catch(() => "Could not verify the guarded Canicode stop.");
      };
      if (lookup) signal?.addEventListener("abort", beginGuardedStop, { once: true });
      const persistReceipt = (value: { threadId: string; admittedRunId: string }) => {
        receipt.current = value;
        const persistence = Promise.resolve().then(() => ctx.onAdmissionReceipt?.(value));
        receipt.persistence = persistence;
        // The launcher can fail or stay open after stdout delivers the receipt.
        // Handle rejection now; still require persistence before using the proof.
        void persistence.catch(() => undefined);
        return persistence;
      };
      let partialLine = "";
      const proc = await runT3(launchArgs, {
        stdin: prompt,
        signal,
        onSpawn: revoke ? async (meta) => {
          revokeProjectRead();
          await onSpawn?.(meta);
        } : undefined,
        onStdoutChunk: lookup ? chunk => {
          if (receipt.current) return;
          const lines = (partialLine + chunk).split("\n");
          partialLine = lines.pop()!;
          if (partialLine.length > 64 * 1024) partialLine = "";
          for (const line of lines) {
            const value = parseT3AdmissionReceipt(line);
            if (!value || (threadId && value.threadId !== threadId)) continue;
            void persistReceipt(value);
            beginGuardedStop();
            break;
          }
        } : undefined,
      }).finally(() => signal?.removeEventListener("abort", beginGuardedStop)).catch(error => {
        if (!pinned || !(error instanceof ChildProcessDidNotStartError)) throw error;
        bootstrapError = error.message;
        markStopped();
        return null;
      });
      if (!proc) {
        await providerStop.collectBeforeRestore();
        return null;
      }
      if (signal?.aborted && proc.startedAt === null) return null;
      let result = parseT3RunResult(proc.stdout);
      if (pinned && threadId && result?.threadId !== threadId) result = null;
      if (lookup) {
        if (!receipt.current && partialLine) {
          const value = parseT3AdmissionReceipt(partialLine);
          if (value && (!threadId || value.threadId === threadId)) await persistReceipt(value);
        }
        const needsRecovery = !receipt.current && !result?.admittedRunId &&
          !(signal?.aborted && proc.stdinWriteAttempted === false) &&
          !pinnedAdmissionRejection(proc, provider, model, projectRef, nativeSession, threadId);
        const stopDeadline = needsRecovery ? Date.now() + stopBudgetSec * 1000 : undefined;
        const exact = receipt.current ?? (result?.admittedRunId
          ? { threadId: result.threadId, admittedRunId: result.admittedRunId }
          : needsRecovery ? await recoverPaperclipAdmission(nativeSession, lookup, stopDeadline) : null);
        if (exact) {
          await (receipt.persistence ?? persistReceipt(exact));
          if (result && (result.threadId !== exact.threadId ||
              (result.admittedRunId && result.admittedRunId !== exact.admittedRunId))) result = null;
        }
        return { proc, result, threadId: exact?.threadId ?? threadId,
          admittedRunId: exact?.admittedRunId ?? null, stopDeadline, earlyStop, markStopped };
      }
      return { proc, result, threadId, admittedRunId: result?.admittedRunId ?? null, markStopped };
    } finally {
      revokeProjectRead();
      if (admissionDir) await fs.rm(admissionDir, { recursive: true, force: true });
    }
  };

  const addProject = (baseDir?: string) => {
    const args = ["project", "add", cwd];
    if (baseDir) args.push("--base-dir", baseDir);
    return runT3(args, { helper: "project-add", signal });
  };

  const startThread = async (): Promise<Attempt | null> => {
    if (pinned) return runTurn(null);
    const first = await runTurn(null);
    if (!first || first.result || !exitedCleanly(first.proc) || !isT3ProjectNotFound(first.proc.stderr)) return first;
    if (signal?.aborted) return first;
    await onLog("stdout", `[paperclip] No T3 Code project contains "${cwd}"; adding it as a project.\n`);
    if (signal?.aborted) return first;
    const added = await addProject();
    if (signal?.aborted) return first;
    return added.exitCode === 0 ? (await runTurn(null)) ?? first : first;
  };

  const confirmStopped = async (attempt: Attempt): Promise<{ threadId: string | null; error: string | null }> => {
    if (attempt.earlyStop) return { threadId: attempt.threadId, error: await attempt.earlyStop };
    if (!pinned && failedBeforeLaunch(attempt.proc)) return { threadId: attempt.threadId, error: null };
    const daemonRunId = attempt.admittedRunId ?? (canicode && pinned ? null : attempt.result?.runId);
    if (pinned && (!(attempt.result?.threadId ?? attempt.threadId) || !daemonRunId)) {
      return { threadId: attempt.threadId, error: `Could not verify the ${canicode ? "Canicode" : "M3 Code"} stop: no exact launch thread and daemon run ID were returned.` };
    }
    const budgetSec = stopBudgetSec;
    const deadline = attempt.stopDeadline ?? Date.now() + budgetSec * 1000;
    const remainingSec = () => Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
    let threadId = attempt.result?.threadId ?? attempt.threadId;
    while (!threadId) {
      const listed = await runT3(["thread", "list", "--project", projectRef, "--json"], {
        helper: "thread-list",
        timeoutSec: remainingSec(),
      });
      const threads = parseT3ThreadList(listed.stdout);
      if (!threads) {
        const reason = firstNonEmptyLine(listed.stderr) || `t3 thread list exited with code ${listed.exitCode ?? -1}`;
        return { threadId: null, error: `Could not check whether T3 Code started a thread for this run: ${reason}` };
      }
      const matches = threads.filter((thread) => thread.title === title);
      if (matches.length > 1) {
        return { threadId: null, error: "T3 Code listed multiple threads for this run; refusing to guess which thread to stop." };
      }
      if (matches.length === 1) {
        threadId = matches[0]!.threadId;
        break;
      }
      if (Date.now() + STOP_POLL_MS >= deadline) {
        return { threadId: null, error: `T3 Code did not list a thread for this run within ${budgetSec}s; the interrupted start may still create one.` };
      }
      await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS));
    }
    const stopError = await stopNativeThread({
      ...nativeSession, threadId, daemonRunId, deadline, budgetSec, pinned,
    });
    return { threadId, error: stopError };
  };

  if (pinned) {
    if (signal?.aborted) return stoppedBeforeTurn();
    if (!await readNativeServerOrigin(nativeSession)) return configError(`Pinned ${pinnedProduct} requires a running local HTTP(S) daemon.`);
    if (signal?.aborted) return stoppedBeforeTurn();
    if (canonicalT3Workspace(cwd, allowedRoots) !== cwd) {
      return configError(`Pinned ${pinnedProduct} workspace changed before project registration`);
    }
    // In a linked worktree, Canicode's project CLI prefers .canicode-dev over CANICODE_HOME.
    const projectHome = canicode ? env.CANICODE_HOME?.trim() : undefined;
    if (canicode && !projectHome) {
      return configError("Pinned Canicode requires an explicit CANICODE_HOME for project registration.");
    }
    const registered = await addProject(projectHome);
    if (signal?.aborted) return stoppedBeforeTurn();
    // a330e6230a reports an exact active duplicate as a tagged error, exit 1.
    const duplicate = registered.exitCode === 1 && [registered.stderr, registered.stdout].some(output =>
      output.split("\n").some(line => line.trimEnd().endsWith(
        `ProjectAlreadyExistsError: An active project already exists for '${cwd}'.`,
      )),
    );
    if (!exitedCleanly(registered) || (registered.exitCode !== 0 && !duplicate)) {
      return configError(`Could not register the pinned ${pinnedProduct} workspace: ${firstNonEmptyLine(registered.stderr) || "project add failed"}`);
    }
    const snapshot = await resolvePinnedProject(nativeSession, allowedRoots);
    project = snapshot?.project ?? null;
    await snapshot?.revoke();
    if (!project) return configError(`Could not verify the registered ${pinnedProduct} project and its tracked folders inside the pinned checkout.`);
    projectRef = project.id;
  }

  // Only resume a session previously verified by a pinned launch, not one from
  // an unpinned adapter or a different checkout/project revision.
  const canResumePinned = project && storedThreadId && storedCwd === cwd && selectionMatches && optionsMatch
    && sessionParams.projectId === project.id && sessionParams.projectUpdatedAt === project.updatedAt;
  let staleThreadReplaced = false;
  let attempt: Attempt | null;
  if (canResumePinned) {
    const preflight = await runT3(["thread", "show", storedThreadId, "--messages", "0", "--json"], {
      helper: "thread-show",
      timeoutSec: HELPER_TIMEOUT_SEC,
      signal,
    });
    if (signal?.aborted) return stoppedBeforeTurn();
    if (pinnedThreadShowUnavailable(preflight, storedThreadId)) {
      await onLog(
        "stdout",
        `[paperclip] T3 Code thread "${storedThreadId}" is unavailable; starting a new thread.\n`,
      );
      staleThreadReplaced = true;
      attempt = await startThread();
    } else {
      attempt = await runTurn(storedThreadId);
    }
  } else {
    attempt = canResume ? await runTurn(storedThreadId) : await startThread();
  }
  if (
    attempt && canResume && !attempt.result && exitedCleanly(attempt.proc) && isT3ThreadNotFound(attempt.proc.stderr)
    && !signal?.aborted
  ) {
    await onLog(
      "stdout",
      `[paperclip] T3 Code thread "${storedThreadId}" is unavailable; starting a new thread.\n`,
    );
    staleThreadReplaced = true;
    attempt = (await startThread()) ?? attempt;
  }
  if (!attempt) {
    const result = bootstrapError ? configError(bootstrapError) : stoppedBeforeTurn();
    return staleThreadReplaced ? { ...result, clearSession: true } : result;
  }
  if (pinned && signal?.aborted && attempt.proc.stdinWriteAttempted === false && !attempt.result && !attempt.admittedRunId) {
    attempt.markStopped();
    await providerStop.collectBeforeRestore();
    return { ...stoppedBeforeTurn(), signal: attempt.proc.signal, ...(staleThreadReplaced ? { clearSession: true } : {}) };
  }
  if (pinned && !attempt.result && !attempt.admittedRunId) {
    const rejection = pinnedAdmissionRejection(attempt.proc, provider, model, projectRef, nativeSession, attempt.threadId);
    if (rejection) return {
      ...configError(rejection), exitCode: attempt.proc.exitCode, ...(staleThreadReplaced ? { clearSession: true } : {}),
    };
  }

  let threadId = attempt.result?.threadId ?? attempt.threadId;
  let stopError: string | null = null;
  const launch = project ? { project, roots: allowedRoots } : undefined;
  let launchUnverified = false;
  const exactRunId = attempt.admittedRunId ?? (canicode && pinned ? null : attempt.result?.runId ?? null);
  const pinnedName = canicode ? "Canicode" : "M3 Code";
  const terminalFrame = attempt.result?.status && T3_STOPPED_STATUSES.has(attempt.result.status);
  const proof = terminalFrame && pinned && threadId && exactRunId && !(canicode && signal?.aborted)
    ? await inspectPinnedThread(nativeSession, threadId, exactRunId, launch) : null;
  if (terminalFrame && (!pinned || !canicode || !signal?.aborted || proof?.stopped)) {
    launchUnverified = pinned && proof?.launchVerified !== true;
    if (!pinned || proof?.stopped) {
      attempt.markStopped();
    } else {
      stopError = exactRunId
        ? `${pinnedName} did not confirm that its run, thread and delegated work are idle.`
        : `${pinnedName} did not return an exact daemon run ID for stop verification.`;
    }
  } else {
    const confirmed = await confirmStopped(attempt);
    threadId = confirmed.threadId;
    stopError = confirmed.error;
    if (!stopError) attempt.markStopped();
    if (pinned && threadId) {
      launchUnverified = !exactRunId || (await inspectPinnedThread(nativeSession, threadId, exactRunId, launch))?.launchVerified !== true;
    }
  }
  await providerStop.collectBeforeRestore();

  const { proc, result } = attempt;
  const cancelled = signal?.aborted === true;
  if (!pinned && cancelled && failedBeforeLaunch(proc)) return stoppedBeforeTurn();
  const waiting = result?.status === "waiting";
  const failed = proc.timedOut || proc.exitCode !== 0 || result?.status !== "completed";
  const launchError = launchUnverified ? `${pinnedName} did not confirm the admitted project and root launch.` : null;
  const runError = cancelled ? "Stopped by the operator"
    : !failed ? null
    : proc.timedOut ? `Timed out after ${timeoutSec}s`
    : waiting ? `T3 Code thread ${result!.threadId} is waiting for an answer. Open it in T3 Code to respond.`
    : result?.error
      || firstNonEmptyLine(proc.stderr)
      || (result?.status ? `T3 Code run ended with status ${result.status}` : null)
      || (proc.signal ? `t3 was terminated by signal ${proc.signal}` : `t3 exited with code ${proc.exitCode ?? -1}`);
  const errorMessage = [runError, launchError, stopError].filter(Boolean).join(" ") || null;
  const reusableThreadId = taskSnapshot === undefined ? threadId : null;

  return {
    exitCode: proc.exitCode,
    signal: proc.signal,
    timedOut: proc.timedOut,
    errorMessage,
    errorCode: stopError
      ? "t3code_stop_unverified"
      : cancelled
        ? "cancelled"
        : launchUnverified
          ? "t3code_project_unverified"
          : waiting
            ? "t3code_needs_input"
            : failed && isT3ServerUnavailable(proc.stderr)
              ? "t3code_server_unavailable"
              : null,
    usageComplete: true,
    usageBasis: "per_run",
    costStatus: "unpriced",
    costUsd: null,
    billingType: "unknown",
    provider: provider || null,
    model: model || null,
    sessionId: reusableThreadId,
    sessionParams: reusableThreadId ? {
      threadId: reusableThreadId, cwd,
      ...(canicode && result?.runId ? { runId: result.runId } : {}),
      ...(attempt.admittedRunId ? { admittedRunId: attempt.admittedRunId } : {}),
      ...(provider ? { provider, model } : {}),
      ...(options ? { options } : {}),
      ...(project && !launchUnverified && !stopError ? { projectId: project.id, projectUpdatedAt: project.updatedAt } : {}),
    } : null,
    sessionDisplayId: reusableThreadId,
    clearSession: taskSnapshot !== undefined || (staleThreadReplaced && !threadId),
    summary: result?.reply ?? null,
    resultJson: {
      threadId,
      runId: result?.runId ?? null,
      ...(attempt.admittedRunId ? { admittedRunId: attempt.admittedRunId } : {}),
      status: result?.status ?? null,
      ...(failed ? { stderr: proc.stderr } : {}),
      ...(cancelled && !stopError ? cancellationAcknowledged() : {}),
    },
  };
}
