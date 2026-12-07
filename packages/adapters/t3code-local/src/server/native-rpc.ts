import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { runChildProcess } from "@paperclipai/adapter-utils/server-utils";
import { WebSocket } from "ws";
import { canonicalT3Workspace } from "./workspace.js";

const HELPER_TIMEOUT_SEC = 30;
const STOP_POLL_MS = 1000;
const RPC_OPEN_TIMEOUT_MS = 5000;
// orchestrationProtocol from packages/contracts/src/environment.ts in T3 Code.
const NATIVE_RPC_PROTOCOL_VERSION = "2";
// ServerWsRpcGroup tags from packages/contracts/src/orchestrationV2.ts
// (ORCHESTRATION_V2_WS_METHODS) in T3 Code.
const DISPATCH_COMMAND = "orchestration.dispatchCommand";
const GET_THREAD_PROJECTION = "orchestration.getThreadProjection";

// Inactive statuses from OrchestrationV2RunStatus, OrchestrationV2ProviderTurn,
// and OrchestrationV2Subagent in packages/contracts/src/orchestrationV2.ts.
// Anything outside these sets is unconfirmed, including future status strings.
const INACTIVE_RUN_STATUSES = new Set([
  "queued",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);
const INACTIVE_PROVIDER_TURN_STATUSES = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
]);
const INACTIVE_SUBAGENT_STATUSES = new Set([
  "idle",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
// Inactive states from OrchestrationV2ProviderThread.status and
// OrchestrationV2TurnItemStatus in packages/contracts/src/orchestrationV2.ts. A terminal
// run or turn can still own background work, because thread.stop queues the interruption
// instead of completing it inline. A missing or unknown status stays unconfirmed.
const INACTIVE_PROVIDER_THREAD_STATUSES = new Set([
  "not_loaded",
  "idle",
  "archived",
  "closed",
  "error",
]);
const INACTIVE_COMMAND_STATUSES = new Set([
  "idle",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

type JsonRecord = Record<string, unknown>;

interface IssuedSession {
  token: string;
  sessionId: string;
}

interface NativeRpcConnection {
  request(tag: string, payload: unknown, timeoutMs: number): Promise<unknown>;
  close(): void;
}

export interface NativeSessionContext {
  runId: string;
  command: string;
  cwd: string;
  env: Record<string, string>;
}

function asRecord(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function expandHomePath(input: string, home: string): string {
  if (input === "~") return home;
  if (input.startsWith("~/") || input.startsWith("~\\")) return path.join(home, input.slice(2));
  return input;
}

function nativeBase(command: string, env: Record<string, string>, cwd: string) {
  const envValue = (key: string) => env[key] ?? process.env[key] ?? "";
  if (path.basename(command) === "m3") {
    // bin/m3 strips empty and "." segments, but deliberately preserves "..".
    const absolute = (value: string) => value.startsWith("/")
      ? `/${value.split("/").filter(segment => segment && segment !== ".").join("/")}` : "";
    const m3Home = absolute(envValue("M3CODE_HOME"));
    const t3Home = absolute(envValue("T3CODE_HOME"));
    const xdg = absolute(envValue("XDG_DATA_HOME")) || `${env.HOME ?? os.homedir()}/.local/share`;
    return {
      baseDir: absolute(envValue("M3CODE_BASE_DIR")) || (m3Home.endsWith("/m3") ? m3Home.slice(0, -3) || "/" : m3Home) ||
        (path.basename(t3Home) === "m3code-native" ? t3Home : "") || `${xdg}/m3code-native`,
      profile: "userdata",
    };
  }
  const home = envValue("HOME").trim() || os.homedir();
  const configuredHome = envValue("T3CODE_HOME").trim();
  return {
    baseDir: configuredHome ? path.resolve(cwd, expandHomePath(configuredHome, home)) : path.join(home, ".t3"),
    profile: !configuredHome && envValue("VITE_DEV_SERVER_URL").trim() ? "dev" : "userdata",
  };
}

export async function readNativeServerOrigin(ctx: NativeSessionContext): Promise<string | null> {
  const { baseDir, profile } = nativeBase(ctx.command, ctx.env, ctx.cwd);
  try {
    const state = asRecord(JSON.parse(await fs.readFile(`${baseDir}/${profile}/server-runtime.json`, "utf8")));
    if (!state || typeof state.origin !== "string") return null;
    if (typeof state.pid === "number" && !processIsAlive(state.pid)) return null;
    if (!/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/?(?![\s\S])/i.test(state.origin)) return null;
    return new URL(state.origin).origin;
  } catch {
    return null;
  }
}

function parseIssuedSession(stdout: string): IssuedSession | null {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed = asRecord(JSON.parse(stdout.slice(start, end + 1)));
    return parsed && typeof parsed.token === "string" && typeof parsed.sessionId === "string"
      ? { token: parsed.token, sessionId: parsed.sessionId }
      : null;
  } catch {
    return null;
  }
}

async function issueNativeSession(
  ctx: NativeSessionContext,
  timeoutSec = HELPER_TIMEOUT_SEC,
  operate = true,
): Promise<IssuedSession> {
  const proc = await runChildProcess(`${ctx.runId}:native-auth-issue`, ctx.command, [
    "auth", "session", "issue",
    // RPC_REQUIRED_SCOPES in apps/server/src/auth/RpcAuthorization.ts: dispatchCommand
    // needs orchestration:operate and getThreadProjection needs orchestration:read.
    "--scope", "orchestration:read",
    ...(operate ? ["--scope", "orchestration:operate"] : []),
    "--ttl", "5m",
    "--label", "paperclip t3 adapter",
    "--json",
  ], {
    cwd: ctx.cwd,
    env: ctx.env,
    timeoutSec,
    graceSec: 1,
    onLog: async () => {},
  });
  const issued = proc.exitCode === 0 && !proc.timedOut ? parseIssuedSession(proc.stdout) : null;
  if (!issued) {
    throw new Error(operate ? "Could not issue a T3 Code auth session for the native stop." : "Could not issue a T3 Code read session.");
  }
  return issued;
}

async function revokeNativeSession(ctx: NativeSessionContext, sessionId: string): Promise<void> {
  await runChildProcess(`${ctx.runId}:native-auth-revoke`, ctx.command, [
    "auth", "session", "revoke", sessionId,
  ], {
    cwd: ctx.cwd,
    env: ctx.env,
    timeoutSec: 5,
    graceSec: 1,
    onLog: async () => {},
  }).catch(() => undefined);
}

function nativeSocketUrl(origin: string): string {
  const url = new URL("/ws", origin);
  url.searchParams.set("orchestrationProtocol", NATIVE_RPC_PROTOCOL_VERSION);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

async function openNativeRpc(
  origin: string,
  token: string,
  timeoutMs: number,
): Promise<NativeRpcConnection> {
  const ws = new WebSocket(nativeSocketUrl(origin), {
    headers: { authorization: `Bearer ${token}` },
    handshakeTimeout: timeoutMs,
    maxPayload: 25 * 1024 * 1024,
  });
  const pending = new Map<string, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }>();

  const failPending = (error: Error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  const settle = (frame: JsonRecord) => {
    if (frame._tag === "ClientProtocolError" || frame._tag === "Defect") {
      failPending(new Error("The T3 Code server rejected the native RPC request."));
      return;
    }
    if (frame._tag !== "Exit" || (typeof frame.requestId !== "string" && typeof frame.requestId !== "number")) {
      return;
    }
    const entry = pending.get(String(frame.requestId));
    if (!entry) return;
    pending.delete(String(frame.requestId));
    clearTimeout(entry.timer);
    const exit = asRecord(frame.exit);
    if (exit?._tag === "Success") {
      entry.resolve(exit.value);
      return;
    }
    const causes = Array.isArray(exit?.cause) ? exit.cause : [];
    const failure = causes.map(asRecord).find((cause) => cause?._tag === "Fail");
    const detail = failure?.error === undefined ? null : JSON.stringify(failure.error);
    entry.reject(new Error(detail && detail !== "{}" ? detail : "The T3 Code server failed the native RPC request."));
  };

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      ws.off("open", onOpen);
      ws.off("error", onError);
      ws.off("close", onClose);
      ws.off("unexpected-response", onUnexpected);
      if (error) {
        ws.once("error", () => {});
        ws.terminate();
        reject(error);
      } else {
        resolve();
      }
    };
    const onOpen = () => finish();
    const onError = () => finish(new Error("Could not open an authenticated T3 Code RPC connection."));
    const onClose = () => finish(new Error("The T3 Code RPC connection closed before it opened."));
    const onUnexpected = (_request: unknown, response: { statusCode?: number; resume(): void }) => {
      response.resume();
      finish(new Error(`The T3 Code server rejected the RPC upgrade${response.statusCode === undefined ? "" : ` (${response.statusCode})`}.`));
    };
    ws.once("open", onOpen);
    ws.once("error", onError);
    ws.once("close", onClose);
    ws.once("unexpected-response", onUnexpected);
  });

  ws.on("message", (data) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString());
    } catch {
      return;
    }
    for (const frame of Array.isArray(parsed) ? parsed : [parsed]) {
      const record = asRecord(frame);
      if (record) settle(record);
    }
  });
  ws.on("close", () => failPending(new Error("The T3 Code RPC connection closed.")));
  ws.on("error", () => failPending(new Error("The T3 Code RPC connection failed.")));

  return {
    request(tag, payload, timeoutMs) {
      if (ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error("The T3 Code RPC connection is not open."));
      }
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`The T3 Code server did not answer ${tag} in time.`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
      });
    },
    close() {
      failPending(new Error("The T3 Code RPC connection closed."));
      ws.close(1000, "paperclip-complete");
    },
  };
}

async function openNativeRead(ctx: NativeSessionContext) {
  const origin = await readNativeServerOrigin(ctx);
  if (!origin) return null;
  const session = await issueNativeSession(ctx, undefined, false).catch(() => null);
  if (!session) return null;
  let revocation: Promise<void> | undefined;
  return {
    origin, token: session.token,
    revoke: () => revocation ??= revokeNativeSession(ctx, session.sessionId),
  };
}

export interface PinnedProject {
  id: string;
  updatedAt: string;
}

async function readPinnedProject(ctx: NativeSessionContext, roots: readonly unknown[], origin: string, token: string): Promise<PinnedProject | null> {
  const response = await fetch(new URL("/api/projects", origin), {
    headers: { authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(RPC_OPEN_TIMEOUT_MS),
  });
  if (!response.ok) return null;
  const projects = asRecord(await response.json())?.projects;
  if (!Array.isArray(projects)) return null;
  // a330e6230a recognizes Scratch by workspaceRoot, including the registered
  // realpath of a symlinked <baseDir>/scratch, not by title or a special ID.
  const scratch = `${nativeBase(ctx.command, ctx.env, ctx.cwd).baseDir}/scratch`;
  if (path.resolve(scratch) === ctx.cwd || await fs.realpath(scratch).catch(() => null) === ctx.cwd) return null;
  const matches = projects.map(asRecord).filter(project =>
    typeof project?.workspaceRoot === "string" && project.archivedAt == null && project.deletedAt == null
    && canonicalT3Workspace(project.workspaceRoot, roots) === ctx.cwd);
  if (matches.length !== 1) return null;
  const project = matches[0]!;
  if (typeof project.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(project.id)
    || typeof project.updatedAt !== "string") return null;
  const folders = project.trackedFolders;
  if (folders !== undefined && (!Array.isArray(folders) || folders.length > 0)) return null;
  return { id: project.id, updatedAt: project.updatedAt };
}

/** ProjectSnapshot from GET /api/projects (environmentHttp.ts at a330e6230a). */
export async function resolvePinnedProject(ctx: NativeSessionContext, roots: readonly unknown[]) {
  const reader = await openNativeRead(ctx);
  if (!reader) return null;
  const project = await readPinnedProject(ctx, roots, reader.origin, reader.token).catch(() => null);
  return { project, revoke: reader.revoke };
}

function itemsAreIdle(projection: JsonRecord, key: string, inactiveStatuses: Set<string>): boolean {
  const items = projection[key];
  if (!Array.isArray(items)) return false;
  return items.every((item) => {
    const record = asRecord(item);
    return typeof record?.status === "string" && inactiveStatuses.has(record.status);
  });
}

function hasPendingBackgroundTasks(record: JsonRecord): boolean {
  return Array.isArray(record.pendingBackgroundTasks) && record.pendingBackgroundTasks.length > 0;
}

function backgroundWorkIsDrained(projection: JsonRecord): boolean {
  const thread = asRecord(projection.thread);
  if (thread && hasPendingBackgroundTasks(thread)) return false;
  const providerThreads = projection.providerThreads;
  if (Array.isArray(providerThreads)) {
    for (const entry of providerThreads) {
      const providerThread = asRecord(entry);
      if (!providerThread) return false;
      if (hasPendingBackgroundTasks(providerThread)) return false;
      if (typeof providerThread.status !== "string"
        || !INACTIVE_PROVIDER_THREAD_STATUSES.has(providerThread.status)) {
        return false;
      }
    }
  }
  const items = projection.turnItems;
  if (!Array.isArray(items)) return true;
  return items.every((item) => {
    const record = asRecord(item);
    if (!record || record.type !== "command_execution") return true;
    return typeof record.status === "string" && INACTIVE_COMMAND_STATUSES.has(record.status);
  });
}

export function isNativeThreadStopped(projection: unknown): boolean {
  const record = asRecord(projection);
  if (!record) return false;
  return itemsAreIdle(record, "runs", INACTIVE_RUN_STATUSES)
    && itemsAreIdle(record, "providerTurns", INACTIVE_PROVIDER_TURN_STATUSES)
    && itemsAreIdle(record, "subagents", INACTIVE_SUBAGENT_STATUSES)
    && backgroundWorkIsDrained(record);
}

function pinnedStopFailure(
  projection: unknown, threadId: string, daemonRunId?: string | null,
): "projection_mismatch" | "active_work" | null {
  const record = asRecord(projection);
  const thread = asRecord(record?.thread);
  if (thread?.id !== threadId ||
      !Array.isArray(record?.providerThreads) || !Array.isArray(record?.turnItems) || !Array.isArray(record.runs) ||
      !Array.isArray(record.providerTurns) || !Array.isArray(record.subagents) ||
      !daemonRunId || !record.runs.some(run => asRecord(run)?.id === daemonRunId)) return "projection_mismatch";
  if (record.runs.some(run => asRecord(run)?.status === "queued") || !isNativeThreadStopped(projection)) return "active_work";
  return null;
}

export async function inspectPinnedThread(
  ctx: NativeSessionContext, threadId: string, daemonRunId?: string | null,
  launch?: { project: PinnedProject; roots: readonly unknown[] },
) {
  const reader = await openNativeRead(ctx);
  if (!reader) return null;
  const { origin, token } = reader;
  let rpc: NativeRpcConnection | undefined;
  try {
    rpc = await openNativeRpc(origin, token, RPC_OPEN_TIMEOUT_MS);
    const projection = await rpc.request(GET_THREAD_PROJECTION, { threadId }, RPC_OPEN_TIMEOUT_MS);
    const thread = asRecord(asRecord(projection)?.thread);
    const project = launch && await readPinnedProject(ctx, launch.roots, origin, token).catch(() => null);
    const stopFailureReason = pinnedStopFailure(projection, threadId, daemonRunId);
    return {
      stopped: stopFailureReason === null,
      stopFailureReason,
      launchVerified: !launch || (thread?.id === threadId && thread.projectId === launch.project.id && thread.worktreePath === null
        && project?.id === launch.project.id && project.updatedAt === launch.project.updatedAt),
    };
  } catch {
    return null;
  } finally {
    rpc?.close();
    await reader.revoke();
  }
}

function remainingTimeoutMs(deadline: number): number {
  return Math.max(1, Math.min(10_000, deadline - Date.now()));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function redactToken(text: string, token: string | null): string {
  return token ? text.split(token).join("[redacted]") : text;
}

export interface NativeStopInput extends NativeSessionContext {
  threadId: string;
  daemonRunId?: string | null;
  deadline: number;
  budgetSec?: number;
  pollMs?: number;
  pinned?: boolean;
}

/**
 * Stops a thread through the server's own RPC command and waits until its
 * projection shows no active run, provider turn, subagent, or background work
 * (pending background tasks and active command items). Returns an error string
 * instead of claiming a stop the server did not confirm.
 */
export async function stopNativeThread(input: NativeStopInput): Promise<string | null> {
  const pollMs = input.pollMs ?? STOP_POLL_MS;
  const budgetSec = input.budgetSec ?? Math.max(1, Math.ceil((input.deadline - Date.now()) / 1000));
  const notConfirmed = () =>
    `T3 Code did not confirm within ${budgetSec}s that thread ${input.threadId} stopped.`;
  if (input.pinned && !input.daemonRunId) {
    return `Could not verify the stop of T3 Code thread ${input.threadId}: no exact daemon run ID was returned.`;
  }
  if (Date.now() >= input.deadline) return notConfirmed();
  const origin = await readNativeServerOrigin(input);
  if (!origin) {
    return "Could not find the running T3 Code server for this user; the run may still be active in T3 Code.";
  }

  let issued: IssuedSession | null = null;
  let rpc: NativeRpcConnection | null = null;
  try {
    // The helper's whole-second timeout and kill grace can outlast the deadline.
    // Stop waiting at the deadline and revoke a session that is issued later.
    const issuing = issueNativeSession(
      input,
      Math.min(HELPER_TIMEOUT_SEC, Math.max(1, Math.ceil((input.deadline - Date.now()) / 1000))),
    );
    const onTime = await Promise.race([issuing, sleep(Math.max(0, input.deadline - Date.now())).then(() => null)]);
    if (!onTime) {
      issuing.then((late) => revokeNativeSession(input, late.sessionId), () => undefined);
      return notConfirmed();
    }
    issued = onTime;
    rpc = await openNativeRpc(origin, issued.token, Math.min(RPC_OPEN_TIMEOUT_MS, Math.max(1, input.deadline - Date.now())));
    try {
      await rpc.request(DISPATCH_COMMAND, {
        type: "thread.stop",
        commandId: randomUUID(),
        threadId: input.threadId,
        reason: "Paperclip stopped this run.",
      }, remainingTimeoutMs(input.deadline));
    } catch (err) {
      const reason = redactToken(err instanceof Error ? err.message : String(err), issued.token);
      return `Could not stop T3 Code thread ${input.threadId}: ${reason}`;
    }
    for (;;) {
      if (Date.now() >= input.deadline) return notConfirmed();
      try {
        const projection = await rpc.request(
          GET_THREAD_PROJECTION,
          { threadId: input.threadId },
          remainingTimeoutMs(input.deadline),
        );
        if (input.pinned ? pinnedStopFailure(projection, input.threadId, input.daemonRunId) === null : isNativeThreadStopped(projection)) return null;
      } catch (err) {
        const reason = redactToken(err instanceof Error ? err.message : String(err), issued?.token ?? null);
        if (Date.now() >= input.deadline) {
          return `${notConfirmed()} ${reason}`.trim();
        }
      }
      if (Date.now() + pollMs >= input.deadline) {
        await sleep(Math.max(0, input.deadline - Date.now()));
      } else {
        await sleep(pollMs);
      }
    }
  } catch (err) {
    const reason = redactToken(err instanceof Error ? err.message : String(err), issued?.token ?? null);
    return `Could not confirm that T3 Code thread ${input.threadId} stopped: ${reason}`;
  } finally {
    rpc?.close();
    // Revocation must not stretch the stop window. It keeps running after the
    // deadline, and the session's 5-minute TTL bounds a revocation that fails.
    if (issued) {
      await Promise.race([
        revokeNativeSession(input, issued.sessionId),
        sleep(Math.max(0, input.deadline - Date.now())),
      ]);
    }
  }
}
