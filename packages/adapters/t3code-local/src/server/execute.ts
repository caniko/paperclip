import { createHash, createPrivateKey, randomUUID, sign, type KeyObject } from "node:crypto";
import { constants } from "node:fs";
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
  runningProcesses,
  signalRunningProcess,
  selectInitialCommunicationGuidance,
  selectPaperclipPromptSections,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE,
  type RunProcessResult,
} from "@paperclipai/adapter-utils/server-utils";
import { inspectPinnedThread, readNativeServerOrigin, resolvePinnedProject, stopNativeThread, type PinnedProject } from "./native-rpc.js";
import { readT3Options, T3_OPTIONS_INVALID, T3_OPTIONS_NEED_MODEL } from "./options.js";
import { canonicalT3Workspace } from "./workspace.js";
import {
  firstNonEmptyLine,
  isT3ProjectNotFound,
  isT3ServerUnavailable,
  isT3ThreadNotFound,
  parseT3RunResult,
  parseT3ThreadList,
  T3_STOPPED_STATUSES,
  type T3RunResult,
} from "./parse.js";

const HELPER_TIMEOUT_SEC = 30;
const STOP_POLL_MS = 1000;
const ADMISSION_DOMAIN = "m3-paperclip-launch-v1";
const ADMISSION_LIFETIME_SEC = 180;

async function readAdmissionKey(file: string): Promise<KeyObject> {
  const resolved = await fs.realpath(file);
  if (resolved === "/nix/store" || resolved.startsWith("/nix/store/")) throw new Error();
  const handle = await fs.open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 4096) throw new Error();
    const key = createPrivateKey(await handle.readFile());
    if (key.asymmetricKeyType !== "ed25519") throw new Error();
    return key;
  } finally {
    await handle.close();
  }
}

function admissionRequestId(runId: string): string {
  return /^[A-Za-z0-9_-]{1,128}$/.test(runId)
    ? runId
    : createHash("sha256").update(runId).digest("hex");
}

interface Attempt {
  proc: RunProcessResult;
  result: T3RunResult | null;
  threadId: string | null;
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
  proc: RunProcessResult, provider: string, model: string, { env, cwd }: { env: Record<string, string>; cwd: string },
): string | null {
  if (!exitedCleanly(proc) || proc.exitCode === 0) return null;
  const stdout = proc.stdout.trim();
  const diagnostic = proc.stderr.trim() || stdout;
  // Phase 1A emits these before the launch/send is accepted. Any other stdout
  // may include a launch identity, even if it is not a full --wait result.
  if (stdout && stdout !== diagnostic) return null;
  const baseDir = env.M3CODE_BASE_DIR || env.T3CODE_HOME;
  if (proc.stdout.length === 0 && baseDir && !/[\r\n]/.test(diagnostic) && (
    diagnostic === `No running M3 Code server uses ${baseDir}. Start M3 Code, then retry.` ||
    diagnostic === `No running M3 Code server uses ${path.resolve(cwd, baseDir.trim())}. Start M3 Code, then retry.`
  )) return diagnostic;
  switch (diagnostic) {
    case "Could not read the Paperclip admission file.":
    case "Paperclip admission must be used outside a provider's scoped MCP session.":
    case "Paperclip requires its admitted primary tuple and pinned project checkout.":
    case "The Paperclip project or checkout no longer matches the admission.":
    case "Sending to a Paperclip thread requires its signed continuation admission.":
    case "The M3 daemon rejected the Paperclip launch admission.":
    case "The running M3 daemon does not enforce Paperclip launch admission.":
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

  const name = `paperclip-t3-auth-${randomUUID()}`;
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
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
      ? await createAuthDir(runtimeDir).catch(() => createAuthDir(os.tmpdir()))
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
    return await executeTurn(ctx, [
      "# Paperclip run context",
      `PAPERCLIP_API_URL=${apiUrl}`,
      `PAPERCLIP_COMPANY_ID=${ctx.agent.companyId}`,
      `PAPERCLIP_AGENT_ID=${ctx.agent.id}`,
      `PAPERCLIP_RUN_ID=${ctx.runId}`,
      `PAPERCLIP_API_KEY_FILE=${tokenPath}`,
      "For stock scripts (such as paperclip-issue-update.sh) and direct HTTP requests, run:",
      `export PAPERCLIP_API_URL=${shellWord(apiUrl)} PAPERCLIP_RUN_ID=${shellWord(ctx.runId)} PAPERCLIP_API_KEY_FILE=${shellWord(tokenPath)}`,
      'Read the current key from "$PAPERCLIP_API_KEY_FILE" for each request; for scripts that require the key in the environment, prefix the command with PAPERCLIP_API_KEY="$(cat "$PAPERCLIP_API_KEY_FILE")".',
      'For write requests, include -H "X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID".',
      "Do not use the bare paperclip CLI wrapper's default authentication: it pins the operator key. Do not print or persist the run key.",
    ].join("\n"));
  } finally {
    active = false;
    clearTimeout(refreshTimer);
    await replacingToken?.catch(() => undefined);
    if (authDir) await fs.rm(authDir, { recursive: true, force: true });
  }
}

async function executeTurn(ctx: AdapterExecutionContext, runContext: string): Promise<AdapterExecutionResult> {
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
  const provider = asString(config.provider, "").trim();
  const model = asString(config.model, "").trim();
  if (Boolean(provider) !== Boolean(model)) {
    return configError("T3 Code needs provider and model together. Set both, or neither to use the project's default model.");
  }
  const options = readT3Options(config.options);
  if (options === null) return configError(T3_OPTIONS_INVALID);
  const pinned = config.enforcePinnedSession === true;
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
    return configError("Pinned M3 workspace must be an existing canonical directory inside an allowed workspace root.");
  }
  await ensureAbsoluteDirectory(cwd, {
    createIfMissing: !pinned && executionTarget?.workspaceRealization?.mode !== "in_place",
  });

  let admissionKey: KeyObject | undefined;
  if (pinned) {
    const keyFile = asString(config.admissionPrivateKeyFile, "");
    if (!path.isAbsolute(keyFile)) {
      return configError("Pinned M3 requires a configured admission private key file.");
    }
    try {
      admissionKey = await readAdmissionKey(keyFile);
    } catch {
      return configError("Pinned M3 could not read a protected Ed25519 admission private key file.");
    }
    if (signal?.aborted) return stoppedBeforeTurn();
  }

  const env = Object.fromEntries(
    Object.entries(parseObject(config.env)).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && !isForbiddenConfigEnvKey(entry[0]),
    ),
  );
  const runtimeEnv = ensurePathInEnv({ ...process.env, ...env });
  try {
    await ensureCommandResolvable(command, cwd, runtimeEnv);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return configError(`${reason}. Install the T3 Code CLI (t3) or set command to its path.`);
  }
  const resolvedCommand = await resolveCommandForLogs(command, cwd, runtimeEnv);

  const sessionParams = parseObject(runtime.sessionParams);
  const storedThreadId = asString(sessionParams.threadId, runtime.sessionId ?? "").trim();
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
    const sections = selectPaperclipPromptSections(context, {
      resumedSession: resumed,
      includeCommunicationGuidance: false,
    });
    const bootstrapPrompt = !resumed && bootstrapPromptTemplate.trim().length > 0
      ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
      : "";
    const renderedPrompt = (resumed && sections.wakePrompt.length > 0)
      || isPaperclipRecoveryWakePayload(context.paperclipWake)
      ? ""
      : renderTemplate(promptTemplate, templateData);
    return joinPromptSections([
      runContext,
      selectInitialCommunicationGuidance(context, { resumedSession: resumed }),
      instructionsPrefix,
      bootstrapPrompt,
      sections.wakePrompt,
      sections.taskContextNote,
      sessionHandoffNote,
      renderedPrompt,
    ]);
  };

  const runT3 = (args: string[], options: { helper?: string; stdin?: string; timeoutSec?: number; onSpawn?: typeof onSpawn } = {}) =>
    runChildProcess(options.helper ? `${runId}:${options.helper}` : runId, command, args, {
      cwd,
      env,
      stdin: options.stdin,
      timeoutSec: options.timeoutSec ?? (options.helper ? HELPER_TIMEOUT_SEC : timeoutSec),
      graceSec: options.helper ? 1 : graceSec,
      onLog,
      onSpawn: options.helper ? undefined : options.onSpawn ?? onSpawn,
    });

  const title = `Paperclip: ${agent.name} (${runId})`;
  const providerStop = createProviderStoppedBoundary(ctx.onProviderStopped);
  const nativeSession = { runId, command, cwd, env };
  let projectRef = cwd;
  let project: PinnedProject | null = null;
  let bootstrapError: string | null = null;

  const runTurn = async (threadId: string | null): Promise<Attempt | null> => {
    if (signal?.aborted) return null;
    const prompt = await buildPrompt(Boolean(threadId));
    if (signal?.aborted) return null;
    const args = threadId
      ? ["thread", "send", threadId, "-", "--wait", "--json"]
      : [
        "thread", "start", projectRef, "-",
        ...(provider ? ["--provider", provider, "--model", model] : []),
        ...optionIds.flatMap((id) => ["--option", `${id}=${options![id]}`]),
        "--title", title, "--wait", "--json",
      ];
    let revoke: (() => Promise<void>) | undefined;
    let admissionDir: string | undefined;
    try {
      let launchArgs = args;
      if (project && admissionKey) {
        const claim = {
          ...(threadId ? { action: "send", threadId } : { action: "start" }),
          projectId: project.id,
          projectUpdatedAt: project.updatedAt,
          workspaceRoot: cwd,
          primary: {
            providerInstanceId: provider,
            model,
            options: optionIds.map((id) => ({ id, value: options![id] })),
          },
          requestId: admissionRequestId(runId),
          expiresAt: Math.floor(Date.now() / 1000) + ADMISSION_LIFETIME_SEC,
        };
        const payload = Buffer.from(JSON.stringify(claim)).toString("base64url");
        const signature = sign(null, Buffer.from(`${ADMISSION_DOMAIN}.${payload}`), admissionKey).toString("base64url");
        try {
          admissionDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-m3-admission-"));
          const admissionFile = path.join(admissionDir, "launch");
          await fs.writeFile(admissionFile, `${payload}.${signature}`, { mode: 0o600, flag: "wx" });
          launchArgs = [...args, "--admission", admissionFile];
        } catch {
          bootstrapError = "Pinned M3 could not stage the signed admission file.";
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
            : pinned ? "Started a new M3 Code thread in the verified project." : "Started a new T3 Code thread in the project containing the cwd.",
          "The message is passed on stdin.",
        ],
        env: buildInvocationEnvForLogs(env, { resolvedCommand }),
        prompt,
        promptMetrics: { promptChars: prompt.length, instructionsChars: instructionsPrefix.length },
        context,
      });
      if (signal?.aborted) return null;
      if (project) {
        if (canonicalT3Workspace(cwd, allowedRoots) !== cwd) {
          bootstrapError = "Pinned M3 workspace changed before thread start";
          return null;
        }
        // Recheck the checkout after arming the stop hold. M3 also verifies the signed revision at launch.
        const snapshot = await resolvePinnedProject(nativeSession, allowedRoots);
        revoke = snapshot?.revoke;
        if (signal?.aborted) return null;
        if (canonicalT3Workspace(cwd, allowedRoots) !== cwd) {
          bootstrapError = "Pinned M3 workspace changed before thread start";
          return null;
        }
        const current = snapshot?.project;
        if (current?.id !== project.id || current.updatedAt !== project.updatedAt) {
          bootstrapError = "Pinned M3 project changed before thread start";
          return null;
        }
      }
      const markStopped = providerStop.beginInvocation();
      const proc = await runT3(launchArgs, { stdin: prompt, onSpawn: revoke ? async (meta) => {
        void revoke?.();
        await onSpawn?.(meta);
      } : undefined });
      const result = parseT3RunResult(proc.stdout);
      return { proc, result: pinned && threadId && result?.threadId !== threadId ? null : result, threadId, markStopped };
    } finally {
      try {
        await revoke?.();
      } finally {
        if (admissionDir) await fs.rm(admissionDir, { recursive: true, force: true });
      }
    }
  };

  const addProject = async () => {
    const helperKey = `${runId}:project-add`;
    const stopSetup = () => {
      const running = runningProcesses.get(helperKey);
      if (running) signalRunningProcess(running, "SIGTERM");
    };
    signal?.addEventListener("abort", stopSetup, { once: true });
    return runT3(["project", "add", cwd], { helper: "project-add" })
      .finally(() => signal?.removeEventListener("abort", stopSetup));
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
    if (!pinned && failedBeforeLaunch(attempt.proc)) return { threadId: attempt.threadId, error: null };
    if (pinned && (!attempt.result?.threadId || !attempt.result.runId)) {
      return { threadId: null, error: "Could not verify the M3 Code stop: no exact launch thread and daemon run ID were returned." };
    }
    const budgetSec = Math.max(graceSec, 5);
    const deadline = Date.now() + budgetSec * 1000;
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
      ...nativeSession, threadId, daemonRunId: attempt.result?.runId, deadline, budgetSec, pinned,
    });
    return { threadId, error: stopError };
  };

  if (pinned) {
    if (signal?.aborted) return stoppedBeforeTurn();
    if (!await readNativeServerOrigin(nativeSession)) return configError("Pinned M3 requires a running local HTTP(S) daemon.");
    if (signal?.aborted) return stoppedBeforeTurn();
    if (canonicalT3Workspace(cwd, allowedRoots) !== cwd) {
      return configError("Pinned M3 workspace changed before project registration");
    }
    const registered = await addProject();
    if (signal?.aborted) return stoppedBeforeTurn();
    // a330e6230a reports an exact active duplicate as a tagged error, exit 1.
    const duplicate = registered.exitCode === 1 && [registered.stderr, registered.stdout].some(output =>
      output.split("\n").some(line => line.trimEnd().endsWith(
        `ProjectAlreadyExistsError: An active project already exists for '${cwd}'.`,
      )),
    );
    if (!exitedCleanly(registered) || (registered.exitCode !== 0 && !duplicate)) {
      return configError(`Could not register the pinned M3 workspace: ${firstNonEmptyLine(registered.stderr) || "project add failed"}`);
    }
    const snapshot = await resolvePinnedProject(nativeSession, allowedRoots);
    project = snapshot?.project ?? null;
    await snapshot?.revoke();
    if (!project) return configError("Could not verify the registered M3 project and its tracked folders inside the pinned checkout.");
    projectRef = project.id;
  }

  // Only resume a session previously verified by a pinned launch, not one from
  // an unpinned adapter or a different checkout/project revision.
  const canResumePinned = project && storedThreadId && storedCwd === cwd && selectionMatches && optionsMatch
    && sessionParams.projectId === project.id && sessionParams.projectUpdatedAt === project.updatedAt;
  let staleThreadReplaced = false;
  let attempt: Attempt | null;
  if (canResumePinned) {
    const preflightKey = `${runId}:thread-show`;
    const stopPreflight = () => {
      const running = runningProcesses.get(preflightKey);
      if (running) signalRunningProcess(running, "SIGTERM");
    };
    signal?.addEventListener("abort", stopPreflight, { once: true });
    const preflight = await runT3(["thread", "show", storedThreadId, "--messages", "0", "--json"], {
      helper: "thread-show",
      timeoutSec: HELPER_TIMEOUT_SEC,
    }).finally(() => signal?.removeEventListener("abort", stopPreflight));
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
  if (pinned && !attempt.result) {
    const rejection = pinnedAdmissionRejection(attempt.proc, provider, model, nativeSession);
    if (rejection) return {
      ...configError(rejection), exitCode: attempt.proc.exitCode, ...(staleThreadReplaced ? { clearSession: true } : {}),
    };
  }

  let threadId = attempt.result?.threadId ?? attempt.threadId;
  let stopError: string | null = null;
  const launch = project ? { project, roots: allowedRoots } : undefined;
  let launchUnverified = false;
  if (attempt.result && T3_STOPPED_STATUSES.has(attempt.result.status)) {
    const proof = pinned && threadId ? await inspectPinnedThread(nativeSession, threadId, attempt.result.runId, launch) : null;
    launchUnverified = pinned && proof?.launchVerified !== true;
    if (!pinned || proof?.stopped) {
      attempt.markStopped();
    } else {
      stopError = attempt.result.runId
        ? "M3 Code did not confirm that its run, thread and delegated work are idle."
        : "M3 Code did not return an exact daemon run ID for stop verification.";
    }
  } else {
    const confirmed = await confirmStopped(attempt);
    threadId = confirmed.threadId;
    stopError = confirmed.error;
    if (!stopError) attempt.markStopped();
    if (pinned && threadId) {
      launchUnverified = (await inspectPinnedThread(nativeSession, threadId, attempt.result?.runId, launch))?.launchVerified !== true;
    }
  }
  await providerStop.collectBeforeRestore();

  const { proc, result } = attempt;
  const cancelled = signal?.aborted === true && result?.status !== "completed";
  if (!pinned && cancelled && failedBeforeLaunch(proc)) return stoppedBeforeTurn();
  const waiting = result?.status === "waiting";
  const failed = proc.timedOut || proc.exitCode !== 0 || result?.status !== "completed";
  const launchError = launchUnverified ? "M3 Code did not confirm the admitted project and root launch." : null;
  const runError = !failed
    ? null
    : cancelled
      ? "Stopped by the operator"
      : proc.timedOut
        ? `Timed out after ${timeoutSec}s`
        : waiting
          ? `T3 Code thread ${result!.threadId} is waiting for an answer. Open it in T3 Code to respond.`
          : result?.error
            || firstNonEmptyLine(proc.stderr)
            || (result ? `T3 Code run ended with status ${result.status}` : null)
            || (proc.signal ? `t3 was terminated by signal ${proc.signal}` : `t3 exited with code ${proc.exitCode ?? -1}`);
  const errorMessage = [runError, launchError, stopError].filter(Boolean).join(" ") || null;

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
    sessionId: threadId,
    sessionParams: threadId ? {
      threadId, cwd,
      ...(provider ? { provider, model } : {}),
      ...(options ? { options } : {}),
      ...(project && !launchUnverified && !stopError ? { projectId: project.id, projectUpdatedAt: project.updatedAt } : {}),
    } : null,
    sessionDisplayId: threadId,
    clearSession: staleThreadReplaced && !threadId,
    summary: result?.reply ?? null,
    resultJson: {
      threadId,
      runId: result?.runId ?? null,
      status: result?.status ?? null,
      ...(failed ? { stderr: proc.stderr } : {}),
      ...(cancelled && !stopError ? cancellationAcknowledged() : {}),
    },
  };
}
