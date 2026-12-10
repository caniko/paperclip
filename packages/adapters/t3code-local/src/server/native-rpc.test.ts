import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { nativeProduct } from "./admission.js";
import { inspectPinnedThread, isNativeThreadStopped, readNativeServerOrigin, resolvePinnedProject, stopNativeThread } from "./native-rpc.js";

const FAKE_T3 = `#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const dir = process.env.T3_FAKE_DIR;
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("canicode 0.1.13\\n");
  process.exit(0);
}
fs.appendFileSync(path.join(dir, "auth-calls.jsonl"), JSON.stringify({ args }) + "\\n");
if (args[0] === "auth" && args[1] === "session" && args[2] === "issue") {
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ sessionId: "sess-1", token: "tok-secret" }, null, 2) + "\\n");
    process.exit(process.env.T3_FAKE_AUTH_EXIT ? Number(process.env.T3_FAKE_AUTH_EXIT) : 0);
  }, Number(process.env.T3_FAKE_ISSUE_DELAY_MS || 0));
  return;
}
const revokeDelay = args[2] === "revoke" ? Number(process.env.T3_FAKE_REVOKE_DELAY_MS || 0) : 0;
setTimeout(() => process.exit(process.env.T3_FAKE_AUTH_EXIT ? Number(process.env.T3_FAKE_AUTH_EXIT) : 0), revokeDelay);
`;

type StopFrame = { tag: string; payload: Record<string, unknown> };

const tempRoots: string[] = [];
const servers: WebSocketServer[] = [];

async function setup(options: {
  commandName?: "m3" | "m3code" | "t3" | "canicode" | "C2.exe";
  authExit?: number;
  runtime?: boolean;
  requireToken?: string;
  useT3Home?: boolean;
  homeOverride?: boolean;
  env?: Record<string, string>;
  stateFile?: (home: string) => string;
  dispatchError?: unknown;
  rejectQueuedCancel?: boolean;
  projectionError?: unknown;
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-t3-native-rpc-"));
  tempRoots.push(root);
  const fakeDir = path.join(root, "fake");
  const home = path.join(root, "home");
  await fs.mkdir(fakeDir);
  await fs.mkdir(home, { recursive: true });
  const command = path.join(fakeDir, options.commandName ?? "t3");
  await fs.writeFile(command, FAKE_T3, { mode: 0o755 });
  const {
    T3CODE_HOME: _inheritedT3Home,
    M3CODE_BASE_DIR: _inheritedM3Base,
    M3CODE_HOME: _inheritedM3Home,
    VITE_DEV_SERVER_URL: _inheritedDevUrl,
    HOME: _inheritedHome,
    ...inheritedEnv
  } = process.env;

  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  servers.push(server);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const port = (server.address() as AddressInfo).port;
  if (options.runtime !== false) {
    const statePath = options.stateFile?.(home) ?? path.join(home, "userdata", "server-runtime.json");
    await fs.mkdir(path.dirname(statePath), { recursive: true });
    await fs.writeFile(
      statePath,
      JSON.stringify({ version: 1, startedAt: "2026-12-01T00:00:00Z", pid: process.pid, port, origin: `http://127.0.0.1:${port}` }),
    );
  }

  const frames: StopFrame[] = [];
  const authorizations: Array<string | undefined> = [];
  return {
    command,
    home,
    env: {
      ...inheritedEnv,
      M3CODE_BASE_DIR: "",
      M3CODE_HOME: "",
      ...(options.useT3Home === false ? {} : { T3CODE_HOME: home }),
      ...(options.homeOverride ? { HOME: home } : {}),
      T3_FAKE_DIR: fakeDir,
      ...(options.authExit ? { T3_FAKE_AUTH_EXIT: String(options.authExit) } : {}),
      ...options.env,
    } as Record<string, string>,
    frames,
    authorizations,
    authCalls: async () =>
      (await fs.readFile(path.join(fakeDir, "auth-calls.jsonl"), "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { args: string[] }),
    serve(projections: unknown[]) {
      server.on("connection", (socket, request) => {
        authorizations.push(request.headers.authorization);
        if (options.requireToken && request.headers.authorization !== `Bearer ${options.requireToken}`) {
          socket.close(1008);
          return;
        }
        socket.on("message", (data) => {
          const request = JSON.parse(data.toString()) as StopFrame & { _tag: string; id: string };
          frames.push({ tag: request.tag, payload: request.payload });
          const failure = request.tag === "orchestration.dispatchCommand"
            ? options.rejectQueuedCancel && request.payload.type === "queued-run.cancel"
              ? { message: "run already promoted" } : options.dispatchError
            : request.tag === "orchestration.getThreadProjection"
              ? options.projectionError
              : undefined;
          if (failure !== undefined) {
            socket.send(JSON.stringify({
              _tag: "Exit",
              requestId: request.id,
              exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: failure }] },
            }));
            return;
          }
          const value = request.tag === "orchestration.dispatchCommand"
            ? { sequence: 1 }
            : (projections.length > 1 ? projections.shift() : projections[0]) ?? { runs: [], providerTurns: [], subagents: [] };
          socket.send(JSON.stringify({
            _tag: "Exit",
            requestId: request.id,
            exit: { _tag: "Success", value },
          }));
        });
      });
    },
  };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    for (const client of server.clients) client.terminate();
    server.close(() => resolve());
  })));
  await Promise.all(tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

const active = { runs: [{ status: "running" }], providerTurns: [{ status: "running" }], subagents: [] };
const stopped = {
  runs: [{ status: "interrupted" }],
  providerTurns: [{ status: "interrupted" }],
  subagents: [{ status: "cancelled" }],
};

describe("native T3 RPC stop", () => {
  it("dispatches thread.stop and polls the projection until it is idle", async () => {
    const env = await setup();
    env.serve([active, stopped]);
    const error = await stopNativeThread({
      runId: "run-1",
      command: env.command,
      cwd: os.tmpdir(),
      env: env.env,
      threadId: "thr-1",
      deadline: Date.now() + 3_000,
      pollMs: 10,
    });

    expect(error).toBeNull();
    expect(env.authorizations).toEqual(["Bearer tok-secret"]);
    expect(env.frames.map((frame) => frame.tag)).toEqual([
      "orchestration.dispatchCommand",
      "orchestration.getThreadProjection",
      "orchestration.getThreadProjection",
    ]);
    expect(env.frames[0]!.payload).toMatchObject({
      type: "thread.stop",
      threadId: "thr-1",
      reason: "Paperclip stopped this run.",
    });
    expect(env.frames[0]!.payload.commandId).toEqual(expect.any(String));
    expect(env.frames[1]!.payload).toEqual({ threadId: "thr-1" });

    const calls = await env.authCalls();
    expect(calls.map((call) => call.args.slice(0, 3))).toEqual([
      ["auth", "session", "issue"],
      ["auth", "session", "revoke"],
    ]);
    expect(calls[0]!.args).toEqual(expect.arrayContaining([
      "--scope", "orchestration:read", "--scope", "orchestration:operate", "--json",
    ]));
    expect(calls[1]!.args).toEqual(["auth", "session", "revoke", "sess-1"]);
    expect(calls.flatMap((call) => call.args).join(" ")).not.toContain("tok-secret");
    expect(JSON.stringify(env.frames)).not.toContain("tok-secret");
  });

  it("reads the default ~/.t3 state directory when HOME is inherited", async () => {
    const env = await setup({
      useT3Home: false,
      stateFile: (home) => path.join(home, ".t3", "userdata", "server-runtime.json"),
    });
    vi.stubEnv("HOME", env.home);
    vi.stubEnv("T3CODE_HOME", "");
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    env.serve([stopped]);

    const error = await stopNativeThread({
      runId: "run-1",
      command: env.command,
      cwd: os.tmpdir(),
      env: env.env,
      threadId: "thr-1",
      deadline: Date.now() + 2_000,
      pollMs: 10,
    });

    expect(error).toBeNull();
    expect(env.authorizations).toEqual(["Bearer tok-secret"]);
  });

  it("reads ~/.t3 under an adapter HOME override", async () => {
    const env = await setup({
      useT3Home: false,
      homeOverride: true,
      stateFile: (home) => path.join(home, ".t3", "userdata", "server-runtime.json"),
    });
    vi.stubEnv("T3CODE_HOME", "");
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    env.serve([stopped]);

    const error = await stopNativeThread({
      runId: "run-1",
      command: env.command,
      cwd: os.tmpdir(),
      env: env.env,
      threadId: "thr-1",
      deadline: Date.now() + 2_000,
      pollMs: 10,
    });

    expect(error).toBeNull();
    expect(env.authorizations).toEqual(["Bearer tok-secret"]);
  });

  it("expands a tilde T3CODE_HOME against the adapter HOME", async () => {
    const env = await setup({
      homeOverride: true,
      env: { T3CODE_HOME: "~/t3-base" },
      stateFile: (home) => path.join(home, "t3-base", "userdata", "server-runtime.json"),
    });
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    env.serve([stopped]);

    const error = await stopNativeThread({
      runId: "run-1",
      command: env.command,
      cwd: os.tmpdir(),
      env: env.env,
      threadId: "thr-1",
      deadline: Date.now() + 2_000,
      pollMs: 10,
    });

    expect(error).toBeNull();
    expect(env.authorizations).toEqual(["Bearer tok-secret"]);
  });

  it.each([
    ["M3CODE_BASE_DIR overrides both homes", "m3", "runtime/userdata", { M3CODE_BASE_DIR: "$HOME/runtime", T3CODE_HOME: "$HOME/ignored/m3code-native", M3CODE_HOME: "$HOME/also-ignored/m3" }],
    ["M3CODE_HOME overrides T3CODE_HOME and XDG", "m3", "runtime/userdata", { T3CODE_HOME: "$HOME/ignored/m3code-native", M3CODE_HOME: "$HOME/runtime/m3/./" }],
    ["plain T3 ignores M3 homes", "t3", "runtime/userdata", { T3CODE_HOME: "~/runtime", M3CODE_HOME: "~/ignored" }],
    ["m3code uses M3CODE_HOME", "m3code", "runtime/userdata", { M3CODE_HOME: "$HOME/runtime/m3" }],
    ["M3 accepts T3CODE_HOME named m3code-native", "m3", "other/m3code-native/userdata", { T3CODE_HOME: "$HOME/other/m3code-native" }],
    ["M3 ignores an unrelated T3CODE_HOME and falls back to XDG", "m3", "data/m3code-native/userdata", { T3CODE_HOME: "/some/other/t3code-native" }],
    ["M3 uses the XDG default with no explicit home", "m3", "data/m3code-native/userdata", { T3CODE_HOME: "" }],
    ["M3 ignores relative and tilde overrides and uses adapter HOME", "m3", ".local/share/m3code-native/userdata",
      { M3CODE_BASE_DIR: "relative", M3CODE_HOME: "~/ignored/m3", T3CODE_HOME: "~/ignored/m3code-native", XDG_DATA_HOME: "~/data" }],
    ["plain T3 uses its explicit home instead of XDG", "t3", "runtime/userdata", { T3CODE_HOME: "~/runtime" }],
    ["plain T3 uses the dev fallback without an explicit home", "t3", ".t3/dev", { T3CODE_HOME: "" }],
  ] as const)("discovers the runtime when %s", async (_label, commandName, stateDir, envKeys) => {
    const env = await setup({
      commandName,
      homeOverride: true,
      env: { VITE_DEV_SERVER_URL: "http://localhost:5173" },
      stateFile: (home) => path.join(home, stateDir, "server-runtime.json"),
    });
    Object.assign(env.env, { XDG_DATA_HOME: path.join(env.home, "data") },
      Object.fromEntries(Object.entries(envKeys).map(([key, value]) => [key, value.replace("$HOME", env.home)])));
    env.serve([stopped]);
    expect(await stopNativeThread({
      runId: "run-1", command: env.command, cwd: env.home, env: env.env,
      threadId: "thr-1", deadline: Date.now() + 2_000, pollMs: 10,
    })).toBeNull();
    expect(env.authorizations).toEqual(["Bearer tok-secret"]);
  });

  it.each([
    ["runtime", "userdata", { CANICODE_HOME: "~/runtime" }, "canicode"],
    [".canicode-v2", "dev", { CANICODE_HOME: "", XDG_DATA_HOME: "data" }, "C2.exe"],
    [".canicode-v2", "userdata", { CANICODE_HOME: "", VITE_DEV_SERVER_URL: "" }, "canicode"],
    [".", "userdata", { CANICODE_HOME: "~" }, "canicode"],
  ] as const)("reads Canicode runtime under %s/%s", async (base, stateDir, overrides, commandName) => {
    const env = await setup({
      commandName, homeOverride: true, useT3Home: false,
      env: { T3CODE_HOME: "", XDG_DATA_HOME: "", VITE_DEV_SERVER_URL: "http://localhost:5173", ...overrides },
      stateFile: (home) => path.join(home, base, stateDir, "server-runtime.json"),
    });
    const ctx = { runId: "paperclip-run", command: env.command, cwd: env.home, env: env.env };
    expect(await readNativeServerOrigin(ctx)).toBeNull();
    const file = path.join(env.home, base, stateDir, "server.json");
    const otherDir = stateDir === "dev" ? "userdata" : "dev";
    await fs.mkdir(path.join(env.home, base, otherDir), { recursive: true });
    await fs.writeFile(path.join(env.home, base, otherDir, "server.json"), JSON.stringify({
      origin: "http://127.0.0.1:7777", version: 1, port: 7777, pid: process.pid, startedAt: "2026-12-01T00:00:00Z",
    }));
    expect(await readNativeServerOrigin(ctx)).toBeNull();
    const origin = "http://127.0.0.1:3794";
    const valid = { origin, version: 1, port: 3794, pid: process.pid, startedAt: "2026-12-01T00:00:00Z" };
    for (const state of [
      { ...valid, pid: undefined }, { ...valid, pid: 0 }, { ...valid, pid: -1 }, { ...valid, pid: 2147483647 },
      { ...valid, origin: "http://192.0.2.1:3794" }, { ...valid, version: "" },
      { ...valid, port: 3795 }, { ...valid, port: 65536 }, { ...valid, port: 3794.5 }, { ...valid, startedAt: "" },
      { ...valid, ownerId: 42 }, { ...valid, host: 123 }, { ...valid, privateNetworkOnly: "false" },
      { ...valid, edgeUrl: true }, { ...valid, wgInterface: null }, { ...valid, tlsEnabled: "false" },
      { ...valid, devUrl: 1 }, { ...valid, serviceManaged: 1 }, { ...valid, serverVersion: {} },
      { ...valid, managedPolicy: [] }, { ...valid, managedPolicy: { source: "policy", organization: "atlas", fingerprint: false } },
    ]) {
      await fs.writeFile(file, JSON.stringify(state));
      expect(await readNativeServerOrigin(ctx)).toBeNull();
    }
    for (const version of [1, "canicode-version"]) {
      await fs.writeFile(file, JSON.stringify({ ...valid, version, host: "localhost", tlsEnabled: false,
        managedPolicy: version === 1 ? null : { source: "policy", organization: "atlas", fingerprint: "key" } }));
      expect(await readNativeServerOrigin(ctx)).toBe(origin);
    }
  });

  it.each([
    ["0.1.13", ".canicode-v2"],
    ["0.1.13-nightly.20261210", ".canicode-v2-nightly"],
    ["0.1.13-preview.42", ".canicode-v2-preview"],
    ["0.1.13-pr.42", ".canicode-v2-preview"],
  ])("reads implicit Canicode home for launcher version %s", async (version, base) => {
    const env = await setup({ commandName: "canicode", homeOverride: true, useT3Home: false,
      env: { CANICODE_HOME: "", M3CODE_BASE_DIR: "", M3CODE_HOME: "", T3CODE_HOME: "", VITE_DEV_SERVER_URL: "" },
      stateFile: home => path.join(home, base, "userdata", "server.json") });
    await fs.writeFile(path.join(path.dirname(env.command), "package.json"), JSON.stringify({ name: "@canicode/cli", version }));
    const executable = path.join(env.home, "c2");
    await fs.symlink(env.command, executable);
    const state = JSON.parse(await fs.readFile(path.join(env.home, base, "userdata", "server.json"), "utf8"));
    expect(await readNativeServerOrigin({ runId: "run", command: "c2", executable, cwd: env.home, env: env.env })).toBe(state.origin);
  });

  it("uses the built version of a standalone Canicode launcher", async () => {
    const env = await setup({ commandName: "canicode", homeOverride: true, useT3Home: false,
      env: { CANICODE_HOME: "", T3CODE_HOME: "", VITE_DEV_SERVER_URL: "" },
      stateFile: home => path.join(home, ".canicode-v2-nightly", "userdata", "server.json") });
    await fs.writeFile(env.command, "#!/usr/bin/env node\nconsole.log('canicode 0.1.13-nightly.20261210');\n");
    const state = JSON.parse(await fs.readFile(path.join(env.home, ".canicode-v2-nightly", "userdata", "server.json"), "utf8"));
    expect(await readNativeServerOrigin({ runId: "run", command: env.command, cwd: env.home, env: env.env })).toBe(state.origin);
  });

  it("fails closed when the implicit Canicode launcher channel cannot be determined", async () => {
    const env = await setup({ commandName: "canicode", homeOverride: true, useT3Home: false,
      env: { CANICODE_HOME: "", T3CODE_HOME: "", VITE_DEV_SERVER_URL: "" },
      stateFile: home => path.join(home, ".canicode-v2", "userdata", "server.json") });
    await fs.writeFile(env.command, "#!/usr/bin/env node\nprocess.exit(1);\n");
    expect(await readNativeServerOrigin({ runId: "run", command: env.command, cwd: env.home, env: env.env })).toBeNull();
    for (const badVersion of ["not-a-version", "01.2.3", "0.1.0-01"]) {
      await fs.writeFile(env.command, `#!/usr/bin/env node\nconsole.log(${JSON.stringify(badVersion)});\n`);
      expect(await readNativeServerOrigin({ runId: "run", command: env.command, cwd: env.home, env: env.env })).toBeNull();
    }
    await fs.writeFile(path.join(path.dirname(env.command), "package.json"), JSON.stringify({
      name: "@canicode/cli",
      version: "invalid 1.2.3",
    }));
    expect(await readNativeServerOrigin({ runId: "run", command: env.command, cwd: env.home, env: env.env })).toBeNull();
  });

  it.each(["EPERM", "ESRCH"])("handles signal-zero %s when reading Canicode runtime state", async code => {
    const env = await setup({ commandName: "canicode", env: { T3CODE_HOME: "" },
      stateFile: home => path.join(home, "userdata", "server.json") });
    env.env.CANICODE_HOME = env.home;
    const kill = vi.spyOn(process, "kill").mockImplementationOnce(() => {
      throw Object.assign(new Error(code), { code });
    });
    try {
      const origin = await readNativeServerOrigin({ runId: "run", command: env.command, cwd: env.home, env: env.env });
      expect(kill).toHaveBeenCalledWith(process.pid, 0);
      if (code === "EPERM") expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      else expect(origin).toBeNull();
    } finally {
      kill.mockRestore();
    }
  });

  it.each([
    ["C2.cmd", { T3CODE_HOME: "/legacy" }, undefined],
    ["/opt/Canicode.EXE", { M3CODE_HOME: "/legacy" }, undefined],
    ["m3code", { CANICODE_HOME: "/canicode" }, undefined],
    ["m3", {}, "canicode"],
  ] as const)("rejects contradictory product configuration for %s", (command, env, product) => {
    expect(() => nativeProduct(command, env, product)).toThrow(/contradict/i);
  });

  it.each([
    ["", "/.local/share/m3code-native/userdata/server-runtime.json"],
    [undefined, `${os.homedir()}/.local/share/m3code-native/userdata/server-runtime.json`],
  ])("matches the M3 XDG fallback with HOME=%s", async (home, stateFile) => {
    const env = await setup({ commandName: "m3", runtime: false, useT3Home: false,
      env: { T3CODE_HOME: "", XDG_DATA_HOME: "", ...(home === undefined ? {} : { HOME: home }) } });
    const read = vi.spyOn(fs, "readFile").mockRejectedValueOnce(new Error("fixture has no runtime"));
    try {
      await inspectPinnedThread({ runId: "paperclip-run", command: env.command, cwd: env.home, env: env.env }, "thr-1", "run-1");
      expect(read).toHaveBeenCalledWith(stateFile, "utf8");
    } finally {
      read.mockRestore();
    }
  });

  it.each([
    [[{ id: "different-run", status: "completed" }], "projection_mismatch"],
    [[{ id: "known-run", status: "queued" }], "active_work"],
    [[{ id: "known-run", status: "completed" }], null],
  ] as const)("requires terminal evidence for the exact daemon run (%j)", async (runs, stopFailureReason) => {
    const env = await setup();
    env.serve([{ ...stopped, runs, thread: { id: "thr-1" }, providerThreads: [], turnItems: [] }]);
    expect(await inspectPinnedThread({
      runId: "paperclip-run", command: env.command, cwd: env.home, env: env.env,
    }, "thr-1", "known-run")).toEqual({ stopped: stopFailureReason === null, stopFailureReason, launchVerified: true });
    expect(env.frames.map(({ tag }) => tag)).toEqual(["orchestration.getThreadProjection"]);
  });

  it("cannot prove a pinned stop without the daemon run ID, even on an idle thread", async () => {
    const env = await setup();
    env.serve([{ ...stopped, runs: [], thread: { id: "thr-1" }, providerThreads: [], turnItems: [] }]);
    const ctx = { runId: "paperclip-run", command: env.command, cwd: env.home, env: env.env };
    expect(await inspectPinnedThread(ctx, "thr-1")).toBeNull();
    expect(await stopNativeThread({ ...ctx, pinned: true, threadId: "thr-1", deadline: Date.now() + 2_000 }))
      .toContain("no exact daemon run ID");
    expect(env.frames).toEqual([]);
    expect(await env.authCalls()).toEqual([]);
  });

  it.each(["m3", "C2.exe"] as const)("does not mutate %s when the receipt belongs to a different run", async commandName => {
    const canicode = commandName === "C2.exe";
    const env = await setup({ commandName, stateFile: home => path.join(home, "userdata", canicode ? "server.json" : "server-runtime.json"),
      env: canicode ? { T3CODE_HOME: "" } : {} });
    if (canicode) env.env.CANICODE_HOME = env.home;
    else env.env.M3CODE_BASE_DIR = env.home;
    env.serve([canicode ? { threadExists: true, admittedRunPresent: false } : {
      ...stopped, thread: { id: "thr-1" }, runs: [{ id: "other", status: "running" }],
    }]);
    expect(await stopNativeThread({ runId: "run", command: env.command, cwd: env.home, env: env.env,
      pinned: true, threadId: "thr-1", daemonRunId: "exact", deadline: Date.now() + 2_000 })).toContain("projection_mismatch");
    expect(env.frames.map(frame => frame.tag)).toEqual([
      canicode ? "orchestration.getPaperclipRunDrainState" : "orchestration.getThreadProjection",
    ]);
  });

  it.each(["promoted", "completed-undrained", "drained", "missing"] as const)("rechecks the admitted run when queued cancellation is rejected (%s)", async state => {
    const env = await setup({ commandName: "canicode", stateFile: home => path.join(home, "userdata", "server.json"),
      env: { T3CODE_HOME: "" }, rejectQueuedCancel: true });
    env.env.CANICODE_HOME = env.home;
    const queued = { threadExists: true, admittedRunPresent: true, admittedRunStatus: "queued", admittedRunQueueHeld: true, drained: false };
    const drained = { ...queued, admittedRunStatus: "interrupted", admittedRunQueueHeld: false, drained: true };
    env.serve([queued, state === "drained" ? drained : { ...queued, admittedRunPresent: state !== "missing",
      admittedRunStatus: state === "completed-undrained" ? "completed" : "running", admittedRunQueueHeld: false }, drained]);
    const result = await stopNativeThread({ runId: "run", command: env.command, cwd: env.home, env: env.env,
      pinned: true, threadId: "thr-1", daemonRunId: "exact", deadline: Date.now() + 2_000, pollMs: 10 });
    if (state === "missing") expect(result).toContain("projection_mismatch");
    else expect(result).toBeNull();
    const drain = "orchestration.getPaperclipRunDrainState";
    const dispatch = "orchestration.dispatchCommand";
    const mustStop = state === "promoted" || state === "completed-undrained";
    expect(env.frames.map(frame => frame.tag)).toEqual([drain, dispatch, drain, ...(mustStop ? [dispatch, drain] : [])]);
    expect(env.frames[1]?.payload).toMatchObject({ type: "queued-run.cancel", runId: "exact" });
    if (mustStop) expect(env.frames[3]?.payload).toMatchObject({ type: "thread.stop", expectedRunId: "exact" });
  });

  it.each([["m3", true], ["m3", false], ["C2.exe", true], ["C2.exe", false]] as const)(
    "cancels the exact queued %s admission even when queueHeld is %s", async (commandName, queueHeld) => {
      const canicode = commandName === "C2.exe";
      const env = await setup({ commandName, stateFile: home => path.join(home, "userdata", canicode ? "server.json" : "server-runtime.json"),
        env: canicode ? { T3CODE_HOME: "" } : {} });
      if (canicode) env.env.CANICODE_HOME = env.home;
      else env.env.M3CODE_BASE_DIR = env.home;
      env.serve(["queued", "cancelled"].map(status => canicode ? {
        threadExists: true, admittedRunPresent: true, admittedRunStatus: status,
        admittedRunQueueHeld: queueHeld, drained: status === "cancelled",
      } : {
        ...stopped, thread: { id: "thr-1" }, providerThreads: [], turnItems: [],
        runs: [{ id: "exact", status, queueHeld }, { id: "other", status: "completed" }],
      }));
      expect(await stopNativeThread({ runId: "run", command: env.command, cwd: env.home, env: env.env,
        pinned: true, threadId: "thr-1", daemonRunId: "exact", deadline: Date.now() + 2_000 })).toBeNull();
      expect(env.frames.filter(frame => frame.tag === "orchestration.dispatchCommand")).toEqual([{
        tag: "orchestration.dispatchCommand",
        payload: { type: "queued-run.cancel", commandId: expect.any(String), threadId: "thr-1", runId: "exact" },
      }]);
      expect(env.frames.at(-1)?.tag).toBe(canicode ? "orchestration.getPaperclipRunDrainState" : "orchestration.getThreadProjection");
    },
  );

  it.each(["https://example.invalid:443", "ftp://127.0.0.1:8080", "http://localhost@example.invalid",
    "http://127.0.0.1:65536", "http://127.0.0.1/other"])("rejects runtime origin %s before issuing any RPC credentials", async (origin) => {
    const env = await setup();
    await fs.writeFile(path.join(env.home, "userdata", "server-runtime.json"), JSON.stringify({ origin, pid: process.pid }));
    const ctx = { runId: "paperclip-run", command: env.command, cwd: env.home, env: env.env };
    expect(await resolvePinnedProject(ctx, [env.home])).toBeNull();
    expect(await inspectPinnedThread(ctx, "thr-1", "run-1")).toBeNull();
    expect(await stopNativeThread({ ...ctx, pinned: true, threadId: "thr-1", daemonRunId: "run-1",
      deadline: Date.now() + 2_000 })).toContain("Could not find the running T3 Code server");
    expect(await env.authCalls()).toEqual([]);
    expect(env.authorizations).toEqual([]);
  });

  it.each(["method not found", "resource not found", "Thread thr-1 was not found."])(
    "does not treat %s as a confirmed stop",
    async (message) => {
      const env = await setup({ dispatchError: { message } });
      env.serve([stopped]);

      const error = await stopNativeThread({
        runId: "run-1",
        command: env.command,
        cwd: os.tmpdir(),
        env: env.env,
        threadId: "thr-1",
        deadline: Date.now() + 2_000,
        pollMs: 10,
      });

      expect(error).not.toBeNull();
      expect(error).toContain(message);
      expect((await env.authCalls()).at(-1)!.args).toEqual(["auth", "session", "revoke", "sess-1"]);
    },
  );

  it("does not confirm a stop when the projection request fails", async () => {
    const env = await setup({ projectionError: { message: "resource not found" } });
    env.serve([stopped]);

    const error = await stopNativeThread({
      runId: "run-1",
      command: env.command,
      cwd: os.tmpdir(),
      env: env.env,
      threadId: "thr-1",
      deadline: Date.now() + 300,
      pollMs: 20,
    });

    expect(error).toContain("did not confirm within");
    expect(env.frames[0]!.tag).toBe("orchestration.dispatchCommand");
    expect(env.frames.some((frame) => frame.tag === "orchestration.getThreadProjection")).toBe(true);
    // Revocation continues after the stop window closes.
    await vi.waitFor(async () =>
      expect((await env.authCalls()).at(-1)!.args).toEqual(["auth", "session", "revoke", "sess-1"]));
  });

  it("keeps the stop unverified while the projection still has an active run", async () => {
    // A slow revocation must not hold the reported stop past its deadline.
    const env = await setup({ env: { T3_FAKE_REVOKE_DELAY_MS: "1500" } });
    env.serve([active]);
    const deadline = Date.now() + 300;
    const error = await stopNativeThread({
      runId: "run-1",
      command: env.command,
      cwd: os.tmpdir(),
      env: env.env,
      threadId: "thr-1",
      deadline,
      pollMs: 20,
    });

    expect(error).toContain("T3 Code did not confirm within 1s that thread thr-1 stopped.");
    // Session revocation must not extend the stop window it reports on.
    expect(Date.now() - deadline).toBeLessThan(250);
    expect(env.frames[0]!.tag).toBe("orchestration.dispatchCommand");
    await vi.waitFor(async () =>
      expect((await env.authCalls()).at(-1)!.args).toEqual(["auth", "session", "revoke", "sess-1"]));
  });

  it("waits for a delayed background interruption before confirming the stop", async () => {
    const env = await setup();
    const interruptedRunWithBackgroundWork = {
      runs: [{ status: "interrupted" }],
      providerTurns: [{ status: "interrupted" }],
      subagents: [],
      providerThreads: [{ status: "active", pendingBackgroundTasks: [{ taskId: "task-1", kind: "command" }] }],
      turnItems: [{ type: "command_execution", status: "running" }],
    };
    const drained = {
      runs: [{ status: "interrupted" }],
      providerTurns: [{ status: "interrupted" }],
      subagents: [],
      providerThreads: [{ status: "idle", pendingBackgroundTasks: [] }],
      turnItems: [{ type: "command_execution", status: "interrupted" }],
    };
    env.serve([interruptedRunWithBackgroundWork, interruptedRunWithBackgroundWork, drained]);

    const error = await stopNativeThread({
      runId: "run-1",
      command: env.command,
      cwd: os.tmpdir(),
      env: env.env,
      threadId: "thr-1",
      deadline: Date.now() + 2_000,
      pollMs: 20,
    });

    expect(error).toBeNull();
    // One projection showed the terminal run with live background work; the stop
    // is only confirmed after a later projection drains it.
    const reads = env.frames.filter((frame) => frame.tag === "orchestration.getThreadProjection");
    expect(reads.length).toBeGreaterThanOrEqual(3);
  });

  it("keeps the stop unverified when a background interruption fails", async () => {
    const env = await setup();
    env.serve([{
      runs: [{ status: "interrupted" }],
      providerTurns: [{ status: "interrupted" }],
      subagents: [],
      providerThreads: [{ status: "active", pendingBackgroundTasks: [{ taskId: "task-1", kind: "command" }] }],
      turnItems: [{ type: "command_execution", status: "running" }],
    }]);

    const error = await stopNativeThread({
      runId: "run-1",
      command: env.command,
      cwd: os.tmpdir(),
      env: env.env,
      threadId: "thr-1",
      deadline: Date.now() + 400,
      pollMs: 20,
    });

    expect(error).toContain("T3 Code did not confirm within 1s that thread thr-1 stopped.");
    expect(env.frames.some((frame) => frame.tag === "orchestration.getThreadProjection")).toBe(true);
  });

  it("stops waiting for a slow auth helper at the deadline and revokes the late session", async () => {
    const env = await setup({ env: { T3_FAKE_ISSUE_DELAY_MS: "700" } });
    env.serve([stopped]);
    const deadline = Date.now() + 300;
    const error = await stopNativeThread({
      runId: "run-1",
      command: env.command,
      cwd: os.tmpdir(),
      env: env.env,
      threadId: "thr-1",
      deadline,
      pollMs: 20,
    });

    expect(error).toContain("did not confirm within");
    expect(Date.now() - deadline).toBeLessThan(250);
    expect(env.frames).toEqual([]);
    await vi.waitFor(async () =>
      expect((await env.authCalls()).at(-1)!.args).toEqual(["auth", "session", "revoke", "sess-1"]), { timeout: 3000 });
  });

  it("does not connect when it cannot issue an auth session", async () => {
    const env = await setup({ authExit: 1 });
    env.serve([stopped]);
    const error = await stopNativeThread({
      runId: "run-1",
      command: env.command,
      cwd: os.tmpdir(),
      env: env.env,
      threadId: "thr-1",
      deadline: Date.now() + 2_000,
      pollMs: 10,
    });

    expect(error).toContain("Could not confirm that T3 Code thread thr-1 stopped");
    expect(env.authorizations).toEqual([]);
    expect(env.frames).toEqual([]);
  });

  it("reports an unverified stop when the server rejects the bearer session", async () => {
    const env = await setup({ requireToken: "a-different-token" });
    env.serve([stopped]);
    const error = await stopNativeThread({
      runId: "run-1",
      command: env.command,
      cwd: os.tmpdir(),
      env: env.env,
      threadId: "thr-1",
      deadline: Date.now() + 2_000,
      pollMs: 10,
    });

    expect(error).toMatch(/^Could not (stop|confirm) T3 Code thread thr-1/);
    expect(error).not.toContain("tok-secret");
    expect(env.authorizations).toEqual(["Bearer tok-secret"]);
    expect((await env.authCalls()).at(-1)!.args).toEqual(["auth", "session", "revoke", "sess-1"]);
  });

  it("does not connect without a running server runtime state", async () => {
    const env = await setup({ runtime: false });
    env.serve([stopped]);
    const error = await stopNativeThread({
      runId: "run-1",
      command: env.command,
      cwd: os.tmpdir(),
      env: env.env,
      threadId: "thr-1",
      deadline: Date.now() + 2_000,
      pollMs: 10,
    });

    expect(error).toContain("Could not find the running T3 Code server");
    expect(env.authorizations).toEqual([]);
    expect(await env.authCalls()).toEqual([]);
  });
});

describe("native thread projection state", () => {
  it("confirms only known inactive statuses and fails closed on unknown strings", () => {
    expect(isNativeThreadStopped(stopped)).toBe(true);
    for (const status of ["queued", "completed", "interrupted", "failed", "cancelled", "rolled_back"]) {
      expect(isNativeThreadStopped({ runs: [{ status }], providerTurns: [], subagents: [] })).toBe(true);
    }
    for (const status of ["completed", "interrupted", "failed", "cancelled"]) {
      expect(isNativeThreadStopped({ runs: [], providerTurns: [{ status }], subagents: [] })).toBe(true);
    }
    for (const status of ["idle", "completed", "failed", "cancelled", "interrupted"]) {
      expect(isNativeThreadStopped({ runs: [], providerTurns: [], subagents: [{ status }] })).toBe(true);
    }

    expect(isNativeThreadStopped({ runs: [{ status: "waiting" }], providerTurns: [], subagents: [] })).toBe(false);
    expect(isNativeThreadStopped(active)).toBe(false);
    expect(isNativeThreadStopped({ runs: [], providerTurns: [{ status: "running" }], subagents: [] })).toBe(false);
    expect(isNativeThreadStopped({ runs: [], providerTurns: [], subagents: [{ status: "waiting" }] })).toBe(false);

    expect(isNativeThreadStopped({ runs: [{ status: "new_unknown_state" }], providerTurns: [], subagents: [] })).toBe(false);
    expect(isNativeThreadStopped({ runs: [], providerTurns: [{ status: "new_unknown_state" }], subagents: [] })).toBe(false);
    expect(isNativeThreadStopped({ runs: [], providerTurns: [], subagents: [{ status: "new_unknown_state" }] })).toBe(false);
    expect(isNativeThreadStopped(null)).toBe(false);
    expect(isNativeThreadStopped({})).toBe(false);
    expect(isNativeThreadStopped({ runs: [{}], providerTurns: [], subagents: [] })).toBe(false);
  });

  it("holds the stop while background work drains and fails closed when it does not", () => {
    const settled = { runs: [{ status: "interrupted" }], providerTurns: [], subagents: [] };
    const pendingTask = { taskId: "task-1", kind: "command", description: "npm test" };

    // A terminal run can still own a pending background task on its provider thread.
    expect(isNativeThreadStopped({
      ...settled,
      providerThreads: [{ status: "active", pendingBackgroundTasks: [pendingTask] }],
    })).toBe(false);
    expect(isNativeThreadStopped({
      ...settled,
      providerThreads: [{ status: "active", pendingBackgroundTasks: [] }],
    })).toBe(false);
    expect(isNativeThreadStopped({
      ...settled,
      providerThreads: [{ status: "idle", pendingBackgroundTasks: [pendingTask] }],
    })).toBe(false);
    // The thread shell carries the same list when the server exposes it.
    expect(isNativeThreadStopped({ ...settled, thread: { pendingBackgroundTasks: [pendingTask] } })).toBe(false);
    // A command item stays active after its run reached a terminal state.
    for (const status of ["pending", "running", "waiting"]) {
      expect(isNativeThreadStopped({
        ...settled,
        turnItems: [{ type: "command_execution", status }],
      })).toBe(false);
    }

    expect(isNativeThreadStopped({
      ...settled,
      thread: { pendingBackgroundTasks: [] },
      providerThreads: [{ status: "idle", pendingBackgroundTasks: [] }],
      turnItems: [{ type: "command_execution", status: "completed" }, { type: "assistant_message" }],
    })).toBe(true);
  });

  it("treats a missing or unknown background status as still running", () => {
    const settled = { runs: [{ status: "interrupted" }], providerTurns: [], subagents: [] };

    // Command items: only known inactive statuses settle; missing and unknown fail closed.
    expect(isNativeThreadStopped({ ...settled, turnItems: [{ type: "command_execution" }] })).toBe(false);
    expect(isNativeThreadStopped({
      ...settled,
      turnItems: [{ type: "command_execution", status: "new_unknown_state" }],
    })).toBe(false);
    // Provider threads: same rule for the thread status.
    expect(isNativeThreadStopped({ ...settled, providerThreads: [{ pendingBackgroundTasks: [] }] })).toBe(false);
    expect(isNativeThreadStopped({
      ...settled,
      providerThreads: [{ status: "new_unknown_state", pendingBackgroundTasks: [] }],
    })).toBe(false);

    // Every known terminal status still confirms.
    for (const status of ["idle", "completed", "failed", "cancelled", "interrupted"]) {
      expect(isNativeThreadStopped({ ...settled, turnItems: [{ type: "command_execution", status }] })).toBe(true);
    }
    for (const status of ["not_loaded", "idle", "archived", "closed", "error"]) {
      expect(isNativeThreadStopped({
        ...settled,
        providerThreads: [{ status, pendingBackgroundTasks: [] }],
      })).toBe(true);
    }
  });
});
