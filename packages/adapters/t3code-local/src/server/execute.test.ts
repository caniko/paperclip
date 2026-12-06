import { generateKeyPairSync, verify } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { WebSocketServer } from "ws";
import { execute } from "./execute.js";
import { sessionCodec } from "./index.js";

const FAKE_T3 = `#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const dir = process.env.T3_FAKE_DIR;
const args = process.argv.slice(2);
const stdin = args.includes("-") ? fs.readFileSync(0, "utf8") : null;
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
if (step.stdout) process.stdout.write(step.stdout);
if (step.stderr) process.stderr.write(step.stderr);
if (step.waitForSpawn) {
  const gate = path.join(dir, "thread-spawned");
  const finish = () => {
    if (!fs.existsSync(gate)) return;
    watcher.close();
    fs.writeFileSync(path.join(dir, "prelaunch-revoked"), "");
  };
  const watcher = fs.watch(dir, finish);
  finish();
} else {
  setTimeout(() => process.exit(step.exit || 0), (step.sleep || 0) * 1000);
}
`;

type Step = { stdout?: string; stderr?: string; exit?: number; sleep?: number; waitForSpawn?: boolean };
const readSession = { stdout: `${JSON.stringify({ sessionId: "sess-1", token: "tok-secret" })}\n` };
const admissionKeys = generateKeyPairSync("ed25519", {
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const tempRoots: string[] = [];
const servers: Array<{ ws: WebSocketServer; http: ReturnType<typeof createServer> }> = [];

async function setup(plan: Record<string, Step[]> | ((home: string) => Record<string, Step[]>)) {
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
  const command = path.join(fakeDir, "t3");
  await fs.writeFile(command, FAKE_T3, { mode: 0o755 });
  const { "auth session revoke": revokes = [{}], ...steps } = typeof plan === "function" ? plan(home) : plan;
  await fs.writeFile(path.join(fakeDir, "plan.json"), JSON.stringify({
    "auth session issue": [readSession, readSession, readSession, readSession],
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
    path.join(stateDir, "server-runtime.json"),
    JSON.stringify({ version: 1, pid: process.pid, port, origin: `http://127.0.0.1:${port}` }),
  );

  const projections: unknown[] = [{
    thread: { id: "thr-1", projectId: project.id, worktreePath: null },
    runs: [{ id: "r-1", status: "completed" }], providerTurns: [], subagents: [], providerThreads: [], turnItems: [],
  }];
  const frames: Array<{ tag: string; payload: Record<string, unknown> }> = [];
  const authorizations: Array<string | undefined> = [];
  server.on("connection", (socket, request) => {
    authorizations.push(request.headers.authorization);
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as { _tag: string; id: string; tag: string; payload: Record<string, unknown> };
      frames.push({ tag: frame.tag, payload: frame.payload });
      const value = frame.tag === "orchestration.dispatchCommand"
        ? { sequence: 1 }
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
  return { command, fakeDir, workspace, home, calls, projections, frames, authorizations, lookup, lookupAuth, project, admissionPrivateKeyFile };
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
      env: { T3_FAKE_DIR: env.fakeDir, T3CODE_HOME: env.home, M3CODE_BASE_DIR: "", M3CODE_HOME: "" },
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

async function assertAdmission(
  env: Awaited<ReturnType<typeof setup>>,
  { action, requestId, startedAt, options = [{ id: "thinking", value: "medium" }], launchCount = 1 }: {
    action: "start" | "send";
    requestId?: string;
    startedAt: number;
    options?: Array<{ id: string; value: string | boolean }>;
    launchCount?: number;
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
  expect(verify(null, Buffer.from(`m3-paperclip-launch-v1.${payload}`), admissionKeys.publicKey,
    Buffer.from(signature, "base64url"))).toBe(true);
  const claim = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  expect(claim).toEqual({
    action,
    ...(action === "send" ? { threadId: "thr-1" } : {}),
    projectId: env.project.id,
    projectUpdatedAt: env.project.updatedAt,
    workspaceRoot: env.project.workspaceRoot,
    primary: { providerInstanceId: admittedSelection.provider, model: admittedSelection.model, options },
    requestId: requestId ?? expect.stringMatching(/^[A-Za-z0-9_-]{1,128}$/),
    expiresAt: expect.any(Number),
  });
  const now = Math.floor(Date.now() / 1000);
  expect(claim.expiresAt).toBeGreaterThan(now);
  expect(Number.isInteger(claim.expiresAt)).toBe(true);
  expect(claim.expiresAt).toBeGreaterThanOrEqual(startedAt + 180);
  expect(claim.expiresAt).toBeLessThanOrEqual(now + 180);
}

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

  it("signs a pinned continuation, cleans up after a failed send and stops via the ordinary RPC helpers", async () => {
    const env = await setup({ "thread send": [{ stdout: result({ status: "running" }), exit: 1 }] });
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
      "orchestration.dispatchCommand", "orchestration.getThreadProjection", "orchestration.getThreadProjection",
    ]);
    expect(env.frames[0].payload).toMatchObject({ type: "thread.stop", threadId: "thr-1" });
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

  it("spawns before waiting on final project auth revocation, then awaits its cleanup", async () => {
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
    await expect(fs.stat(path.join(env.fakeDir, "prelaunch-revoked"))).resolves.toBeDefined();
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
    expect((await env.calls()).filter(({ args }) => args[2] === "revoke"))
      .toHaveLength(drift === "cwd" ? 1 : 2);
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

  it("does not discover or stop a pinned thread by title when launch is cancelled without identity", async () => {
    const env = await setup({
      "thread start": [{ sleep: 10 }],
      "thread list": [{ stdout: JSON.stringify([{ threadId: "candidate", title: "Paperclip: T3 Agent (run-1)" }]) }],
    });
    const cwd = env.project.workspaceRoot;
    const controller = new AbortController();
    const onProviderStopped = vi.fn(async () => {});
    const markLaunch = vi.fn(async ({ pid }: { pid: number }) => {
      controller.abort();
      process.kill(pid, "SIGTERM");
    });
    expect(await execute(makeContext(env, {
      config: { cwd, provider: "codex", model: "model", enforcePinnedSession: true, allowedWorkspaceRoots: [cwd] },
      signal: controller.signal, onProviderStopped, onSpawn: markLaunch,
    }))).toMatchObject({ errorCode: "t3code_stop_unverified", sessionId: null,
      errorMessage: expect.stringContaining("no exact launch thread and daemon run ID") });
    expect(markLaunch).toHaveBeenCalledOnce();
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
      onSpawn: async () => { controller.abort(); },
    }));

    expect((await env.calls()).map((call) => call.args.slice(0, 2).join(" "))).toEqual(["thread send"]);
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
