import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { WebSocketServer } from "ws";
import { execute } from "./execute.js";
import { runningProcesses } from "@paperclipai/adapter-utils/server-utils";
import { nativeProduct } from "./admission.js";
import { confirmRefusedStart, sessionCodec } from "./index.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const FAKE_T3 = `#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const dir = process.env.T3_FAKE_DIR;
const args = process.argv.slice(2);
const stdin = args.includes("-") ? fs.readFileSync(0, "utf8") : null;
if (path.basename(process.argv[1]) === "canicode" && process.env.CANICODE_HOME !== path.join(dir, "..", "home")) process.exit(83);
fs.appendFileSync(path.join(dir, "calls.jsonl"), JSON.stringify({ args, stdin }) + "\\n");
const admissionIndex = args.indexOf("--admission");
if (admissionIndex !== -1) {
  const file = args[admissionIndex + 1];
  fs.appendFileSync(path.join(dir, "admissions.jsonl"), JSON.stringify({
    file, token: fs.readFileSync(file, "utf8"), mode: fs.statSync(file).mode & 0o777,
  }) + "\\n");
}
if (process.env.T3_FAKE_CHECK_AUTH && stdin) {
  const tokenPath = stdin.match(/^PAPERCLIP_API_KEY_FILE=(.+)$/m)?.[1];
  if (!tokenPath) process.exit(71);
  fs.writeFileSync(path.join(dir, "auth-check.json"), JSON.stringify({
    tokenMatches: fs.readFileSync(tokenPath, "utf8") === "fixture-per-run-token",
    tokenMode: fs.statSync(tokenPath).mode & 0o777,
    dirMode: fs.statSync(path.dirname(tokenPath)).mode & 0o777,
  }));
}
const planPath = path.join(dir, args[2] === "revoke" ? "revoke-plan.json" : "plan.json");
const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
const key = args[0] === "auth" ? args.slice(0, 3).join(" ") : args.slice(0, 2).join(" ");
const step = (plan[key] || []).shift() || {};
fs.writeFileSync(planPath, JSON.stringify(plan));
if (step.ignoreTerm) process.on("SIGTERM", () => {});
if (step.stdoutAfterLog) {
  const splitAt = Math.floor(step.stdout.length / 2);
  process.stdout.write(step.stdout.slice(0, splitAt));
  const ready = path.join(dir, "write-admission");
  const publish = () => {
    if (!fs.existsSync(ready)) return;
    logGate.close();
    process.stdout.write(step.stdout.slice(splitAt));
  };
  const logGate = fs.watch(dir, publish);
  publish();
} else {
  if (step.stdout) process.stdout.write(step.stdout);
  if (step.stderr) process.stderr.write(step.stderr);
}
if (step.waitForSpawn || step.waitForStop) {
  const gate = path.join(dir, step.waitForStop ? "guarded-stop" : "thread-spawned");
  const finish = () => {
    if (!fs.existsSync(gate)) return;
    watcher.close();
    fs.writeFileSync(path.join(dir, "prelaunch-revoked"), "");
  };
  const watcher = fs.watch(dir, finish);
  if (step.waitForStop) fs.writeFileSync(path.join(dir, "revoke-pid"), String(process.pid));
  finish();
} else {
  setTimeout(() => process.exit(step.exit || 0), (step.sleep || 0) * 1000);
}
`;

type Step = { stdout?: string; stdoutAfterLog?: boolean; stderr?: string; exit?: number; sleep?: number; waitForSpawn?: boolean; waitForStop?: boolean; ignoreTerm?: boolean };
const readSession = { stdout: `${JSON.stringify({ sessionId: "sess-1", token: "tok-secret" })}\n` };
const admissionKeys = generateKeyPairSync("ed25519", {
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const openKey = fs.open;

const tempRoots: string[] = [];
const servers: Array<{ ws: WebSocketServer; http: ReturnType<typeof createServer> }> = [];

async function setup(plan: Record<string, Step[]> | ((home: string) => Record<string, Step[]>), commandName = "t3") {
  const canicode = nativeProduct(commandName) === "canicode";
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-t3code-local-"));
  tempRoots.push(root);
  const fakeDir = path.join(root, "fake");
  const workspace = path.join(root, "workspace");
  const home = path.join(root, "home");
  await fs.mkdir(fakeDir);
  await fs.mkdir(workspace);
  await fs.mkdir(home, { recursive: true });
  const admissionPrivateKeyFile = path.join(home, "admission.pem");
  await fs.writeFile(admissionPrivateKeyFile, admissionKeys.privateKey, { mode: 0o600 });
  const command = path.join(fakeDir, commandName);
  await fs.writeFile(command, FAKE_T3, { mode: 0o755 });
  const { "auth session revoke": revokes = [{}], ...steps } = typeof plan === "function" ? plan(home) : plan;
  await fs.writeFile(path.join(fakeDir, "plan.json"), JSON.stringify({
    "auth session issue": Array(8).fill(readSession),
    ...steps,
  }));
  await fs.writeFile(path.join(fakeDir, "revoke-plan.json"), JSON.stringify({ "auth session revoke": revokes }));

  const project = { id: "verified-project", workspaceRoot: await fs.realpath(workspace), updatedAt: "2026-12-01T00:00:00Z",
    trackedFolders: [] as Array<{ path: string; name: string }> };
  const lookup = { status: 200, projects: [project] };
  const lookupAuth: Array<string | undefined> = [];
  const http = createServer((req, res) => {
    if (req.url !== "/api/projects") return res.writeHead(404).end();
    lookupAuth.push(req.headers.authorization);
    res.writeHead(lookup.status).end(JSON.stringify({ projects: lookup.projects }));
  });
  const server = new WebSocketServer({ server: http });
  servers.push({ ws: server, http });
  const listening = once(http, "listening");
  http.listen(0, "127.0.0.1");
  await listening;
  const port = (http.address() as AddressInfo).port;
  const stateDir = path.join(home, "userdata");
  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(
    path.join(stateDir, canicode ? "server.json" : "server-runtime.json"),
    JSON.stringify({ version: 1, startedAt: "2026-12-01T00:00:00Z", pid: process.pid, port, origin: `http://127.0.0.1:${port}` }),
  );

  const projections: unknown[] = [{
    thread: { id: "thr-1", projectId: project.id, worktreePath: null },
    runs: [{ id: "r-1", status: "completed" }], providerTurns: [], subagents: [], providerThreads: [], turnItems: [],
  }];
  const drainState = { threadExists: true, projectId: project.id, worktreePath: null, admittedRunPresent: true,
    admittedRunStatus: "completed", admittedRunQueueHeld: false, drained: true, pendingBackgroundTaskCount: 0, liveFamilyThreadCount: 0 };
  const stopDrainStates: Array<Partial<typeof drainState>> = [{ drained: true, pendingBackgroundTaskCount: 0 }];
  let stopAccepted = false;
  const guardedStop = deferred();
  const admissionReceipt = { found: false, threadId: null as string | null, admittedRunId: null as string | null };
  const pendingReceipts: Array<typeof admissionReceipt> = [];
  const frames: Array<{ tag: string; payload: Record<string, unknown> }> = [];
  const authorizations: Array<string | undefined> = [];
  server.on("connection", (socket, request) => {
    authorizations.push(request.headers.authorization);
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as { _tag: string; id: string; tag: string; payload: Record<string, unknown> };
      frames.push({ tag: frame.tag, payload: frame.payload });
      if (canicode && frame.tag === "orchestration.dispatchCommand" &&
          frame.payload.type === "thread.stop" && frame.payload.expectedRunId === "r-1") {
        stopAccepted = true;
        guardedStop.resolve();
        drainState.admittedRunStatus = "interrupted";
      }
      if (stopAccepted && frame.tag === "orchestration.getPaperclipRunDrainState") {
        Object.assign(drainState, stopDrainStates.length > 1 ? stopDrainStates.shift() : stopDrainStates[0]);
      }
      const value = frame.tag === "orchestration.dispatchCommand" ? { sequence: 1 }
        : frame.tag === "orchestration.getPaperclipRunDrainState" ? {
          ...drainState, admittedRunPresent: frame.payload.threadId === "thr-1" && frame.payload.admittedRunId === "r-1",
        } : frame.tag === "orchestration.getPaperclipAdmissionReceipt" ? pendingReceipts.shift() ?? admissionReceipt
        : (projections.length > 1 ? projections.shift() : projections[0]) ?? { runs: [], providerTurns: [], subagents: [] };
      socket.send(JSON.stringify({
        _tag: "Exit",
        requestId: frame.id,
        exit: { _tag: "Success", value },
      }));
    });
  });

  const calls = async () =>
    (await fs.readFile(path.join(fakeDir, "calls.jsonl"), "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { args: string[]; stdin: string | null });
  return { command, fakeDir, workspace, home, calls, projections, drainState, stopDrainStates, admissionReceipt, pendingReceipts, frames, authorizations, lookup, lookupAuth, project, admissionPrivateKeyFile, guardedStop: guardedStop.promise };
}

function makeContext(
  env: Awaited<ReturnType<typeof setup>>,
  overrides: Partial<AdapterExecutionContext> & { config?: Record<string, unknown> } = {},
): AdapterExecutionContext {
  const { config, ...rest } = overrides;
  return {
    runId: "run-1",
    agent: { id: "agent-1", companyId: "company-1", name: "T3 Agent", adapterType: "t3code_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: {
      command: env.command, cwd: env.workspace, admissionPrivateKeyFile: env.admissionPrivateKeyFile,
      env: { T3_FAKE_DIR: env.fakeDir, T3CODE_HOME: env.home, M3CODE_BASE_DIR: "", M3CODE_HOME: "",
        ...(nativeProduct(env.command) === "canicode" ? { CANICODE_HOME: env.home, T3CODE_HOME: "" } : {}) },
      ...config,
    },
    context: {},
    onLog: async () => {},
    ...rest,
  };
}

const result = (fields: Record<string, unknown>) =>
  `T3 log line\n${JSON.stringify({ threadId: "thr-1", runId: "r-1", reply: null, error: null, ...fields })}\n`;

const admittedSelection = { provider: "omp", model: "openai-codex/gpt-6.2-sol", options: { thinking: "medium" } };
const tupleRejection = "Paperclip requires its admitted primary tuple and pinned project checkout.";
const daemonRejection = "The M3 daemon rejected the Paperclip launch admission.";
const missingAdmissionSupport = "The running M3 daemon does not enforce Paperclip launch admission.";
const missingThread = { exit: 1, stderr: "Thread thr-1 was not found." };
const unavailableThread = { exit: 1, stderr: "Thread thr-1 is no longer available. Thread ids belong to one environment: for a thread on a linked one, find it with `t3_environment_links` and pass its `environmentId` to a tool that takes one.\n" };
const httpFailure = { exit: 1, stderr: "M3 Code MCP endpoint responded with HTTP 500." };

// Test-local regression oracle for envelope bytes and pinned tuples, not a Canicode integration test.
function readFixtureAdmission(token: string, now: number, resolvedDriver: string) {
  const match = /^([\w-]{1,4096})\.([\w-]{86})$/.exec(token);
  const key = createPublicKey(admissionKeys.publicKey);
  if (!match || key.type !== "public" || key.asymmetricKeyType !== "ed25519") return null;
  const [, payload, signature] = match;
  if (!verify(null, Buffer.from(`canicode-paperclip-launch-v1.${payload}`), key, Buffer.from(signature, "base64url"))) return null;
  const record = (value: unknown): Record<string, unknown> | null =>
    value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const id = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : null;
  let claim;
  try {
    claim = record(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
  } catch {
    return null;
  }
  if (!claim) return null;
  const { action, environmentId, projectId, projectUpdatedAt, workspaceRoot, primary, requestId, expiresAt } = claim;
  const threadId = id(claim.threadId);
  if ((action !== "start" && (action !== "send" || !threadId || /[\uD800-\uDFFF]/u.test(threadId))) ||
      (environmentId !== undefined && !id(environmentId)) || !id(projectId) ||
      typeof projectUpdatedAt !== "string" || typeof workspaceRoot !== "string" ||
      typeof requestId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(requestId) ||
      typeof expiresAt !== "number" || !Number.isInteger(expiresAt) || expiresAt <= now || expiresAt > now + 300) return null;
  const selection = record(primary);
  const provider = id(selection?.providerInstanceId);
  if (!selection || !provider || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(provider) ||
      typeof selection.model !== "string") return null;
  const rawOptions = selection.options;
  const legacy = record(rawOptions);
  const options = [];
  if (Array.isArray(rawOptions)) {
    for (const raw of rawOptions) {
      const option = record(raw);
      const key = id(option?.id);
      const value = typeof option?.value === "boolean" ? option.value : id(option?.value);
      if (!key || value === null) return null;
      options.push({ id: key, value });
    }
  } else if (legacy) {
    for (const [rawKey, rawValue] of Object.entries(legacy)) {
      const key = id(rawKey);
      const value = typeof rawValue === "boolean" ? rawValue : id(rawValue);
      if (key && value !== null) options.push({ id: key, value });
    }
  } else {
    return null;
  }
  if (options.length !== 1) return null;
  const [option] = options;
  const model = selection.model;
  if (claim.taskSnapshot !== undefined) {
    if (action !== "start" || claim.canDelegate === true || typeof claim.taskSnapshot !== "string" ||
        claim.taskSnapshot.length !== 64 || /[^0-9a-f]/.test(claim.taskSnapshot) ||
        provider !== "ohmypi" || resolvedDriver !== provider || model !== "openai-codex/gpt-6.3-astra" ||
        option.id !== "thinking" || option.value !== "high") return null;
    return claim;
  }
  if (!(provider === "ohmypi" && resolvedDriver === "ohmypi" && option.id === "thinking" &&
      ((model === "openai-codex/gpt-6.2-sol" && ["low", "medium", "high"].some(effort => effort === option.value)) ||
        (model === "openai-codex/gpt-6.2-astra" && option.value === "xhigh"))) &&
      !(provider === "antigravity" && resolvedDriver === "antigravity" && model === "gemini-4-neon" &&
        option.id === "thought_level" && option.value === "high")) return null;
  return { action, ...(action === "send" ? { threadId } : {}), ...(environmentId === undefined ? {} : { environmentId: id(environmentId) }),
    projectId: id(projectId), projectUpdatedAt, workspaceRoot, primary: { providerInstanceId: provider, model, options }, requestId, expiresAt };
}

async function assertAdmission(
  env: Awaited<ReturnType<typeof setup>>,
  { action, requestId, startedAt, options = [{ id: "thinking", value: "medium" }], launchCount = 1,
    selection = admittedSelection, environmentId, taskSnapshot }: {
    action: "start" | "send";
    requestId?: string;
    startedAt: number;
    options?: Array<{ id: string; value: string | boolean }>;
    launchCount?: number;
    selection?: { provider: string; model: string };
    environmentId?: string;
    taskSnapshot?: string;
  },
) {
  const launches = (await env.calls()).filter(({ args }) => args.includes("--admission"));
  expect(launches).toHaveLength(launchCount);
  const launch = launches.find(({ args }) => args[1] === action)!;
  expect(launch.args.slice(0, 3)).toEqual(["thread", action, action === "send" ? "thr-1" : env.project.id]);
  expect(launch.args).not.toContain("--tag");
  const { file, token, mode } = (await fs.readFile(path.join(env.fakeDir, "admissions.jsonl"), "utf8"))
    .trimEnd().split("\n").map(line => JSON.parse(line))
    .find(entry => entry.file === launch.args[launch.args.indexOf("--admission") + 1]);
  expect(launch.args[launch.args.indexOf("--admission") + 1]).toBe(file);
  expect(mode).toBe(0o600);
  await expect(fs.stat(path.dirname(file))).rejects.toMatchObject({ code: "ENOENT" });
  expect(token).toMatch(/^[A-Za-z0-9_-]{1,4096}\.[A-Za-z0-9_-]{86}$/);
  const [payload, signature] = token.split(".");
  const domain = nativeProduct(env.command) === "canicode" ? "canicode-paperclip-launch-v1" : "m3-paperclip-launch-v1";
  expect(verify(null, Buffer.from(`${domain}.${payload}`), admissionKeys.publicKey,
    Buffer.from(signature, "base64url"))).toBe(true);
  const claim = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  expect(claim).toEqual({
    action,
    ...(action === "send" ? { threadId: "thr-1" } : {}),
    ...(environmentId ? { environmentId } : {}),
    ...(taskSnapshot !== undefined ? { taskSnapshot } : {}),
    projectId: env.project.id,
    projectUpdatedAt: env.project.updatedAt,
    workspaceRoot: env.project.workspaceRoot,
    primary: { providerInstanceId: selection.provider, model: selection.model, options },
    requestId: requestId ?? expect.stringMatching(/^[A-Za-z0-9_-]{1,128}$/),
    expiresAt: expect.any(Number),
  });
  const now = Math.floor(Date.now() / 1000);
  if (domain === "canicode-paperclip-launch-v1") expect(readFixtureAdmission(token, now, selection.provider)).toEqual(claim);
  expect(claim.expiresAt).toBeGreaterThan(now);
  expect(Number.isInteger(claim.expiresAt)).toBe(true);
  expect(claim.expiresAt).toBeGreaterThanOrEqual(startedAt + 180);
  expect(claim.expiresAt).toBeLessThanOrEqual(now + 180);
}

beforeEach(() => {
  // The host running Vitest may itself be a different native product.
  for (const key of ["CANICODE_HOME", "T3CODE_HOME", "M3CODE_HOME", "M3CODE_BASE_DIR"]) {
    vi.stubEnv(key, undefined);
  }
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map(async ({ ws, http }) => {
    for (const client of ws.clients) client.terminate();
    await Promise.all([
      new Promise<void>((resolve) => ws.close(() => resolve())),
      new Promise<void>((resolve) => http.close(() => resolve())),
    ]);
  }));
  await Promise.all(tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe("t3code_local execute", () => {
  it("starts a thread with the message on stdin and stores the thread", async () => {
    const env = await setup({ "thread start": [{ stdout: result({ status: "completed", reply: "All done" }) }] });
    const onProviderStopped = vi.fn(async () => {});
    const res = await execute(makeContext(env, {
      config: { provider: "codex", model: "gpt-5.5", promptTemplate: "Work on {{agent.name}}" },
      onProviderStopped,
    }));
    expect(res.errorMessage).toBeNull();

    const [call] = await env.calls();
    expect(call.args).toEqual([
      "thread", "start", env.workspace, "-",
      "--provider", "codex", "--model", "gpt-5.5",
      "--title", "Paperclip: T3 Agent (run-1)", "--wait", "--json",
    ]);
    expect(call.stdin).toContain("Work on T3 Agent");
    expect(res).toMatchObject({
      exitCode: 0,
      errorMessage: null,
      summary: "All done",
      sessionParams: { threadId: "thr-1", cwd: env.workspace, provider: "codex", model: "gpt-5.5" },
      sessionDisplayId: "thr-1",
      costStatus: "unpriced",
    });
    expect(onProviderStopped).toHaveBeenCalledOnce();
  });

  it.each([100, 125_000])("preserves the task and recovery decision with %i characters of evidence", async (length) => {
    const env = await setup({ "thread start": [{ stdout: result({ status: "completed" }) }] });
    const decision = { actionOutcome: "mixed", outcomeEvidence: "proof:" + "x".repeat(length), workspaceRepairEvidence: "repair record" };
    const context = {
      paperclipTaskMarkdown: "Keep both review gates.",
      paperclipWake: {
        reason: "issue_disposition_repair",
        executionContinuation: {
          version: 1, issueId: "issue-1", messages: [{ id: "comment-1", body: "Preserve my edits." }],
          recoveryOutcomes: [{ recoveryActionId: "action-1", decision }],
        },
      },
    };
    const res = await execute(makeContext(env, { context }));
    expect(res.exitCode).toBe(0);
    const [call] = await env.calls();
    expect(call.stdin!.length).toBeLessThanOrEqual(120_000);
    for (const text of ["Keep both review gates.", "Preserve my edits.", "action-1", "mixed"]) {
      expect(call.stdin).toContain(text);
    }
    expect(call.stdin!.includes("proof:")).toBe(length === 100);
    expect(call.stdin!.includes("repair record")).toBe(length === 100);
    expect(call.stdin!.includes('"contentOmitted":true')).toBe(length > 120_000);
    expect(decision.outcomeEvidence.length).toBe(length + 6);
  });

  it("rejects an oversized brief before dispatch instead of truncating user input", async () => {
    const env = await setup({});
    const res = await execute(makeContext(env, { context: { paperclipTaskMarkdown: "a".repeat(120_001) } }));
    expect(res).toMatchObject({
      errorCode: "t3code_config_invalid",
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    });
    expect(await env.calls()).toEqual([]);
  });

  it("queues the message on the stored thread when the cwd matches", async () => {
    const env = await setup({ "thread send": [{ stdout: result({ threadId: "thr-old", status: "completed", reply: "ok" }) }] });
    const res = await execute(makeContext(env, {
      runtime: { sessionId: null, sessionParams: { threadId: "thr-old", cwd: env.workspace }, sessionDisplayId: null, taskKey: null },
    }));

    expect((await env.calls()).map((call) => call.args)).toEqual([["thread", "send", "thr-old", "-", "--wait", "--json"]]);
    expect(res).toMatchObject({ exitCode: 0, summary: "ok", sessionDisplayId: "thr-old" });
  });

  it.each([false, true])("registers the pinned cwd before starting a fresh thread (already registered: %s)", async (registered) => {
    const env = await setup({ "thread start": [{ stdout: result({ status: "completed" }) }] });
    const cwd = await fs.realpath(env.workspace);
    if (registered) {
      await fs.writeFile(path.join(env.fakeDir, "plan.json"), JSON.stringify({
        "project add": [{ exit: 1, stderr: `[00:00:00] ERROR (#1): ProjectAlreadyExistsError: An active project already exists for '${cwd}'.\n` }],
        "auth session issue": [readSession, readSession, readSession],
        "thread start": [{ stdout: result({ status: "completed" }) }],
      }));
    }
    const selection = admittedSelection;
    const startedAt = Math.floor(Date.now() / 1000);
    const res = await execute(makeContext(env, {
      config: { ...selection, cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
      runtime: { sessionId: "old", sessionParams: { threadId: "old", cwd, ...selection }, sessionDisplayId: null, taskKey: null },
    }));
    const calls = await env.calls();
    expect(calls.filter(({ args }) => args[0] !== "auth").map(({ args }) => args)).toEqual([
      ["project", "add", cwd],
      ["thread", "start", env.project.id, "-", "--provider", "omp", "--model", "openai-codex/gpt-6.2-sol",
        "--option", "thinking=medium", "--title", "Paperclip: T3 Agent (run-1)", "--wait", "--json", "--admission", expect.any(String)],
    ]);
    expect(env.lookupAuth).toEqual(Array(3).fill("Bearer tok-secret"));
    expect(calls.find(({ args }) => args[2] === "issue")?.args).not.toContain("orchestration:operate");
    expect(res.errorMessage).toBeNull();
    expect(res.sessionId).toBe("thr-1");
    expect(sessionCodec.deserialize(sessionCodec.serialize(res.sessionParams ?? null))).toMatchObject({
      threadId: "thr-1", projectId: env.project.id, projectUpdatedAt: env.project.updatedAt,
    });
    await assertAdmission(env, { action: "start", requestId: "run-1", startedAt });
  });

  it.each([
    ["canicode", undefined, "ohmypi", "openai-codex/gpt-6.2-sol", "thinking", "medium"],
    ["canicode", undefined, "ohmypi", "openai-codex/gpt-6.2-sol", "thinking", "low"],
    ["canicode", undefined, "ohmypi", "openai-codex/gpt-6.2-sol", "thinking", "high"],
    ["C2.cmd", "canicode-env", "ohmypi", "openai-codex/gpt-6.2-astra", "thinking", "xhigh"],
    ["canicode", "canicode-env", "antigravity", "gemini-4-neon", "thought_level", "high"],
  ] as const)("signs the expected %s envelope for %s / %s / %s", async (command, environmentId, provider, model, option, value) => {
    const env = await setup({ "thread start": [{ stdout: result({ status: "completed", runId: "later-run", admittedRunId: "r-1" }) }] }, command);
    const cwd = env.project.workspaceRoot;
    const selection = { provider, model, options: { [option]: value } };
    const startedAt = Math.floor(Date.now() / 1000);
    const onProviderStopped = vi.fn(async () => {});
    const res = await execute(makeContext(env, {
      executionTarget: { kind: "local", environmentId: "435d41de-9358-4485-ade0-dde77f32d640" },
      config: { ...selection, cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd], canicodeEnvironmentId: environmentId,
        ...(command === "C2.cmd" ? { command, env: { T3_FAKE_DIR: env.fakeDir, CANICODE_HOME: env.home,
          PATH: `${env.fakeDir}${path.delimiter}${process.env.PATH ?? ""}` } } : {}) },
      onProviderStopped,
    }));
    expect(res).toMatchObject({ errorCode: null,
      sessionParams: { runId: "later-run", admittedRunId: "r-1" },
      resultJson: { threadId: "thr-1", runId: "later-run", admittedRunId: "r-1" } });
    expect(env.frames).toEqual([{ tag: "orchestration.getPaperclipRunDrainState", payload: { threadId: "thr-1", admittedRunId: "r-1" } }]);
    expect(onProviderStopped).toHaveBeenCalledOnce();
    await assertAdmission(env, { action: "start", requestId: "run-1", startedAt, selection, environmentId, options: [{ id: option, value }] });
  });

  it.each([["read_only", "xhigh"], ["scoped_edit", "high"]])("signs a one-run %s sandbox at %s without exposing the host token path", async (permissions, effort) => {
    const env = await setup({
      "thread start": [{ stdout: result({ status: "completed", admittedRunId: "r-1" }) }],
    }, "canicode");
    vi.stubEnv("XDG_RUNTIME_DIR", env.home);
    const config = { provider: "ohmypi", model: "openai-codex/gpt-6.3-astra", effort,
      enforcePinnedSession: true, allowedWorkspaceRoots: [env.workspace], taskSnapshot: "ab".repeat(32),
      sandboxPermissions: permissions };
    expect(await execute(makeContext(env, { config }))).toMatchObject({ errorCode: "t3code_config_invalid" });
    const res = await execute(makeContext(env, { config, authToken: "fixture-per-run-token" }));
    expect(res).toMatchObject({ errorCode: null, clearSession: true, sessionId: null });
    const { token } = JSON.parse(await fs.readFile(path.join(env.fakeDir, "admissions.jsonl"), "utf8"));
    const [payload, signature] = token.split(".");
    expect(verify(null, Buffer.from(`canicode-paperclip-sandbox-v1.${payload}`), admissionKeys.publicKey,
      Buffer.from(signature, "base64url"))).toBe(true);
    const claim = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    expect(claim).toMatchObject({ action: "start", sandbox: { permissions, authId: expect.stringMatching(/^[0-9a-f-]{36}$/) } });
    const turn = (await env.calls()).find(({ args }) => args[0] === "thread")!;
    expect(claim.primary.options).toEqual([{ id: "thinking", value: effort }]);
    expect(turn.args[turn.args.indexOf("--option") + 1]).toBe(`thinking=${effort}`);
    expect(turn.stdin).toContain("PAPERCLIP_API_KEY_FILE=/run/paperclip/token");
    expect(turn.stdin).not.toContain(claim.sandbox.authId);
    expect(turn.stdin).not.toContain("fixture-per-run-token");
    await expect(fs.stat(path.join(env.home, `paperclip-t3-auth-${claim.sandbox.authId}`))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("signs a task snapshot only on a fresh Canicode start and does not publish a reusable session", async () => {
    const env = await setup({
      "thread start": [{ stdout: result({ status: "completed", admittedRunId: "r-1" }) }],
    }, "canicode");
    const cwd = env.project.workspaceRoot;
    const taskSnapshot = "0123456789abcdef".repeat(4);
    const selection = { provider: "ohmypi", model: "openai-codex/gpt-6.3-astra", effort: "high" };
    const startedAt = Math.floor(Date.now() / 1000);
    const onMeta = vi.fn(async () => {});
    const res = await execute(makeContext(env, {
      config: { ...selection, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd], taskSnapshot, canDelegate: false },
      runtime: { sessionId: "thr-old", sessionParams: {
        ...selection, threadId: "thr-old", cwd, projectId: env.project.id, projectUpdatedAt: env.project.updatedAt,
      }, sessionDisplayId: "thr-old", taskKey: null },
      onMeta,
    }));

    const threadCalls = (await env.calls()).filter(({ args }) => args[0] === "thread");
    expect(threadCalls.map(({ args }) => args[1])).toEqual(["start"]);
    expect(threadCalls[0]!.args).toContain("thinking=high");
    expect(threadCalls[0]!.args.join(" ")).not.toContain(taskSnapshot);
    expect(threadCalls[0]!.stdin).not.toContain(taskSnapshot);
    expect(onMeta).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      admissionLookup: { action: "start", requestId: "run-1" },
    }));
    expect(res).toMatchObject({
      errorCode: null, clearSession: true, sessionId: null, sessionDisplayId: null, sessionParams: null,
      resultJson: { threadId: "thr-1", admittedRunId: "r-1" },
    });
    await assertAdmission(env, {
      action: "start", requestId: "run-1", startedAt, selection, taskSnapshot,
      options: [{ id: "thinking", value: "high" }],
    });
  });

  it.each([
    { command: "canicode", pinned: false, taskSnapshot: "a".repeat(64) },
    { command: "t3", pinned: true, taskSnapshot: "a".repeat(64) },
    { command: "canicode", pinned: true, taskSnapshot: "A".repeat(64) },
    { command: "canicode", pinned: true, taskSnapshot: "a".repeat(63) },
    { command: "canicode", pinned: true, taskSnapshot: `${"a".repeat(64)}\n` },
    { command: "canicode", pinned: true, taskSnapshot: null },
    { command: "canicode", pinned: true, taskSnapshot: "a".repeat(64), canDelegate: true },
  ])("rejects an invalid task snapshot configuration before dispatch (%j)", async ({
    command, pinned, taskSnapshot, canDelegate,
  }) => {
    const env = await setup({}, command);
    const res = await execute(makeContext(env, {
      config: { ...admittedSelection, enforcePinnedSession: pinned, allowedWorkspaceRoots: [env.workspace],
        taskSnapshot, canDelegate },
    }));
    expect(res).toMatchObject({ errorCode: "t3code_config_invalid", errorMessage: expect.stringContaining("taskSnapshot") });
    expect(await env.calls()).toEqual([]);
  });

  it("rejects malformed or mismatched envelopes in the fixture oracle", () => {
    const now = Math.floor(Date.now() / 1000);
    const primary = { providerInstanceId: "ohmypi", model: "openai-codex/gpt-6.2-sol", options: [{ id: "thinking", value: "high" }] };
    const base = { action: "start", projectId: "project", projectUpdatedAt: "revision", workspaceRoot: "/project",
      primary, requestId: "request", expiresAt: now + 180 };
    const signed = (patch: Record<string, unknown>, domain = "canicode-paperclip-launch-v1") => {
      const payload = Buffer.from(JSON.stringify({ ...base, ...patch })).toString("base64url");
      return `${payload}.${sign(null, Buffer.from(`${domain}.${payload}`), admissionKeys.privateKey).toString("base64url")}`;
    };
    expect(readFixtureAdmission(signed({}), now, "ohmypi")).toEqual(base);
    expect(readFixtureAdmission(signed({ environmentId: "  local  " }), now, "ohmypi")?.environmentId).toBe("local");
    expect(readFixtureAdmission(signed({}), now, "antigravity")).toBeNull();
    const antigravity = { providerInstanceId: "antigravity", model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "high" }] };
    expect(readFixtureAdmission(signed({ primary: antigravity }), now, "antigravity")?.primary).toEqual(antigravity);
    expect(readFixtureAdmission(signed({ primary: antigravity }), now, "ohmypi")).toBeNull();
    for (const patch of [
      { action: "send", threadId: "\ud800" }, { action: "send" }, { projectId: " " }, { projectUpdatedAt: 1 },
      { workspaceRoot: null }, { requestId: "wrong/request" }, { expiresAt: now }, { expiresAt: now + 301 },
      { environmentId: null }, { environmentId: "" }, { environmentId: 1 },
      { primary: { ...primary, providerInstanceId: "omp" } }, { primary: { ...primary, model: "unknown" } },
      { primary: { ...primary, options: [{ id: "thinking", value: "xhigh" }] } },
      { primary: { ...primary, options: [{ id: "thinking", value: true }] } },
      { primary: { ...primary, options: [...primary.options, { id: "fast", value: true }] } },
      { primary: { providerInstanceId: "antigravity", model: "gemini-4-neon", options: [{ id: "thought_level", value: "low" }] } },
    ]) expect(readFixtureAdmission(signed(patch), now, "ohmypi"), JSON.stringify(patch)).toBeNull();
    expect(readFixtureAdmission(signed({ primary: { ...antigravity, options: [{ id: "thought_level", value: "low" }] } }), now, "antigravity")).toBeNull();
    expect(readFixtureAdmission(signed({}, "m3-paperclip-launch-v1"), now, "ohmypi")).toBeNull();
  });

  it("does not use a Canicode follow-up run ID as proof when the admission receipt is missing", { timeout: 10_000 }, async () => {
    const env = await setup({ "thread start": [{ stdout: result({ status: "completed" }) }] }, "canicode");
    const cwd = env.project.workspaceRoot;
    const onProviderStopped = vi.fn(async () => {});
    const res = await execute(makeContext(env, {
      config: { ...admittedSelection, cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd], graceSec: 1 },
      onProviderStopped,
    }));
    expect(res).toMatchObject({ errorCode: "t3code_stop_unverified", resultJson: { runId: "r-1" } });
    expect(res.resultJson).not.toHaveProperty("admittedRunId");
    expect(env.frames.length).toBeGreaterThan(1);
    expect(env.frames).toEqual(Array(env.frames.length).fill({
      tag: "orchestration.getPaperclipAdmissionReceipt", payload: { action: "start", requestId: "run-1" },
    }));
    expect(onProviderStopped).not.toHaveBeenCalled();
  });

  it.each([false, true])("polls until the initial message has an admission receipt (thread already committed: %s)", async found => {
    const env = await setup({ "thread start": [{ exit: 1 }] }, "canicode");
    const cwd = env.project.workspaceRoot;
    env.pendingReceipts.push({ found, threadId: found ? "thr-1" : null, admittedRunId: null });
    Object.assign(env.admissionReceipt, { found: true, threadId: "thr-1", admittedRunId: "r-1" });
    Object.assign(env.drainState, { drained: false, admittedRunStatus: "running" });
    const onAdmissionReceipt = vi.fn(async () => {});
    const onProviderStopped = vi.fn(async () => {});
    await execute(makeContext(env, {
      config: { ...admittedSelection, provider: "ohmypi", cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
      onAdmissionReceipt, onProviderStopped,
    }));
    expect(env.frames.slice(0, 2)).toEqual(Array(2).fill({
      tag: "orchestration.getPaperclipAdmissionReceipt", payload: { action: "start", requestId: "run-1" },
    }));
    expect(env.frames).toContainEqual({ tag: "orchestration.dispatchCommand",
      payload: expect.objectContaining({ type: "thread.stop", threadId: "thr-1", expectedRunId: "r-1" }) });
    expect(onAdmissionReceipt).toHaveBeenCalledExactlyOnceWith({ threadId: "thr-1", admittedRunId: "r-1" });
    expect(onProviderStopped).toHaveBeenCalledOnce();
    expect((await env.calls()).filter(call => call.args[1] === "start")).toHaveLength(1);
  });

  it("uses the recovered receipt for guarded Stop before a stalled read session revokes", { timeout: 10_000 }, async () => {
    const env = await setup({
      "thread start": [{ exit: 1 }],
      "auth session revoke": [{}, {}, { sleep: 30 }],
    }, "canicode");
    const cwd = env.project.workspaceRoot;
    Object.assign(env.admissionReceipt, { found: true, threadId: "thr-1", admittedRunId: "r-1" });
    Object.assign(env.drainState, { drained: false, admittedRunStatus: "running" });
    const onProviderStopped = vi.fn(async () => {});
    await execute(makeContext(env, {
      config: { ...admittedSelection, cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd], graceSec: 1 },
      onProviderStopped,
    }));
    expect(env.frames).toContainEqual({ tag: "orchestration.dispatchCommand",
      payload: expect.objectContaining({ type: "thread.stop", threadId: "thr-1", expectedRunId: "r-1" }) });
    expect(onProviderStopped).toHaveBeenCalledOnce();
  });

  it("stops using stdout admission evidence without waiting for project-read revocation", { timeout: 10_000 }, async () => {
    const env = await setup({
      "thread start": [{ stdout: '{"event":"admitted","threadId":"thr-1","admittedRunId":"r-1"}\n', sleep: 30 }],
      "auth session revoke": [{}, { waitForStop: true }],
    }, "canicode");
    Object.assign(env.drainState, { drained: false, admittedRunStatus: "running" });
    const cwd = env.project.workspaceRoot;
    const controller = new AbortController();
    let revokerPid: number | undefined;
    try {
      const outcome = await execute(makeContext(env, {
        config: { ...admittedSelection, cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
        signal: controller.signal,
        onAdmissionReceipt: async () => {
          revokerPid = Number(await vi.waitFor(() => fs.readFile(path.join(env.fakeDir, "revoke-pid"), "utf8")));
          controller.abort();
        },
      }));
      expect(outcome).toHaveProperty("resultJson.executionCancellation.state", "acknowledged");
      expect(env.frames).toContainEqual({ tag: "orchestration.dispatchCommand",
        payload: expect.objectContaining({ type: "thread.stop", expectedRunId: "r-1" }) });
      expect(env.frames.some(frame => frame.tag === "orchestration.getPaperclipAdmissionReceipt")).toBe(false);
      expect(revokerPid).toBeGreaterThan(0);
      expect(process.kill(revokerPid!, 0)).toBe(true);
    } finally {
      await fs.writeFile(path.join(env.fakeDir, "guarded-stop"), "");
      if (revokerPid) await vi.waitFor(() => fs.stat(path.join(env.fakeDir, "prelaunch-revoked")));
    }
  });

  it("starts guarded Stop while the admitted launcher and stdout log are still open", async () => {
    const env = await setup({ "thread start": [{
      stdout: '{"event":"admitted","threadId":"thr-1","admittedRunId":"r-1"}\n', stdoutAfterLog: true, waitForStop: true, ignoreTerm: true,
    }] }, "canicode");
    Object.assign(env.drainState, { drained: false, admittedRunStatus: "running" });
    const cwd = env.project.workspaceRoot;
    const controller = new AbortController();
    const releaseLog = deferred();
    const onProviderStopped = vi.fn(async () => {});
    const execution = execute(makeContext(env, {
      config: { ...admittedSelection, cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
      signal: controller.signal, onProviderStopped,
      onLog: async (stream, chunk) => {
        if (stream !== "stdout" || !chunk.includes('{"event":"admitted"')) return;
        controller.abort();
        await fs.writeFile(path.join(env.fakeDir, "write-admission"), "");
        await releaseLog.promise;
      },
    }));
    try {
      await Promise.race([env.guardedStop, execution.then(() => { throw new Error("Launcher settled before guarded Stop"); })]);
      expect(runningProcesses.get("run-1")?.child.exitCode).toBeNull();
      expect(runningProcesses.get("run-1")?.child.signalCode).toBeNull();
    } finally {
      await fs.writeFile(path.join(env.fakeDir, "guarded-stop"), "");
      await fs.writeFile(path.join(env.fakeDir, "write-admission"), "");
      releaseLog.resolve();
    }
    expect(await execution).toHaveProperty("resultJson.executionCancellation.state", "acknowledged");
    expect(onProviderStopped).toHaveBeenCalledOnce();
    expect(runningProcesses.has("run-1")).toBe(false);
  });

  it.each([true, false])("needs drain proof after guarded Stop is accepted (drains: %s)", { timeout: 10_000 }, async drains => {
    const env = await setup({ "thread start": [{ stdout: result({ status: "waiting", admittedRunId: "r-1" }) }] }, "canicode");
    const cwd = env.project.workspaceRoot;
    Object.assign(env.drainState, { drained: false, admittedRunStatus: "waiting", pendingBackgroundTaskCount: 1 });
    if (drains) env.stopDrainStates.unshift({ drained: false, pendingBackgroundTaskCount: 1 });
    else env.stopDrainStates.length = 0;
    const controller = new AbortController();
    let framesAtProof: string[] | undefined;
    const outcome = await execute(makeContext(env, {
      config: { ...admittedSelection, cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd], graceSec: 1 },
      signal: controller.signal,
      onLog: async (stream, chunk) => {
        if (stream === "stdout" && chunk.includes('"status":"waiting"')) controller.abort();
      },
      onProviderStopped: async () => { framesAtProof = env.frames.map(frame => frame.tag); },
    }));
    expect(env.frames[1]).toEqual({ tag: "orchestration.dispatchCommand",
      payload: expect.objectContaining({ type: "thread.stop", threadId: "thr-1", expectedRunId: "r-1" }) });
    const drain = "orchestration.getPaperclipRunDrainState";
    if (drains) {
      expect(framesAtProof).toEqual([drain, "orchestration.dispatchCommand", drain, drain, drain]);
    } else {
      expect(outcome).toMatchObject({ errorCode: "t3code_stop_unverified", errorMessage: expect.stringContaining("did not confirm within 5s") });
      expect(env.frames.slice(2).filter(frame => frame.tag === drain).length).toBeGreaterThan(1);
      expect(framesAtProof).toBeUndefined();
    }
  });

  it.each([["waiting", false], ["completed", false], ["completed", true]] as const)(
    "acknowledges Stop racing a Canicode %s frame (initially drained: %s)", async (status, drained) => {
    const env = await setup({ "thread start": [{ stdout: result({ status, admittedRunId: "r-1" }) }] }, "canicode");
    const cwd = env.project.workspaceRoot;
    Object.assign(env.drainState, { drained, pendingBackgroundTaskCount: drained ? 0 : 1 });
    const controller = new AbortController();
    const onProviderStopped = vi.fn(async () => {});
    const outcome = await execute(makeContext(env, {
      config: { ...admittedSelection, provider: "ohmypi", cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
      signal: controller.signal, onProviderStopped,
      onLog: async (stream, chunk) => {
        if (stream === "stdout" && chunk.includes(`"status":"${status}"`)) controller.abort();
      },
    }));
    expect(env.frames.filter(frame => frame.tag === "orchestration.dispatchCommand")).toEqual(drained ? [] : [{
      tag: "orchestration.dispatchCommand",
      payload: expect.objectContaining({ type: "thread.stop", expectedRunId: "r-1" }),
    }]);
    expect(onProviderStopped).toHaveBeenCalledOnce();
    expect(outcome).toMatchObject({ errorCode: "cancelled", resultJson: { executionCancellation: { state: "acknowledged" } } });
  });

  it.each([false, true])("keeps pinned M3 terminal Stop observation-only (drained: %s)", async drained => {
    const env = await setup({ "thread start": [{ stdout: result({ status: "completed" }) }] }, "m3");
    if (!drained) env.projections[0] = {
      ...(env.projections[0] as Record<string, unknown>),
      runs: [{ id: "r-1", status: "completed" }, { id: "later", status: "running" }],
    };
    const cwd = env.project.workspaceRoot;
    const controller = new AbortController();
    const onProviderStopped = vi.fn(async () => {});
    const outcome = await execute(makeContext(env, {
      config: { ...admittedSelection, cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd],
        env: { T3_FAKE_DIR: env.fakeDir, M3CODE_BASE_DIR: env.home } },
      signal: controller.signal, onProviderStopped,
      onLog: async (stream, chunk) => {
        if (stream === "stdout" && chunk.includes('"status":"completed"')) controller.abort();
      },
    }));
    expect(env.frames.map(frame => frame.tag)).toEqual(["orchestration.getThreadProjection"]);
    if (drained) expect(outcome).toHaveProperty("resultJson.executionCancellation.state", "acknowledged");
    else {
      expect(outcome.errorCode).toBe("t3code_stop_unverified");
      expect(outcome.resultJson).not.toHaveProperty("executionCancellation");
    }
    expect(onProviderStopped).toHaveBeenCalledTimes(drained ? 1 : 0);
  });

  it.each([false, true])("only polls for admission when Stop can race stdin delivery (written: %s)", async written => {
    const env = await setup({ "thread start": [{ stdout: "prompt consumed\n", sleep: 30 }] }, "canicode");
    const cwd = env.project.workspaceRoot;
    const controller = new AbortController();
    const onSpawn = vi.fn(async ({ pid }: { pid: number }) => {
      expect(runningProcesses.get("run-1")?.child.pid).toBe(pid);
      if (!written) controller.abort();
    });
    const onProviderStopped = vi.fn(async () => {});
    const finished = await execute(makeContext(env, {
      config: { ...admittedSelection, provider: "ohmypi", cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
      signal: controller.signal, onSpawn, onProviderStopped,
      onLog: async (stream, chunk) => {
        if (stream !== "stdout" || !chunk.includes("prompt consumed")) return;
        Object.assign(env.admissionReceipt, { found: true, threadId: "thr-1", admittedRunId: "r-1" });
        Object.assign(env.drainState, { drained: false, admittedRunStatus: "running" });
        controller.abort();
      },
    }));
    expect(onSpawn).toHaveBeenCalledOnce();
    expect(finished.signal).toBe("SIGTERM");
    expect(finished).toHaveProperty("resultJson.executionCancellation.state", "acknowledged");
    expect(runningProcesses.has("run-1")).toBe(false);
    expect(onProviderStopped).toHaveBeenCalledOnce();
    expect(env.frames.filter(frame => frame.tag === "orchestration.getPaperclipAdmissionReceipt")).toEqual(written ? [{
      tag: "orchestration.getPaperclipAdmissionReceipt", payload: { action: "start", requestId: "run-1" },
    }] : []);
    if (written) expect(env.frames).toContainEqual({ tag: "orchestration.dispatchCommand",
      payload: expect.objectContaining({ type: "thread.stop", expectedRunId: "r-1" }) });
    else {
      expect(finished.executionRecovery).toEqual({ kind: "bootstrap", providerWorkStarted: false });
      expect(env.frames).toEqual([]);
      expect((await env.calls()).some(call => call.args[1] === "start")).toBe(false);
    }
  });

  it("saves a send lookup before spawning and recovers it without replaying the send", async () => {
    const env = await setup({ "thread send": [{ exit: 1 }] }, "canicode");
    const cwd = env.project.workspaceRoot;
    const selection = { ...admittedSelection, provider: "ohmypi" };
    const startedAt = Math.floor(Date.now() / 1000);
    Object.assign(env.admissionReceipt, { found: true, threadId: "thr-1", admittedRunId: "r-1" });
    const lookup = { action: "send", requestId: "run-1", threadId: "thr-1" };
    const onMeta: NonNullable<AdapterExecutionContext["onMeta"]> = async meta => {
      expect(meta.admissionLookup).toEqual(lookup);
      expect((await env.calls()).some(call => call.args[1] === "send")).toBe(false);
    };
    const onAdmissionReceipt = vi.fn(async () => {});
    expect(await execute(makeContext(env, {
      config: { ...selection, cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
      runtime: { sessionId: "thr-1", sessionParams: sessionCodec.deserialize({
        ...selection, threadId: "thr-1", cwd, projectId: env.project.id, projectUpdatedAt: env.project.updatedAt,
      }), sessionDisplayId: null, taskKey: null },
      onMeta, onAdmissionReceipt,
    }))).toMatchObject({ resultJson: { threadId: "thr-1", runId: null, admittedRunId: "r-1" } });
    expect(onAdmissionReceipt).toHaveBeenCalledExactlyOnceWith({ threadId: "thr-1", admittedRunId: "r-1" });
    expect(env.frames[0]).toEqual({ tag: "orchestration.getPaperclipAdmissionReceipt", payload: lookup });
    expect((await env.calls()).filter(call => call.args[1] === "send")).toHaveLength(1);
    await assertAdmission(env, { action: "send", requestId: "run-1", startedAt, selection });
  });

  it("does not accept a successful Canicode reply while the daemon reports live background work", async () => {
    const env = await setup({ "thread start": [{ stdout: result({ status: "completed", admittedRunId: "r-1" }) }] }, "canicode");
    Object.assign(env.drainState, { drained: false, pendingBackgroundTaskCount: 1 });
    const cwd = env.project.workspaceRoot;
    const onProviderStopped = vi.fn(async () => {});
    expect(await execute(makeContext(env, {
      config: { ...admittedSelection, cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] }, onProviderStopped,
    }))).toMatchObject({ errorCode: "t3code_stop_unverified", resultJson: { status: "completed", admittedRunId: "r-1" } });
    expect(onProviderStopped).not.toHaveBeenCalled();
    expect(env.frames.map(frame => frame.tag)).toEqual(["orchestration.getPaperclipRunDrainState"]);
  });

  it("requires a matching checkout and an explicit negative receipt to confirm a refused start", async () => {
    const env = await setup({}, "canicode");
    const cwd = env.project.workspaceRoot;
    const ctx = { command: env.command, cwd, runId: "run-1", product: "canicode",
      env: { CANICODE_HOME: env.home, T3_FAKE_DIR: env.fakeDir } };
    const check = (project = env.project.id) => confirmRefusedStart(ctx, [cwd],
      `Provider instance "old-provider" is disabled for project ${project}.`, Date.now() + 5_000);
    expect(await check("other-project")).toBe(false);
    expect(await check()).toBe(true);
    Object.assign(env.admissionReceipt, { found: true, threadId: "thr-1" });
    expect(await check()).toBe(false);
    env.admissionReceipt.admittedRunId = "r-1";
    expect(await check()).toBe(false);
    env.lookup.status = 503;
    expect(await check()).toBe(false);
  });

  it.each([
    "The Canicode daemon rejected the Paperclip launch admission.",
    "The running Canicode daemon does not enforce Paperclip launch admission.",
    "No T3 Code project matches 'verified-project'. Pass a project id or a path inside a project.",
    'Provider instance "omp" is disabled for project verified-project.',
  ])("recognizes a Canicode refusal before provider work: %s", async (stderr) => {
    const env = await setup({ "thread start": [{ exit: 1, stderr }] }, "canicode");
    const cwd = env.project.workspaceRoot;
    const res = await execute(makeContext(env, {
      config: { ...admittedSelection, cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
    }));
    expect(res).toMatchObject({ errorMessage: stderr, executionRecovery: { kind: "bootstrap", providerWorkStarted: false } });
  });

  it.each(["unset", "missing", "unreadable"])("refuses a pinned Canicode launch with an unusable signing key (%s)", async (kind) => {
    const env = await setup({}, "canicode");
    const cwd = env.project.workspaceRoot;
    const file = kind === "unset" ? undefined : kind === "missing" ? path.join(env.home, "not-a-key.pem") : env.admissionPrivateKeyFile;
    const open = kind === "unreadable" ? vi.spyOn(fs, "open").mockImplementationOnce(async () => {
      const handle = await openKey(file!);
      vi.spyOn(handle, "readFile").mockRejectedValueOnce(Object.assign(new Error("read failed"), { code: "EIO" }));
      return handle;
    }) : undefined;
    try {
      const res = await execute(makeContext(env, {
        config: { ...admittedSelection, cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd], admissionPrivateKeyFile: file },
      }));
      expect(res).toMatchObject({ errorCode: "t3code_config_invalid",
        errorMessage: expect.stringMatching(/^Pinned Canicode .*admission private key file/),
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false } });
      expect(await env.calls()).toEqual([]);
    } finally {
      open?.mockRestore();
    }
  });

  it.each(["checkout", "symlink", "symlinked parent", "other root", "world-writable", "world-writable parent", "non-executable", "directory", "unavailable Canicode"])(
    "does not launch or stage admission for an unsafe launcher (%s)", async kind => {
      const env = await setup({}, kind === "unavailable Canicode" ? "canicode" : "t3");
      const cwd = env.project.workspaceRoot;
      const command = kind === "checkout" ? path.join(cwd, "m3")
        : kind === "symlink" ? path.join(env.fakeDir, "m3")
        : kind === "symlinked parent" ? path.join(env.fakeDir, "alias", "m3")
        : kind === "directory" ? env.fakeDir : env.command;
      if (kind === "checkout" || kind === "symlink") {
        const target = path.join(cwd, "m3");
        await fs.copyFile(env.command, target);
        if (kind === "symlink") await fs.symlink(target, command);
      } else if (kind === "symlinked parent") {
        const inside = path.join(cwd, "bin");
        await fs.mkdir(inside);
        await fs.symlink(env.command, path.join(inside, "m3"));
        await fs.symlink(inside, path.dirname(command));
      } else if (kind === "world-writable") await fs.chmod(command, 0o777);
      else if (kind === "unavailable Canicode") await fs.rm(command);
      else if (kind === "world-writable parent") await fs.chmod(env.fakeDir, 0o777);
      else if (kind === "non-executable") await fs.chmod(command, 0o600);
      const onMeta = vi.fn(async () => {});
      const allowedWorkspaceRoots = kind === "other root" ? [cwd, env.fakeDir] : [cwd];
      expect(await execute(makeContext(env, {
        config: { ...admittedSelection, command, cwd, enforcePinnedSession: true, allowedWorkspaceRoots }, onMeta,
      }))).toMatchObject({ errorCode: "t3code_config_invalid", errorMessage: expect.stringMatching(/admission launcher/i) });
      expect(onMeta).not.toHaveBeenCalled();
      expect(await env.calls()).toEqual([]);
    },
  );

  it("signs a pinned continuation, cleans up after a failed send and stops via the ordinary RPC helpers", async () => {
    const env = await setup({ "thread send": [{ stdout: result({ status: "running" }), exit: 1 }] });
    env.projections.unshift({ ...(env.projections[0] as object), runs: [{ id: "r-1", status: "running" }] });
    const cwd = env.project.workspaceRoot;
    const selection = admittedSelection;
    const startedAt = Math.floor(Date.now() / 1000);
    const res = await execute(makeContext(env, {
      runId: "wake / invalid",
      config: { ...selection, cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
      runtime: { sessionId: "thr-1", sessionParams: sessionCodec.deserialize({
        ...selection, threadId: "thr-1", cwd, projectId: env.project.id, projectUpdatedAt: env.project.updatedAt,
      }), sessionDisplayId: null, taskKey: null },
    }));
    expect(res).toMatchObject({ exitCode: 1, sessionId: "thr-1" });
    expect(env.frames.map(({ tag }) => tag)).toEqual([
      "orchestration.getThreadProjection", "orchestration.dispatchCommand", "orchestration.getThreadProjection", "orchestration.getThreadProjection",
    ]);
    expect(env.frames[1].payload).toMatchObject({ type: "thread.stop", threadId: "thr-1" });
    const [preflight, launch] = (await env.calls()).filter(({ args }) => args[0] === "thread");
    expect(preflight.args).toEqual(["thread", "show", "thr-1", "--messages", "0", "--json"]);
    expect(launch.args.slice(0, 6)).toEqual(["thread", "send", "thr-1", "-", "--wait", "--json"]);
    await assertAdmission(env, { action: "send", startedAt });
  });

  it.each([
    ["replaces a deleted thread after read-only preflight", unavailableThread, null, { stdout: result({ threadId: "thr-new", status: "completed" }) }, {
      sessionId: "thr-new", errorCode: null, clearSession: false,
    }],
    ["clears the stale session if preflight replacement is rejected", unavailableThread, null, { exit: 1, stderr: daemonRejection }, {
      errorCode: "t3code_config_invalid", clearSession: true, executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    }],
    ["retains the hold if preflight replacement is ambiguous", unavailableThread, null, httpFailure, {
      errorCode: "t3code_stop_unverified", clearSession: true,
    }],
    ["does not replace a thread when preflight names a different ID", {
      ...unavailableThread, stderr: unavailableThread.stderr.replace("thr-1", "thr-other"),
    }, httpFailure, null, { errorCode: "t3code_stop_unverified", clearSession: false }],
    ["does not replace a thread when preflight produced stdout", {
      ...unavailableThread, stdout: "{}",
    }, httpFailure, null, { errorCode: "t3code_stop_unverified", clearSession: false }],
    ["does not replace a thread when preflight produced whitespace-only stdout", {
      ...unavailableThread, stdout: " \n",
    }, httpFailure, null, { errorCode: "t3code_stop_unverified", clearSession: false }],
    ["does not replace a thread when preflight includes extra stderr text", {
      ...unavailableThread, stderr: `${unavailableThread.stderr}unexpected trailing line\n`,
    }, httpFailure, null, { errorCode: "t3code_stop_unverified", clearSession: false }],
    ["does not replace a thread when preflight exited successfully", {
      ...unavailableThread, exit: 0,
    }, httpFailure, null, { errorCode: "t3code_stop_unverified", clearSession: false }],
    ["retains the hold when send --wait exits with missing-thread and empty stdout", { stdout: "{}" }, missingThread, null, {
      errorCode: "t3code_stop_unverified", clearSession: false,
    }],
    ["does not treat a send exit as read-only preflight even with the unavailable diagnostic", { stdout: "{}" }, unavailableThread, null, {
      errorCode: "t3code_stop_unverified", clearSession: false,
    }],
    ["retains the hold when a missing-thread send exit includes a launch identity", { stdout: "{}" }, {
      ...missingThread, stdout: JSON.stringify({ threadId: "thr-1", runId: "r-1" }),
    }, null, { errorCode: "t3code_stop_unverified", clearSession: false }],
    ["retains the hold when the send outcome is unknown", { stdout: "{}" }, httpFailure, null, {
      errorCode: "t3code_stop_unverified", clearSession: false,
    }],
  ] as const)("pinned continuation %s", async (_label, preflight, send, replacement, expected) => {
    const env = await setup({
      "thread show": [preflight],
      ...(send ? { "thread send": [send] } : {}),
      ...(replacement ? { "thread start": [replacement] } : {}),
    });
    const cwd = env.project.workspaceRoot;
    env.projections[0] = {
      thread: { id: "thr-new", projectId: env.project.id, worktreePath: null },
      runs: [{ id: "r-1", status: "completed" }], providerTurns: [], subagents: [], providerThreads: [], turnItems: [],
    };
    const startedAt = Math.floor(Date.now() / 1000);
    const onMeta = vi.fn(async () => {});
    const onProviderStopped = vi.fn(async () => {});
    const res = await execute(makeContext(env, {
      config: { ...admittedSelection, cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
      runtime: { sessionId: "thr-1", sessionParams: {
        ...admittedSelection, threadId: "thr-1", cwd, projectId: env.project.id, projectUpdatedAt: env.project.updatedAt,
      }, sessionDisplayId: null, taskKey: null },
      onMeta,
      onProviderStopped,
    }));
    expect(res).toMatchObject(expected);
    if (expected.errorCode === "t3code_stop_unverified") expect(res.executionRecovery).toBeUndefined();
    const expectedAction = replacement ? "start" : "send";
    expect((await env.calls()).filter(({ args }) => args[0] === "thread").map(({ args }) => args[1]))
      .toEqual(["show", expectedAction]);
    await assertAdmission(env, { action: expectedAction, startedAt, launchCount: 1 });
    expect(onMeta).toHaveBeenCalledTimes(1);
    if (res.sessionId === "thr-new") {
      expect(res.sessionParams).toMatchObject({ threadId: "thr-new", projectId: env.project.id, projectUpdatedAt: env.project.updatedAt });
      expect(onProviderStopped).toHaveBeenCalledOnce();
    } else {
      expect(env.frames).toEqual([]);
      expect(onProviderStopped).not.toHaveBeenCalled();
    }
  });

  it.each(["mkdtemp", "writeFile"] as const)("fails before arming the hold when admission staging fails at %s", async (operation) => {
    const env = await setup({});
    const cwd = env.project.workspaceRoot;
    const stagedDir = path.join(env.home, "admission-staging");
    const onMeta = vi.fn(async () => {});
    await fs.mkdir(stagedDir);
    const dir = vi.spyOn(fs, "mkdtemp");
    if (operation === "mkdtemp") dir.mockRejectedValueOnce(new Error("no temporary directory"));
    else dir.mockResolvedValueOnce(stagedDir);
    const write = vi.spyOn(fs, "writeFile");
    if (operation === "writeFile") write.mockRejectedValueOnce(new Error("no space left"));
    try {
      expect(await execute(makeContext(env, {
        config: { ...admittedSelection, cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
        onMeta,
      }))).toMatchObject({
        errorCode: "t3code_config_invalid",
        errorMessage: "Pinned M3 could not stage the signed admission file.",
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      });
      expect(onMeta).not.toHaveBeenCalled();
      expect((await env.calls()).some(({ args }) => args[0] === "thread")).toBe(false);
      if (operation === "writeFile") await expect(fs.stat(stagedDir)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      dir.mockRestore();
      write.mockRestore();
    }
  });

  it("preserves boolean CLI options in the signed claim and releases the hold on definitive rejection", async () => {
    // Phase 1A's wire schema supports booleans, but its primary allowlist does
    // not admit this extra option. Exercise the wire type on the rejection path.
    const env = await setup({ "thread start": [{ exit: 1, stderr: tupleRejection }] });
    const cwd = env.project.workspaceRoot;
    const startedAt = Math.floor(Date.now() / 1000);
    const onMeta = vi.fn(async () => {});
    const onProviderStopped = vi.fn(async () => {});
    expect(await execute(makeContext(env, {
      config: { ...admittedSelection, options: { thinking: "medium", fast: false }, cwd,
        enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
      onMeta,
      onProviderStopped,
    }))).toMatchObject({
      exitCode: 1,
      errorCode: "t3code_config_invalid",
      errorMessage: tupleRejection,
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    });
    expect(onMeta).toHaveBeenCalledOnce();
    expect(onProviderStopped).not.toHaveBeenCalled();
    expect(env.frames).toEqual([]);
    expect((await env.calls()).find(({ args }) => args[0] === "thread")?.args).toContain("fast=false");
    await assertAdmission(env, {
      action: "start", requestId: "run-1", startedAt,
      options: [{ id: "fast", value: false }, { id: "thinking", value: "medium" }],
    });
  });

  it.each([daemonRejection, missingAdmissionSupport])("returns bootstrap proof for %s", async (stderr) => {
    const env = await setup({ "thread start": [{ exit: 1, stderr }] });
    const cwd = env.project.workspaceRoot;
    const onMeta = vi.fn(async () => {});
    const onProviderStopped = vi.fn(async () => {});
    expect(await execute(makeContext(env, {
      config: { ...admittedSelection, cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
      onMeta,
      onProviderStopped,
    }))).toMatchObject({
      exitCode: 1, errorCode: "t3code_config_invalid", errorMessage: stderr,
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    });
    expect(onMeta).toHaveBeenCalledOnce();
    expect(onProviderStopped).not.toHaveBeenCalled();
    expect(env.frames).toEqual([]);
  });

  it.each(["configured path", "resolved path", "different path", "with stdout", "multiline"] as const)(
    "requires an exact pinned no-daemon rejection (%s)", async (kind) => {
      let stderr = "";
      const env = await setup(home => {
        const baseDir = kind === "configured path" ? `${home}/.` : kind === "different path" ? `${home}-other` : home;
        stderr = `No running M3 Code server uses ${baseDir}. Start M3 Code, then retry.`;
        return { "thread start": [{
          exit: 1,
          stderr: `${stderr}\n${kind === "multiline" ? "Connection lost.\n" : ""}`,
          stdout: kind === "with stdout" ? stderr : undefined,
        }] };
      });
      const cwd = env.project.workspaceRoot;
      const baseDir = `${env.home}/.`;
      const onMeta = vi.fn(async () => {});
      const onProviderStopped = vi.fn(async () => {});
      const res = await execute(makeContext(env, {
        config: { ...admittedSelection, cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd],
          env: { T3_FAKE_DIR: env.fakeDir, M3CODE_BASE_DIR: baseDir, T3CODE_HOME: baseDir } },
        onMeta,
        onProviderStopped,
      }));
      if (kind === "configured path" || kind === "resolved path") {
        expect(res).toMatchObject({ errorCode: "t3code_config_invalid", errorMessage: stderr,
          executionRecovery: { kind: "bootstrap", providerWorkStarted: false } });
      } else {
        expect(res.errorCode).toBe("t3code_stop_unverified");
        expect(res.executionRecovery).toBeUndefined();
      }
      expect(onMeta).toHaveBeenCalledOnce();
      expect(onProviderStopped).not.toHaveBeenCalled();
      expect(env.frames).toEqual([]);
    },
  );

  it.each([
    ["unexpected exit", { exit: 1, stderr: "Lost the connection while waiting for the run." }],
    ["HTTP error", httpFailure],
    ["replay conflict", { exit: 1, stderr: "A Paperclip launch retry must match the admitted thread." }],
    ["partial identity", { exit: 1, stderr: daemonRejection, stdout: JSON.stringify({ threadId: "thr-1", runId: "r-1" }) }],
    ["timeout", { exit: 1, stderr: missingAdmissionSupport, sleep: 10 }],
  ] as const)("keeps the pinned stop hold on an ambiguous %s", async (kind, step) => {
    const env = await setup({ "thread start": [step] });
    const cwd = env.project.workspaceRoot;
    const onMeta = vi.fn(async () => {});
    const onProviderStopped = vi.fn(async () => {});
    const res = await execute(makeContext(env, {
      config: { ...admittedSelection, cwd, enforcePinnedSession: true, allowedWorkspaceRoots: [cwd],
        timeoutSec: kind === "timeout" ? 1 : 0 },
      onMeta,
      onProviderStopped,
    }));
    expect(res).toMatchObject({ errorCode: "t3code_stop_unverified", timedOut: kind === "timeout" });
    expect(res.executionRecovery).toBeUndefined();
    expect(onMeta).toHaveBeenCalledOnce();
    expect(onProviderStopped).not.toHaveBeenCalled();
    expect(env.frames).toEqual([]);
  });

  it.each(["unset", "missing", "public", "invalid"])("fails closed before any CLI call with a %s signing key", async (kind) => {
    const env = await setup({});
    const cwd = env.project.workspaceRoot;
    const keyFile = env.admissionPrivateKeyFile;
    if (kind === "public") await fs.chmod(keyFile, 0o644);
    if (kind === "invalid") await fs.writeFile(keyFile, "not a private key");
    if (kind === "missing") await fs.unlink(keyFile);
    expect(await execute(makeContext(env, {
      config: { cwd, provider: "codex", model: "model", enforcePinnedSession: true, allowedWorkspaceRoots: [cwd],
        admissionPrivateKeyFile: kind === "unset" ? undefined : keyFile },
    }))).toMatchObject({
      errorCode: "t3code_config_invalid",
      errorMessage: expect.stringContaining("admission private key file"),
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    });
    expect(await env.calls()).toEqual([]);
  });

  it("spawns before project-read revocation can finish and still starts cleanup", async () => {
    // The final revoke cannot complete until the actual spawn callback fires.
    const env = await setup({
      "thread start": [{ stdout: result({ status: "completed" }) }],
      "auth session revoke": [{}, { waitForSpawn: true }],
    });
    const cwd = env.project.workspaceRoot;
    const onSpawn = vi.fn(async () => { await fs.writeFile(path.join(env.fakeDir, "thread-spawned"), ""); });
    const res = await execute(makeContext(env, {
      config: { cwd, provider: "codex", model: "model", enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
      onSpawn,
    }));
    expect(res.errorMessage).toBeNull();
    expect(onSpawn).toHaveBeenCalledOnce();
    await vi.waitFor(() => fs.stat(path.join(env.fakeDir, "prelaunch-revoked")));
    expect((await env.calls()).filter(({ args }) => args[2] === "revoke")).toHaveLength(3);
  }, 10_000);

  it("refuses a pinned cwd outside the allowed root before starting any command", async () => {
    const env = await setup({});
    expect(await execute(makeContext(env, {
      config: { provider: "codex", model: "model", enforcePinnedSession: true, allowedWorkspaceRoots: [env.home] },
    }))).toMatchObject({ errorCode: "t3code_config_invalid", errorMessage: expect.stringContaining("allowed workspace root") });
    expect(await env.calls()).toEqual([]);
  });

  it("rejects a remote runtime before any pinned CLI operation", async () => {
    const env = await setup({});
    await fs.writeFile(path.join(env.home, "userdata", "server-runtime.json"),
      JSON.stringify({ origin: "https://example.invalid", pid: process.pid }));
    const cwd = env.project.workspaceRoot;
    expect(await execute(makeContext(env, { config: {
      cwd, provider: "codex", model: "model", enforcePinnedSession: true, allowedWorkspaceRoots: [cwd],
    } }))).toMatchObject({ errorCode: "t3code_config_invalid", errorMessage: expect.stringContaining("local HTTP(S) daemon") });
    expect(await env.calls()).toEqual([]);
    expect(env.lookupAuth).toEqual([]);
  });

  it("does not start a pinned thread if registration fails unexpectedly", async () => {
    const env = await setup({ "project add": [{ exit: 1, stderr: "Project database unavailable" }] });
    const cwd = await fs.realpath(env.workspace);
    expect(await execute(makeContext(env, {
      config: { cwd, provider: "codex", model: "model", enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
    }))).toMatchObject({ errorCode: "t3code_config_invalid", errorMessage: expect.stringContaining("Project database unavailable") });
    expect((await env.calls()).map(({ args }) => args)).toEqual([["project", "add", cwd]]);
  });

  it.each(["tracked outside", "other allowed checkout", "nested checkout", "missing", "unreadable"])("refuses a pinned launch when the project lookup is %s", async (kind) => {
    const env = await setup({});
    const cwd = env.project.workspaceRoot;
    if (kind === "tracked outside") {
      const alias = path.join(cwd, "escape");
      await fs.symlink(env.home, alias);
      env.project.trackedFolders.push({ path: alias, name: "Outside" });
    } else if (kind === "other allowed checkout") {
      env.project.trackedFolders.push({ path: await fs.realpath(env.home), name: "Other checkout" });
    } else if (kind === "nested checkout") {
      const nested = path.join(cwd, "nested");
      await fs.mkdir(path.join(nested, ".git"), { recursive: true });
      env.project.trackedFolders.push({ path: nested, name: "Nested checkout" });
    } else if (kind === "missing") {
      env.lookup.projects = [{ ...env.project, workspaceRoot: path.dirname(cwd) }];
    } else {
      env.lookup.status = 403;
    }
    expect(await execute(makeContext(env, {
      config: { cwd, provider: "codex", model: "model", enforcePinnedSession: true,
        allowedWorkspaceRoots: kind === "other allowed checkout" ? [cwd, await fs.realpath(env.home)] : [cwd] },
    }))).toMatchObject({ errorCode: "t3code_config_invalid", errorMessage: expect.stringContaining("Could not verify") });
    expect((await env.calls()).filter(({ args }) => args[0] === "thread")).toEqual([]);
  });

  it("refuses a managed Scratch project even when its symlink target is allowed", async () => {
    const env = await setup({});
    const cwd = env.project.workspaceRoot;
    await fs.symlink(cwd, path.join(env.home, "scratch"));
    expect(await execute(makeContext(env, {
      config: { cwd, provider: "codex", model: "model", enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
    }))).toMatchObject({ errorCode: "t3code_config_invalid", executionRecovery: { providerWorkStarted: false } });
    expect((await env.calls()).some(({ args }) => args[0] === "thread")).toBe(false);
  });

  it.each(["cwd", "project revision"] as const)("returns a bootstrap failure if the pinned %s drifts after arming", async (drift) => {
    const env = await setup({});
    const cwd = env.project.workspaceRoot;
    const onProviderStopped = vi.fn(async () => {});
    expect(await execute(makeContext(env, {
      config: { cwd, provider: "codex", model: "model", enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
      onMeta: async () => {
        if (drift === "project revision") env.project.updatedAt = "2026-12-02T00:00:00Z";
        else await fs.rename(cwd, `${cwd}-moved`);
      },
      onProviderStopped,
    }))).toMatchObject({
      errorCode: "t3code_config_invalid",
      errorMessage: expect.stringContaining(drift === "cwd" ? "workspace changed" : "project changed"),
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    });
    expect((await env.calls()).some(({ args }) => args[0] === "thread")).toBe(false);
    await vi.waitFor(async () => {
      expect((await env.calls()).filter(({ args }) => args[2] === "revoke")).toHaveLength(drift === "cwd" ? 1 : 2);
    });
    expect(onProviderStopped).not.toHaveBeenCalled();
  });

  it.each(["project revision", "worktree path"] as const)("rejects an otherwise completed launch with post-launch %s drift", async (drift) => {
    const env = await setup({ "thread start": [{ stdout: result({ status: "completed" }) }] });
    const cwd = env.project.workspaceRoot;
    const onProviderStopped = vi.fn(async () => {});
    expect(await execute(makeContext(env, {
      config: { cwd, provider: "codex", model: "model", enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
      onSpawn: async () => {
        if (drift === "project revision") env.project.updatedAt = "2026-12-02T00:00:00Z";
        else Object.assign(env.projections[0] as object, { thread: { id: "thr-1", projectId: env.project.id, worktreePath: "/other" } });
      },
      onProviderStopped,
    }))).toMatchObject({ errorCode: "t3code_project_unverified", sessionId: "thr-1" });
    expect(onProviderStopped).toHaveBeenCalledOnce();
  });

  it.each([false, true])("uses non-pinned title discovery and refuses ambiguous matches (duplicate: %s)", async (duplicate) => {
    const runId = "8d77f645-a88f-4773-bb3e-f8e1ae6d6c39";
    const title = `Paperclip: T3 Agent (${runId})`;
    const env = await setup({
      "thread start": [{ exit: 1 }],
      "thread list": [{ stdout: JSON.stringify([
        { threadId: "thr-prefix", title: "Paperclip: T3 Agent (8d77f645)" },
        { threadId: "thr-1", title },
        ...(duplicate ? [{ threadId: "thr-2", title }] : []),
      ]) }],
    });
    const cwd = env.workspace;
    const onProviderStopped = vi.fn(async () => {});
    const res = await execute(makeContext(env, {
      runId,
      config: { cwd, provider: "codex", model: "model" },
      onProviderStopped,
    }));
    const threadCalls = (await env.calls()).filter(({ args }) => args[0] === "thread").map(({ args }) => args);
    expect(threadCalls).toEqual([
      ["thread", "start", cwd, "-", "--provider", "codex", "--model", "model", "--title", title, "--wait", "--json"],
      ["thread", "list", "--project", cwd, "--json"],
    ]);
    if (duplicate) {
      expect(res).toMatchObject({ errorCode: "t3code_stop_unverified", sessionId: null,
        errorMessage: expect.stringContaining("multiple threads") });
    } else {
      expect(res.sessionId).toBe("thr-1");
    }
    expect(env.frames.filter(({ tag }) => tag === "orchestration.dispatchCommand")).toEqual(duplicate ? [] : [
      expect.objectContaining({ payload: expect.objectContaining({ threadId: "thr-1" }) }),
    ]);
    expect(onProviderStopped).toHaveBeenCalledTimes(duplicate ? 0 : 1);
  });

  it("does not stop a pinned thread by title when Stop lands after stdin without identity", async () => {
    const env = await setup({
      "thread start": [{ stdout: "prompt consumed\n", sleep: 10 }],
      "thread list": [{ stdout: JSON.stringify([{ threadId: "candidate", title: "Paperclip: T3 Agent (run-1)" }]) }],
    });
    const cwd = env.project.workspaceRoot;
    const controller = new AbortController();
    const onProviderStopped = vi.fn(async () => {});
    expect(await execute(makeContext(env, {
      config: { cwd, provider: "codex", model: "model", enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
      signal: controller.signal, onProviderStopped,
      onLog: async (stream, chunk) => {
        if (stream === "stdout" && chunk.includes("prompt consumed")) controller.abort();
      },
    }))).toMatchObject({ errorCode: "t3code_stop_unverified", sessionId: null,
      errorMessage: expect.stringContaining("no exact launch thread and daemon run ID") });
    expect((await env.calls()).some(({ args }) => args[0] === "thread" && args[1] === "list")).toBe(false);
    expect(env.frames).toEqual([]);
    expect(onProviderStopped).not.toHaveBeenCalled();
  });

  it("does not accept an idle projection when a completed pinned launch omitted its daemon run ID", async () => {
    const env = await setup({ "thread start": [{ stdout: result({ status: "completed", runId: null }) }] });
    const cwd = env.project.workspaceRoot;
    const onProviderStopped = vi.fn(async () => {});
    expect(await execute(makeContext(env, {
      config: { cwd, provider: "codex", model: "model", enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
      onProviderStopped,
    }))).toMatchObject({
      errorCode: "t3code_stop_unverified", sessionId: "thr-1",
      errorMessage: expect.stringContaining("exact daemon run ID"),
    });
    expect(onProviderStopped).not.toHaveBeenCalled();
  });

  it.each([true, false])("verifies the pinned waiting thread's daemon projection (delegated work: %s)", async (delegated) => {
    const env = await setup({ "thread start": [{ stdout: result({ status: "waiting" }), exit: 2 }] });
    const cwd = env.project.workspaceRoot;
    if (delegated) Object.assign(env.projections[0] as object, { subagents: [{ status: "running" }] });
    const onProviderStopped = vi.fn(async () => {});
    const resultValue = await execute(makeContext(env, {
      config: { cwd, provider: "codex", model: "model", enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
      onProviderStopped,
    }));
    expect(resultValue.errorCode).toBe(delegated ? "t3code_stop_unverified" : "t3code_needs_input");
    expect(onProviderStopped).toHaveBeenCalledTimes(delegated ? 0 : 1);
    expect(env.frames.map(frame => frame.tag)).toEqual(["orchestration.getThreadProjection"]);
  });

  it("fails closed when the configured instructions cannot be read", async () => {
    const env = await setup({});
    expect(await execute(makeContext(env, { config: { instructionsFilePath: path.join(env.home, "missing.md") } })))
      .toMatchObject({ errorCode: "t3code_config_invalid", errorMessage: expect.stringContaining("Could not read agent instructions") });
    expect(await env.calls()).toEqual([]);
  });

  it("does not follow a pinned instructions symlink at dispatch", async () => {
    const env = await setup({});
    const cwd = env.project.workspaceRoot;
    const target = path.join(env.home, "instructions.md");
    const link = path.join(env.home, "linked.md");
    await fs.writeFile(target, "operator instructions");
    await fs.symlink(target, link);
    expect(await execute(makeContext(env, { config: {
      cwd, provider: "codex", model: "model", enforcePinnedSession: true, allowedWorkspaceRoots: [cwd],
      instructionsFilePath: link,
    } }))).toMatchObject({ errorCode: "t3code_config_invalid", errorMessage: expect.stringContaining("not a regular file") });
    expect(await env.calls()).toEqual([]);
  });

  it.each([false, true])("uses a private per-run token file and removes it (failed turn: %s)", async (failure) => {
    const env = await setup({
      "thread start": [failure ? { exit: 1, stdout: result({ status: "failed" }) } : { stdout: result({ status: "completed" }) }],
    });
    // A non-directory exercises the fallback without relying on process UID.
    vi.stubEnv("XDG_RUNTIME_DIR", failure ? env.command : env.home);
    const ctx = makeContext(env, {
      authToken: "fixture-per-run-token", context: { paperclipApiBaseUrl: "https://paperclip.example" },
      config: { env: { T3_FAKE_DIR: env.fakeDir, T3_FAKE_CHECK_AUTH: "1" } },
    });
    expect((await execute(ctx)).exitCode).toBe(failure ? 1 : 0);
    const [{ stdin }] = await env.calls();
    expect(stdin).toContain("# Paperclip run context\nPAPERCLIP_API_URL=https://paperclip.example\nPAPERCLIP_COMPANY_ID=company-1\nPAPERCLIP_AGENT_ID=agent-1\nPAPERCLIP_RUN_ID=run-1");
    expect(stdin).not.toContain(ctx.authToken);
    expect(JSON.parse(await fs.readFile(path.join(env.fakeDir, "auth-check.json"), "utf8"))).toEqual({
      tokenMatches: true, tokenMode: 0o600, dirMode: 0o700,
    });
    const tokenPath = stdin!.match(/^PAPERCLIP_API_KEY_FILE=(.+)$/m)![1]!;
    expect(stdin).toContain(`export PAPERCLIP_API_URL=https://paperclip.example PAPERCLIP_RUN_ID=run-1 PAPERCLIP_API_KEY_FILE=${tokenPath}`);
    expect(stdin).toContain('PAPERCLIP_API_KEY="$(cat "$PAPERCLIP_API_KEY_FILE")"');
    expect(stdin).toContain('-H "X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID"');
    expect(stdin).toContain("pins the operator key");
    expect(path.dirname(path.dirname(tokenPath))).toBe(failure ? os.tmpdir() : env.home);
    await expect(fs.stat(tokenPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.dirname(tokenPath))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("atomically refreshes a live run token and stops renewing when authority ends", async () => {
    const env = await setup({ "thread start": [{ waitForSpawn: true, stdout: result({ status: "completed" }) }] });
    const intervalMs = 20;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubEnv("XDG_RUNTIME_DIR", env.home);
    let token: string | null = "initial";
    const refresh = vi.fn(async () => token);
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const run = execute(makeContext(env, { authToken: "initial", authTokenRefresh: { intervalMs, refresh },
      onSpawn: async () => markStarted() }));
    let tokenPath: string | undefined;
    try {
      await started;
      const [authDir] = (await fs.readdir(env.home)).filter(entry => entry.startsWith("paperclip-t3-auth-"));
      tokenPath = path.join(env.home, authDir!, "token");
      const old = await fs.open(tokenPath!, "r");
      try {
        token = "refreshed";
        await vi.advanceTimersByTimeAsync(intervalMs);
        await vi.waitFor(async () => expect(await fs.readFile(tokenPath!, "utf8")).toBe("refreshed"));
        expect(await old.readFile("utf8")).toBe("initial");
        expect((await fs.stat(tokenPath!)).mode & 0o777).toBe(0o600);
      } finally {
        await old.close();
      }
      refresh.mockClear();
      token = null;
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce(), { interval: 1 });
      token = "must not be written";
      await vi.advanceTimersByTimeAsync(intervalMs * 3);
      expect(refresh).toHaveBeenCalledOnce();
      expect(await fs.readFile(tokenPath!, "utf8")).toBe("refreshed");
    } finally {
      vi.useRealTimers();
      await fs.writeFile(path.join(env.fakeDir, "thread-spawned"), "");
      expect((await run).exitCode).toBe(0);
    }
    await expect(fs.stat(path.dirname(tokenPath!))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("starts a new thread when the provider or model changed", async () => {
    const env = await setup({ "thread start": [{ stdout: result({ threadId: "thr-new", status: "completed" }) }] });
    const res = await execute(makeContext(env, {
      config: { provider: "codex", model: "gpt-5.5" },
      runtime: {
        sessionId: null,
        sessionParams: { threadId: "thr-old", cwd: env.workspace, provider: "codex", model: "gpt-5.4" },
        sessionDisplayId: null,
        taskKey: null,
      },
    }));

    expect((await env.calls()).map((call) => call.args.slice(0, 2).join(" "))).toEqual(["thread start"]);
    expect(res.sessionParams).toEqual({ threadId: "thr-new", cwd: env.workspace, provider: "codex", model: "gpt-5.5" });
  });

  it("defaults Astra to high and reuses a legacy thread only at the same effort", async () => {
    const env = await setup({
      "thread start": [{ stdout: result({ status: "completed" }) }],
      "thread send": [{ stdout: result({ status: "completed" }) }],
    });
    const config = { provider: "omp", model: "openai-codex/gpt-6.3-astra" };
    const runtime = {
      sessionId: null, sessionDisplayId: null, taskKey: null,
      sessionParams: { threadId: "thr-old", cwd: env.workspace, ...config, options: { thinking: "medium" } },
    };
    const started = await execute(makeContext(env, { config, runtime }));
    expect(started.sessionParams?.options).toEqual({ thinking: "high" });
    await execute(makeContext(env, { config: { ...config, effort: "medium" }, runtime }));
    const [start, send] = await env.calls();
    expect(start!.args).toContain("thinking=high");
    expect(send!.args.slice(0, 3)).toEqual(["thread", "send", "thr-old"]);
  });

  it("starts a new thread for changed options, then sends without start-only flags", async () => {
    const env = await setup({
      "thread start": [{ stdout: result({ status: "completed" }) }],
      "thread send": [{ stdout: result({ status: "completed" }) }],
    });
    const selection = { provider: "codex", model: "gpt-5.5" };
    const runtime = {
      sessionId: null, sessionDisplayId: null, taskKey: null,
      sessionParams: { threadId: "thr-old", cwd: env.workspace, ...selection, options: { thought_level: "medium" } },
    };
    const config = { ...selection, options: { thought_level: "high", fast: true, "2": false, "10": "ten" } };
    const started = await execute(makeContext(env, { config, runtime }));
    const saved = sessionCodec.deserialize(sessionCodec.serialize(started.sessionParams ?? null));
    expect(saved).toEqual({ threadId: "thr-1", cwd: env.workspace, ...selection, options: config.options });
    await execute(makeContext(env, {
      config: { ...selection, options: { " fast ": " true ", thought_level: " high ", "10": "ten", "2": "false" } },
      runtime: { ...runtime, sessionParams: saved },
    }));
    expect((await env.calls()).map(({ args }) => args)).toEqual([
      ["thread", "start", env.workspace, "-", "--provider", "codex", "--model", "gpt-5.5",
        "--option", "10=ten", "--option", "2=false", "--option", "fast=true", "--option", "thought_level=high",
        "--title", "Paperclip: T3 Agent (run-1)", "--wait", "--json"],
      ["thread", "send", "thr-1", "-", "--wait", "--json"],
    ]);
  });

  it("rejects malformed option maps before invoking the CLI", async () => {
    const env = await setup({});
    for (const options of [null, [], { "": true }, { "a=b": "x" }, { "a b": true }, { "a\u0000": false },
      { a: "" }, { a: " " }, { a: "embedded\0nul" }, { a: 1 }, { a: true, " a ": false }]) {
      expect(await execute(makeContext(env, { config: { provider: "codex", model: "gpt-5.5", options } })))
        .toMatchObject({ errorCode: "t3code_config_invalid", errorMessage: expect.stringContaining("Options must") });
    }
    expect(await execute(makeContext(env, { config: { options: { fast: true } } })))
      .toMatchObject({ errorCode: "t3code_config_invalid", errorMessage: "Options require both provider and model." });
    expect(await env.calls()).toEqual([]);
  });
  it("treats a session without a stored model as the project default", async () => {
    const env = await setup({ "thread start": [{ stdout: result({ threadId: "thr-new", status: "completed" }) }] });
    await execute(makeContext(env, {
      config: { provider: "codex", model: "gpt-5.5" },
      runtime: { sessionId: null, sessionParams: { threadId: "thr-old", cwd: env.workspace }, sessionDisplayId: null, taskKey: null },
    }));

    expect((await env.calls()).map((call) => call.args.slice(0, 2).join(" "))).toEqual(["thread start"]);
  });

  it("resumes when the stored provider and model match", async () => {
    const env = await setup({ "thread send": [{ stdout: result({ threadId: "thr-old", status: "completed" }) }] });
    await execute(makeContext(env, {
      config: { provider: "codex", model: "gpt-5.5", options: {} },
      runtime: {
        sessionId: null,
        sessionParams: { threadId: "thr-old", cwd: env.workspace, provider: "codex", model: "gpt-5.5" },
        sessionDisplayId: null,
        taskKey: null,
      },
    }));

    expect((await env.calls()).map((call) => call.args.slice(0, 2).join(" "))).toEqual(["thread send"]);
  });

  it("starts a new thread when the stored thread belongs to another cwd", async () => {
    const env = await setup({ "thread start": [{ stdout: result({ threadId: "thr-new", status: "completed" }) }] });
    const res = await execute(makeContext(env, {
      runtime: { sessionId: null, sessionParams: { threadId: "thr-old", cwd: "/elsewhere" }, sessionDisplayId: null, taskKey: null },
    }));

    expect((await env.calls()).map((call) => call.args.slice(0, 2).join(" "))).toEqual(["thread start"]);
    expect(res.sessionParams).toEqual({ threadId: "thr-new", cwd: env.workspace });
  });

  it.each(["T3", "M3"])("adds a missing %s Code project and retries the start once", async (brand) => {
    const env = await setup({
      "thread start": [
        { stderr: `No ${brand} Code project matches '/x'. Pass a project id or a path inside a project.\n`, exit: 1 },
        { stdout: result({ status: "completed" }) },
      ],
    });
    const res = await execute(makeContext(env));

    expect((await env.calls()).map((call) => call.args.slice(0, 3))).toEqual([
      ["thread", "start", env.workspace],
      ["project", "add", env.workspace],
      ["thread", "start", env.workspace],
    ]);
    expect(res.exitCode).toBe(0);
  });

  it("reports a failed turn with the thread's error", async () => {
    const env = await setup({
      "thread start": [{ stdout: result({ status: "failed", error: "Provider crashed" }), stderr: "Thread thr-1 stopped with status failed\n", exit: 1 }],
    });
    const onProviderStopped = vi.fn(async () => {});
    const res = await execute(makeContext(env, { onProviderStopped }));

    expect(res).toMatchObject({ exitCode: 1, errorMessage: "Provider crashed", errorCode: null });
    expect(res.sessionParams).toEqual({ threadId: "thr-1", cwd: env.workspace });
    expect(onProviderStopped).toHaveBeenCalledOnce();
  });

  it("fails with the thread id when the agent waits for an answer in T3 Code", async () => {
    const env = await setup({ "thread start": [{ stdout: result({ status: "waiting" }), exit: 2 }] });
    const res = await execute(makeContext(env));

    expect(res).toMatchObject({
      exitCode: 2,
      errorCode: "t3code_needs_input",
      errorMessage: "T3 Code thread thr-1 is waiting for an answer. Open it in T3 Code to respond.",
      sessionParams: { threadId: "thr-1", cwd: env.workspace },
    });
  });

  it("starts a new thread when T3 Code no longer knows the stored thread", async () => {
    const env = await setup({
      "thread send": [{ stderr: "Thread thr-gone was not found.\n", exit: 1 }],
      "thread start": [{ stdout: result({ threadId: "thr-new", status: "completed" }) }],
    });
    const res = await execute(makeContext(env, {
      runtime: { sessionId: null, sessionParams: { threadId: "thr-gone", cwd: "" }, sessionDisplayId: null, taskKey: null },
    }));

    expect((await env.calls()).map((call) => call.args.slice(0, 2).join(" "))).toEqual(["thread send", "thread start"]);
    expect(res).toMatchObject({ exitCode: 0, sessionDisplayId: "thr-new", clearSession: false });
  });

  it("finds a timed-out thread by title and stops it before returning", async () => {
    const env = await setup({
      "thread start": [{ sleep: 10 }],
      "thread list": [{ stdout: `${JSON.stringify([{ threadId: "thr-2", title: "Paperclip: T3 Agent (run-1)" }])}\n` }],
    });
    const onProviderStopped = vi.fn(async () => {});
    const res = await execute(makeContext(env, { config: { timeoutSec: 1, graceSec: 1 }, onProviderStopped }));

    expect((await env.calls()).map((call) =>
      call.args[0] === "auth" ? call.args.slice(0, 3).join(" ") : call.args.slice(0, 2).join(" ")
    )).toEqual([
      "thread start", "thread list", "auth session issue", "auth session revoke",
    ]);
    expect(env.frames[0]).toMatchObject({
      tag: "orchestration.dispatchCommand",
      payload: { type: "thread.stop", threadId: "thr-2" },
    });
    expect(env.authorizations).toEqual(["Bearer tok-secret"]);
    expect(res).toMatchObject({ timedOut: true, errorMessage: "Timed out after 1s", errorCode: null });
    expect(res.sessionParams).toEqual({ threadId: "thr-2", cwd: env.workspace });
    expect(onProviderStopped).toHaveBeenCalledOnce();
  }, 20_000);

  it("keeps the stop unverified when an interrupted start never shows up in the thread list", async () => {
    const env = await setup({
      "thread start": [{ sleep: 10 }],
      "thread list": Array.from({ length: 20 }, () => ({ stdout: "[]\n" })),
    });
    const onProviderStopped = vi.fn(async () => {});
    const res = await execute(makeContext(env, { config: { timeoutSec: 1, graceSec: 1 }, onProviderStopped }));

    expect(res).toMatchObject({ timedOut: true, errorCode: "t3code_stop_unverified" });
    expect(res.errorMessage).toContain("did not list a thread for this run");
    expect((await env.calls()).filter((call) => call.args[0] === "thread" && call.args[1] === "list").length).toBeGreaterThan(1);
    expect(onProviderStopped).not.toHaveBeenCalled();
  }, 30_000);

  it("stops the thread when the run is cancelled", async () => {
    const env = await setup({
      "thread send": [{ sleep: 10 }],
    });
    const onProviderStopped = vi.fn(async () => {});
    const onCancellationReady = vi.fn(async () => {});
    const logs: string[] = [];
    const controller = new AbortController();
    const res = await execute(makeContext(env, {
      runtime: { sessionId: null, sessionParams: { threadId: "thr-old" }, sessionDisplayId: null, taskKey: null },
      signal: controller.signal,
      onCancellationReady,
      onLog: async (_stream, chunk) => { logs.push(chunk); },
      onSpawn: async ({ pid }) => {
        setTimeout(() => { controller.abort(); process.kill(pid, "SIGTERM"); }, 300);
      },
      onProviderStopped,
    }));

    expect(onCancellationReady).toHaveBeenCalledOnce();
    expect((await env.calls()).at(-1)!.args.slice(0, 3)).toEqual(["auth", "session", "revoke"]);
    expect(env.frames[0]).toMatchObject({
      tag: "orchestration.dispatchCommand",
      payload: { type: "thread.stop", threadId: "thr-old" },
    });
    expect(env.authorizations).toEqual(["Bearer tok-secret"]);
    expect(logs.join("")).not.toContain("tok-secret");
    expect(res).toMatchObject({ signal: "SIGTERM", errorCode: "cancelled", errorMessage: "Stopped by the operator" });
    expect(res.resultJson?.executionCancellation).toMatchObject({ state: "acknowledged" });
    expect(onProviderStopped).toHaveBeenCalledOnce();
  }, 20_000);

  it("starts nothing when the run was stopped before setup", async () => {
    const env = await setup({});
    const controller = new AbortController();
    controller.abort();
    const res = await execute(makeContext(env, { signal: controller.signal }));

    expect(res).toMatchObject({
      errorCode: "cancelled",
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    });
    expect(await env.calls()).toEqual([]);
  });

  it("launches no turn when Stop arrives while the invocation is being logged", async () => {
    const env = await setup({ "thread start": [{ stdout: result({ status: "completed" }) }] });
    const controller = new AbortController();
    const res = await execute(makeContext(env, {
      signal: controller.signal,
      onMeta: async () => { controller.abort(); },
    }));

    expect(await env.calls()).toEqual([]);
    expect(res).toMatchObject({ errorCode: "cancelled" });
  });

  it.each(["No running M3 Code server uses /runtime.", "Could not reach the T3 Code server at http://127.0.0.1:3773."])(
    "requires stop verification only for ambiguous launch failures (%s)", async (stderr) => {
      const env = await setup({
        "thread start": [{ stderr, exit: 1 }],
        "thread list": [{ stderr: "Could not query daemon", exit: 1 }],
      });
      const res = await execute(makeContext(env));
      const definite = stderr.startsWith("No running");
      expect((await env.calls()).map(({ args }) => args.slice(0, 2).join(" ")))
        .toEqual(definite ? ["thread start"] : ["thread start", "thread list"]);
      expect(res.errorCode).toBe(definite ? "t3code_server_unavailable" : "t3code_stop_unverified");
      expect(res.exitCode).not.toBe(0);
    },
  );

  it("ends a running project add as soon as Stop arrives", async () => {
    const env = await setup({
      "thread start": [
        { stderr: "No T3 Code project matches '/x'. Pass a project id or a path inside a project.\n", exit: 1 },
        { stdout: result({ status: "completed" }) },
      ],
      "project add": [{ sleep: 20 }],
    });
    const controller = new AbortController();
    const started = Date.now();
    const res = await execute(makeContext(env, {
      signal: controller.signal,
      onLog: async (_stream, chunk) => {
        if (chunk.includes("adding it as a project")) setTimeout(() => controller.abort(), 300);
      },
    }));

    expect(Date.now() - started).toBeLessThan(5_000);
    expect((await env.calls()).map((call) => call.args.slice(0, 2).join(" "))).toEqual(["thread start", "project add"]);
    expect(res).toMatchObject({ errorCode: "cancelled" });
  }, 15_000);

  it("adds no project and starts no thread when Stop arrives before setup", async () => {
    const env = await setup({
      "thread start": [
        { stderr: "No T3 Code project matches '/x'. Pass a project id or a path inside a project.\n", exit: 1 },
        { stdout: result({ status: "completed" }) },
      ],
      "project add": [{ sleep: 0.3 }],
    });
    const controller = new AbortController();
    const res = await execute(makeContext(env, {
      signal: controller.signal,
      onLog: async (_stream, chunk) => { if (chunk.includes("adding it as a project")) controller.abort(); },
    }));

    expect((await env.calls()).map((call) => call.args.slice(0, 2).join(" "))).toEqual(["thread start"]);
    expect(res).toMatchObject({
      errorCode: "cancelled",
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    });
  });

  it("does not start a replacement thread when Stop arrives before the resume retry", async () => {
    const env = await setup({
      "thread send": [{ stderr: "Thread thr-gone was not found.\n", exit: 1, sleep: 0.3 }],
      "thread start": [{ stdout: result({ status: "completed" }) }],
    });
    const controller = new AbortController();
    const res = await execute(makeContext(env, {
      runtime: { sessionId: null, sessionParams: { threadId: "thr-gone" }, sessionDisplayId: null, taskKey: null },
      signal: controller.signal,
      onLog: async (stream, chunk) => {
        if (stream === "stderr" && chunk.includes("Thread thr-gone was not found.")) controller.abort();
      },
    }));

    expect((await env.calls()).filter(call => call.args[0] === "thread").map(call => call.args.slice(0, 3)))
      .toEqual([["thread", "send", "thr-gone"]]);
    expect(env.frames).toContainEqual({ tag: "orchestration.dispatchCommand",
      payload: expect.objectContaining({ type: "thread.stop", threadId: "thr-gone" }) });
    expect(res).toMatchObject({ errorCode: "cancelled" });
  });

  it("bounds a hanging thread stop by the confirmation window", async () => {
    const env = await setup({
      "thread send": [{ sleep: 10 }],
    });
    env.projections.splice(0, env.projections.length, {
      runs: [{ status: "running" }],
      providerTurns: [],
      subagents: [],
    });
    const onProviderStopped = vi.fn(async () => {});
    const started = Date.now();
    const res = await execute(makeContext(env, {
      config: { timeoutSec: 1, graceSec: 1 },
      runtime: { sessionId: null, sessionParams: { threadId: "thr-old" }, sessionDisplayId: null, taskKey: null },
      onProviderStopped,
    }));

    expect(Date.now() - started).toBeLessThan(9_000);
    expect(res).toMatchObject({
      errorCode: "t3code_stop_unverified",
      errorMessage: "Timed out after 1s T3 Code did not confirm within 5s that thread thr-old stopped.",
    });
    expect(onProviderStopped).not.toHaveBeenCalled();
  }, 20_000);

  it("reports an unverified stop when the native auth session cannot be issued", async () => {
    const env = await setup({
      "thread send": [{ sleep: 10 }],
      "auth session issue": [{ stderr: "auth is unavailable\n", exit: 1 }],
    });
    const onProviderStopped = vi.fn(async () => {});
    const res = await execute(makeContext(env, {
      config: { timeoutSec: 1, graceSec: 1 },
      runtime: { sessionId: null, sessionParams: { threadId: "thr-old" }, sessionDisplayId: null, taskKey: null },
      onProviderStopped,
    }));

    expect(res).toMatchObject({
      timedOut: true,
      errorCode: "t3code_stop_unverified",
      errorMessage: "Timed out after 1s Could not confirm that T3 Code thread thr-old stopped: Could not issue a T3 Code auth session for the native stop.",
    });
    expect(onProviderStopped).not.toHaveBeenCalled();
  }, 20_000);

  it("rejects a provider without a model before calling t3", async () => {
    const env = await setup({});
    const res = await execute(makeContext(env, { config: { provider: "codex" } }));

    expect(res).toMatchObject({ exitCode: 1, errorCode: "t3code_config_invalid" });
    expect(await env.calls()).toEqual([]);
  });
});
