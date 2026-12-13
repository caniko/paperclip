import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { resolveCommandForLogs, runChildProcess } from "@paperclipai/adapter-utils/server-utils";
import { WebSocket } from "ws";
import { canonicalT3Workspace } from "./workspace.js";
import { canicodeChannelSuffix, nativeProduct } from "./admission.js";

const HELPER_TIMEOUT_SEC = 30;
const STOP_POLL_MS = 1000;
const RPC_OPEN_TIMEOUT_MS = 5000;
// orchestrationProtocol from packages/contracts/src/environment.ts in T3 Code.
const NATIVE_RPC_PROTOCOL_VERSION = "2";
// ServerWsRpcGroup tags from packages/contracts/src/orchestrationV2.ts
// (ORCHESTRATION_V2_WS_METHODS) in T3 Code.
const DISPATCH_COMMAND = "orchestration.dispatchCommand";
const GET_THREAD_PROJECTION = "orchestration.getThreadProjection";
const GET_ADMISSION_STATUS = "orchestration.getPaperclipAdmissionStatus";
const GET_ADMISSION_RECEIPT = "orchestration.getPaperclipAdmissionReceipt";
const GET_RUN_DRAIN_STATE = "orchestration.getPaperclipRunDrainState";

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
  executable?: string;
  product?: unknown;
}

function asRecord(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

export function pinnedNativeHomeEnv(command: string, baseDir: string, product?: unknown): Record<string, string> {
  const resolved = nativeProduct(command, {}, product);
  return resolved === "canicode"
    ? { CANICODE_HOME: baseDir, M3CODE_BASE_DIR: "", M3CODE_HOME: "", T3CODE_HOME: "" }
    : resolved === "m3" ? { CANICODE_HOME: "", M3CODE_BASE_DIR: baseDir, T3CODE_HOME: baseDir, M3CODE_HOME: path.join(baseDir, "m3") }
    : { CANICODE_HOME: "", M3CODE_BASE_DIR: "", M3CODE_HOME: "", T3CODE_HOME: baseDir };
}

function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

function expandHomePath(input: string, home: string): string {
  if (input === "~") return home;
  if (input.startsWith("~/") || input.startsWith("~\\")) return path.join(home, input.slice(2));
  return input;
}

const SEMVER_TOKEN =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

function parseSemverVersion(raw: string): string | null {
  const token = raw.trim().split(/\s+/).at(-1) ?? "";
  return SEMVER_TOKEN.test(token) ? token : null;
}

async function canicodeLauncherVersion(
  runId: string,
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const resolved = await resolveCommandForLogs(command, cwd, env);
  const launcher = await fs.realpath(path.resolve(cwd, resolved)).catch(() => null);
  if (launcher) {
    for (let dir = path.dirname(launcher); dir !== path.dirname(dir); dir = path.dirname(dir)) {
      const manifest = await fs.readFile(path.join(dir, "package.json"), "utf8")
        .then(text => asRecord(JSON.parse(text))).catch(() => null);
      const name = manifest?.name;
      if (name === "@canicode/cli" || typeof name === "string" && name.startsWith("@canicode/native-")) {
        return typeof manifest?.version === "string" && SEMVER_TOKEN.test(manifest.version)
          ? manifest.version
          : null;
      }
    }
  }
  const proc = await runChildProcess(`${runId}:native-version:${randomUUID()}`, command, ["--version"], {
    cwd,
    env: Object.fromEntries(
      Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    ),
    timeoutSec: 2,
    graceSec: 1,
    onLog: async () => {},
  }).catch(() => null);
  if (!proc || proc.exitCode !== 0 || proc.timedOut) return null;
  const firstLine = proc.stdout.split(/\r?\n/).find(line => line.trim().length > 0) ?? "";
  return parseSemverVersion(firstLine);
}

async function nativeBase({ runId, command, executable, env, cwd, product: explicit }: NativeSessionContext) {
  const envValue = (key: string) => env[key] ?? process.env[key] ?? "";
  const effectiveEnv = { ...process.env, ...env };
  const product = nativeProduct(command, effectiveEnv, explicit);
  if (product === "m3") {
    // bin/m3 strips empty and "." segments, but deliberately preserves "..".
    const absolute = (value: string) => value.startsWith("/")
      ? `/${value.split("/").filter(segment => segment && segment !== ".").join("/")}` : "";
    const m3Home = absolute(envValue("M3CODE_HOME"));
    const t3Home = absolute(envValue("T3CODE_HOME"));
    const xdg = absolute(envValue("XDG_DATA_HOME")) || `${env.HOME ?? os.homedir()}/.local/share`;
    return {
      baseDir: absolute(envValue("M3CODE_BASE_DIR")) || (m3Home.endsWith("/m3") ? m3Home.slice(0, -3) || "/" : m3Home) ||
        (path.basename(t3Home) === "m3code-native" ? t3Home : "") || `${xdg}/m3code-native`,
      stateFile: "userdata/server-runtime.json",
    };
  }
  const home = envValue("HOME").trim() || os.homedir();
  if (product === "canicode") {
    const configuredHome = envValue("CANICODE_HOME").trim();
    if (!configuredHome) {
      const version = await canicodeLauncherVersion(runId, executable ?? command, cwd, effectiveEnv);
      if (!version) return null;
      return {
        baseDir: path.join(home, ".canicode-v2" + canicodeChannelSuffix(version)),
        stateFile: envValue("VITE_DEV_SERVER_URL") ? "dev/server.json" : "userdata/server.json",
      };
    }
    return {
      baseDir: path.resolve(cwd, expandHomePath(configuredHome, home)),
      stateFile: "userdata/server.json",
    };
  }
  const configuredHome = envValue("T3CODE_HOME").trim();
  return {
    baseDir: configuredHome ? path.resolve(cwd, expandHomePath(configuredHome, home)) : path.join(home, ".t3"),
    stateFile: !configuredHome && envValue("VITE_DEV_SERVER_URL").trim()
      ? "dev/server-runtime.json" : "userdata/server-runtime.json",
  };
}

function validCanicodeRuntimeOptions(state: JsonRecord): boolean {
  for (const key of ["ownerId", "host", "edgeUrl", "wgInterface", "devUrl", "serverVersion"]) {
    if (Object.hasOwn(state, key) && typeof state[key] !== "string") return false;
  }
  for (const key of ["privateNetworkOnly", "tlsEnabled", "serviceManaged"]) {
    if (Object.hasOwn(state, key) && typeof state[key] !== "boolean") return false;
  }
  if (!Object.hasOwn(state, "managedPolicy") || state.managedPolicy === null) return true;
  const policy = asRecord(state.managedPolicy);
  return policy !== null && typeof policy.source === "string" &&
    typeof policy.organization === "string" && typeof policy.fingerprint === "string";
}

export async function readNativeServerOrigin(ctx: NativeSessionContext): Promise<string | null> {
  const base = await nativeBase(ctx);
  if (!base) return null;
  const { baseDir, stateFile } = base;
  const canicodeState = stateFile.endsWith("/server.json");
  try {
    const state = asRecord(JSON.parse(await fs.readFile(`${baseDir}/${stateFile}`, "utf8")));
    if (!state || typeof state.origin !== "string") return null;
    if (typeof state.pid === "number" ? !processIsAlive(state.pid) : canicodeState) return null;
    if (!/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/?(?![\s\S])/i.test(state.origin)) return null;
    const origin = new URL(state.origin);
    if (canicodeState) {
      // The current producer uses version 1 for the persisted record.
      if (!(state.version === 1 || typeof state.version === "string" && state.version.trim()) ||
          typeof state.startedAt !== "string" || !state.startedAt.trim() ||
          typeof state.port !== "number" || !Number.isInteger(state.port) || state.port < 1 || state.port > 65535 ||
          state.port !== Number(origin.port || (origin.protocol === "https:" ? 443 : 80)) ||
          !validCanicodeRuntimeOptions(state)) return null;
    }
    return origin.origin;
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
  const proc = await runChildProcess(`${ctx.runId}:native-auth-issue`, ctx.executable ?? ctx.command, [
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
  await runChildProcess(`${ctx.runId}:native-auth-revoke`, ctx.executable ?? ctx.command, [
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

async function beforeDeadline<T>(promise: Promise<T>, deadline: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout>;
  const expired = new Promise<null>(resolve => {
    timer = setTimeout(resolve, Math.max(0, deadline - Date.now()), null);
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer!);
  }
}

async function issueWithinDeadline(ctx: NativeSessionContext, deadline: number, operate: boolean) {
  if (Date.now() >= deadline) return null;
  const issuing = issueNativeSession(ctx, Math.min(HELPER_TIMEOUT_SEC, Math.ceil((deadline - Date.now()) / 1000)), operate);
  const session = await beforeDeadline(issuing, deadline);
  if (!session) void issuing.then(late => revokeNativeSession(ctx, late.sessionId), () => undefined);
  return session;
}

async function openNativeRead(ctx: NativeSessionContext, deadline?: number) {
  const origin = await (deadline === undefined ? readNativeServerOrigin(ctx)
    : beforeDeadline(readNativeServerOrigin(ctx), deadline));
  if (!origin) return null;
  const session = await (deadline === undefined
    ? issueNativeSession(ctx, undefined, false)
    : issueWithinDeadline(ctx, deadline, false)).catch(() => null);
  if (!session) return null;
  let revocation: Promise<void> | undefined;
  return {
    origin, token: session.token,
    revoke: () => revocation ??= revokeNativeSession(ctx, session.sessionId),
  };
}

async function withNativeRead<T>(
  ctx: NativeSessionContext,
  read: (rpc: NativeRpcConnection, origin: string, token: string) => Promise<T>,
  deadline?: number,
): Promise<T | null> {
  const reader = await openNativeRead(ctx, deadline);
  if (!reader) return null;
  let rpc: NativeRpcConnection | undefined;
  try {
    if (deadline !== undefined && Date.now() >= deadline) return null;
    rpc = await openNativeRpc(reader.origin, reader.token,
      deadline === undefined ? RPC_OPEN_TIMEOUT_MS : Math.min(RPC_OPEN_TIMEOUT_MS, remainingTimeoutMs(deadline)));
    return await read(rpc, reader.origin, reader.token);
  } catch {
    return null;
  } finally {
    rpc?.close();
    // A deadline-bound receipt read hands that same deadline to Stop.
    if (deadline === undefined) await reader.revoke();
    else void reader.revoke();
  }
}

export type AdmissionLookup = { action: "start"; requestId: string }
  | { action: "send"; requestId: string; threadId: string };

export function recoverPaperclipAdmission(ctx: NativeSessionContext, lookup: AdmissionLookup, deadline?: number) {
  return withNativeRead(ctx, async rpc => {
    while (deadline === undefined || Date.now() < deadline) {
      const receipt = asRecord(await rpc.request(GET_ADMISSION_RECEIPT, lookup,
        deadline === undefined ? RPC_OPEN_TIMEOUT_MS : remainingTimeoutMs(deadline)));
      if (receipt?.found === true && typeof receipt.threadId === "string" && receipt.threadId &&
          typeof receipt.admittedRunId === "string" && receipt.admittedRunId) {
        return lookup.action === "send" && receipt.threadId !== lookup.threadId
          ? null : { threadId: receipt.threadId, admittedRunId: receipt.admittedRunId };
      }
      if (deadline === undefined || (receipt?.found !== false && receipt?.found !== true)) return null;
      const remaining = deadline - Date.now();
      if (remaining > 0) await sleep(Math.min(STOP_POLL_MS, remaining));
    }
    return null;
  }, deadline);
}

/** An explicit negative receipt corroborates a pre-launch refusal. RPC failure,
 * an incomplete positive receipt and an unregistered checkout are not proof. */
export function confirmRefusedStart(ctx: NativeSessionContext, roots: readonly string[], diagnostic: string, deadline: number) {
  return withNativeRead(ctx, async (rpc, origin, token) => {
    const project = await readPinnedProject(ctx, roots, origin, token);
    if (!project || !/^Provider instance "[A-Za-z0-9._-]+" is disabled for project [A-Za-z0-9._-]+\.$/.test(diagnostic)
        || !diagnostic.endsWith(` is disabled for project ${project.id}.`)) return false;
    const receipt = asRecord(await rpc.request(GET_ADMISSION_RECEIPT,
      { action: "start", requestId: ctx.runId }, remainingTimeoutMs(deadline)));
    return receipt?.found === false && receipt.threadId === null && receipt.admittedRunId === null;
  }, deadline);
}

export function readPaperclipAdmissionStatus(ctx: NativeSessionContext) {
  return withNativeRead(ctx, async rpc => asRecord(await rpc.request(GET_ADMISSION_STATUS, {}, RPC_OPEN_TIMEOUT_MS)));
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
  const base = await nativeBase(ctx);
  if (!base) return null;
  const scratch = `${base.baseDir}/scratch`;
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

function pinnedProjectionState(projection: unknown, threadId: string, daemonRunId: string) {
  const record = asRecord(projection);
  const thread = asRecord(record?.thread);
  const runs = record?.runs;
  const run = Array.isArray(runs) ? runs.map(asRecord).find(run => run?.id === daemonRunId) : null;
  const present = thread?.id === threadId && Boolean(run);
  return {
    present, queued: present && run?.status === "queued", status: run?.status,
    drained: present && Array.isArray(record?.providerThreads) && Array.isArray(record?.turnItems) &&
      Array.isArray(runs) && !runs.some(item => asRecord(item)?.status === "queued") && isNativeThreadStopped(projection),
    projectId: thread?.projectId, worktreePath: thread?.worktreePath,
  };
}

async function readPinnedRunState(rpc: NativeRpcConnection, canicode: boolean, threadId: string, admittedRunId: string, timeout: number) {
  if (!canicode) {
    return pinnedProjectionState(await rpc.request(GET_THREAD_PROJECTION, { threadId }, timeout), threadId, admittedRunId);
  }
  const state = asRecord(await rpc.request(GET_RUN_DRAIN_STATE, { threadId, admittedRunId }, timeout));
  const present = state?.threadExists === true && state.admittedRunPresent === true;
  const queued = present && state.admittedRunStatus === "queued";
  return {
    present, queued, status: state?.admittedRunStatus,
    drained: present && !queued && state.drained === true,
    projectId: state?.projectId, worktreePath: state?.worktreePath,
  };
}

export async function inspectPinnedThread(
  ctx: NativeSessionContext, threadId: string, daemonRunId?: string | null,
  launch?: { project: PinnedProject; roots: readonly unknown[] },
) {
  if (!daemonRunId) return null;
  const canicode = nativeProduct(ctx.command, { ...process.env, ...ctx.env }, ctx.product) === "canicode";
  return withNativeRead(ctx, async (rpc, origin, token) => {
    const state = await readPinnedRunState(rpc, canicode, threadId, daemonRunId, RPC_OPEN_TIMEOUT_MS);
    const project = launch && await readPinnedProject(ctx, launch.roots, origin, token).catch(() => null);
    return {
      stopped: state.drained,
      stopFailureReason: !state.present ? "projection_mismatch" as const : !state.drained ? "active_work" as const : null,
      launchVerified: !launch || (state.present && state.projectId === launch.project.id && state.worktreePath === null
        && project?.id === launch.project.id && project.updatedAt === launch.project.updatedAt),
    };
  });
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
  const origin = await beforeDeadline(readNativeServerOrigin(input), input.deadline);
  if (!origin) {
    return "Could not find the running T3 Code server for this user; the run may still be active in T3 Code.";
  }

  let issued: IssuedSession | null = null;
  let rpc: NativeRpcConnection | null = null;
  try {
    // The helper's whole-second timeout and kill grace can outlast the deadline.
    issued = await issueWithinDeadline(input, input.deadline, true);
    if (!issued || Date.now() >= input.deadline) return notConfirmed();
    rpc = await openNativeRpc(origin, issued.token, Math.min(RPC_OPEN_TIMEOUT_MS, Math.max(1, input.deadline - Date.now())));
    const canicode = nativeProduct(input.command, { ...process.env, ...input.env }, input.product) === "canicode";
    const readState = input.pinned && input.daemonRunId
      ? () => readPinnedRunState(rpc!, canicode, input.threadId, input.daemonRunId!, remainingTimeoutMs(input.deadline))
      : null;
    const state = await readState?.();
    if (state && !state.present) return `Could not stop T3 Code thread ${input.threadId}: projection_mismatch`;
    if (state?.drained) return null;
    if (Date.now() >= input.deadline) return notConfirmed();
    const stopThread = () => rpc!.request(DISPATCH_COMMAND, {
      type: "thread.stop",
      commandId: randomUUID(),
      threadId: input.threadId,
      reason: "Paperclip stopped this run.",
      ...(canicode && readState ? { expectedRunId: input.daemonRunId } : {}),
    }, remainingTimeoutMs(input.deadline));
    try {
      if (state?.queued && readState) {
        try {
          await rpc.request(DISPATCH_COMMAND, {
            type: "queued-run.cancel",
            commandId: randomUUID(),
            threadId: input.threadId,
            runId: input.daemonRunId,
          }, remainingTimeoutMs(input.deadline));
        } catch (error) {
          if (Date.now() >= input.deadline) return notConfirmed();
          const current = await readState();
          if (!current.present) return `Could not stop T3 Code thread ${input.threadId}: projection_mismatch`;
          if (current.drained) return null;
          if (Date.now() >= input.deadline) return notConfirmed();
          if (!canicode && current.status !== "preparing" && current.status !== "starting" &&
              current.status !== "running" && current.status !== "waiting") throw error;
          await stopThread();
        }
      } else {
        await stopThread();
      }
    } catch (error) {
      const reason = redactToken(error instanceof Error ? error.message : String(error), issued.token);
      return `Could not stop T3 Code thread ${input.threadId}: ${reason}`;
    }
    for (;;) {
      if (Date.now() >= input.deadline) return notConfirmed();
      try {
        if (readState) {
          if ((await readState()).drained) return null;
        } else if (isNativeThreadStopped(await rpc.request(
          GET_THREAD_PROJECTION, { threadId: input.threadId }, remainingTimeoutMs(input.deadline),
        ))) return null;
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
      await beforeDeadline(revokeNativeSession(input, issued.sessionId), input.deadline);
    }
  }
}
