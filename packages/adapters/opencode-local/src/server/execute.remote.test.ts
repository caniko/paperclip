import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  runChildProcess,
  ensureCommandResolvable,
  resolveCommandForLogs,
  prepareWorkspaceForSshExecution,
  restoreWorkspaceFromSshExecution,
  runSshCommand,
  syncDirectoryToSsh,
  startAdapterExecutionTargetPaperclipBridge,
} = vi.hoisted(() => ({
  runChildProcess: vi.fn(async (_runId: string, _command: string, args: string[], _options?: { onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void> }) => {
    if (args.includes("models")) {
      return {
        exitCode: 0,
        signal: null as string | null,
        timedOut: false,
        stdout: "opencode/gpt-5-nano\nopenai/gpt-4.1\n",
        stderr: "",
        pid: 122,
        startedAt: new Date().toISOString(),
      };
    }
    return {
      exitCode: 0,
      signal: null as string | null,
      timedOut: false,
      stdout: [
        JSON.stringify({ type: "step_start", sessionID: "session_123" }),
        JSON.stringify({ type: "text", sessionID: "session_123", part: { text: "hello" } }),
        JSON.stringify({
          type: "step_finish",
          sessionID: "session_123",
          part: { cost: 0.001, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } },
        }),
      ].join("\n"),
      stderr: "",
      pid: 123,
      startedAt: new Date().toISOString(),
    };
  }),
  ensureCommandResolvable: vi.fn(async () => undefined),
  resolveCommandForLogs: vi.fn(async () => "ssh://fixture@127.0.0.1:2222/remote/workspace :: opencode"),
  prepareWorkspaceForSshExecution: vi.fn(async () => ({ gitBacked: false })),
  restoreWorkspaceFromSshExecution: vi.fn(async () => undefined),
  runSshCommand: vi.fn(async (_spec?: unknown, command?: string) => ({
    stdout: command?.includes("mktemp -d") ? "/tmp/paperclip-ssh-runtime.opencode" : "/home/agent",
    stderr: "",
    exitCode: 0,
  })),
  syncDirectoryToSsh: vi.fn(async (_input: { localDir: string; remoteDir: string }) => {}),
  startAdapterExecutionTargetPaperclipBridge: vi.fn(async (): Promise<{
    env: Record<string, string>; stop: () => Promise<void>;
  } | null> => ({
    env: {
      PAPERCLIP_API_URL: "http://127.0.0.1:4310",
      PAPERCLIP_API_KEY: "bridge-token",
      PAPERCLIP_API_BRIDGE_MODE: "queue_v1",
    },
    stop: async () => {},
  })),
}));

vi.mock("@paperclipai/adapter-utils/server-utils", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/server-utils")>(
    "@paperclipai/adapter-utils/server-utils",
  );
  return {
    ...actual,
    ensureCommandResolvable,
    resolveCommandForLogs,
    runChildProcess,
  };
});

vi.mock("@paperclipai/adapter-utils/ssh", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/ssh")>(
    "@paperclipai/adapter-utils/ssh",
  );
  return {
    ...actual,
    prepareWorkspaceForSshExecution,
    restoreWorkspaceFromSshExecution,
    runSshCommand,
    syncDirectoryToSsh,
  };
});

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    startAdapterExecutionTargetPaperclipBridge,
  };
});

import { execute } from "./execute.js";

describe("opencode remote execution", () => {
  const cleanupDirs: string[] = [];
  const originalOpenCodeAllowAllModels = process.env.OPENCODE_ALLOW_ALL_MODELS;

  beforeEach(async () => {
    const configHome = await mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-test-config-"));
    cleanupDirs.push(configHome);
    vi.stubEnv("XDG_CONFIG_HOME", configHome);
    delete process.env.OPENCODE_ALLOW_ALL_MODELS;
  });

  afterEach(async () => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    if (originalOpenCodeAllowAllModels === undefined) {
      delete process.env.OPENCODE_ALLOW_ALL_MODELS;
    } else {
      process.env.OPENCODE_ALLOW_ALL_MODELS = originalOpenCodeAllowAllModels;
    }
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (!dir) continue;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it.each([
    "protected", "pinned-instructions", "missing-instructions", "symlink-instructions", "directory-instructions",
    "missing", "unprotected", "setup-failure", "staging-failure", "probe-failure", "managed",
  ])(
    "fences Atlas execution and its unauthenticated model probe (%s)", async (outcome) => {
      const workspace = await mkdtemp(path.join(os.tmpdir(), "opencode-atlas-scratch-"));
      cleanupDirs.push(workspace);
      const runsExecution = outcome === "protected" || outcome === "pinned-instructions";
      const badInstructions = outcome === "missing-instructions" || outcome === "symlink-instructions" || outcome === "directory-instructions";
      let instructionsFilePath: string | undefined;
      if (outcome === "pinned-instructions" || badInstructions) {
        const controller = await mkdtemp(path.join(os.tmpdir(), "opencode-atlas-policy-"));
        cleanupDirs.push(controller);
        const regularFile = path.join(controller, "instructions.md");
        await writeFile(regularFile, "Pinned OpenCode policy.");
        instructionsFilePath = outcome === "pinned-instructions" ? regularFile : path.join(controller, outcome);
        if (outcome === "symlink-instructions") await symlink(regularFile, instructionsFilePath);
        if (outcome === "directory-instructions") await mkdir(instructionsFilePath);
      }
      const configDir = path.join(process.env.XDG_CONFIG_HOME!, "opencode");
      const dataDir = path.join(process.env.XDG_CONFIG_HOME!, "data", "opencode");
      await mkdir(configDir);
      await mkdir(dataDir, { recursive: true });
      await writeFile(path.join(configDir, "opencode.json"), '{"marker":"{env:OPENAI_API_KEY}"}');
      await writeFile(path.join(dataDir, "auth.json"), '{"marker":"controller-auth"}');
      vi.stubEnv("XDG_DATA_HOME", path.dirname(dataDir));
      vi.stubEnv("OPENAI_API_KEY", "controller-provider-key");
      vi.stubEnv("PAPERCLIP_API_URL", "http://controller.invalid");
      vi.stubEnv("OPENCODE_ALLOW_ALL_MODELS", "true");
      vi.stubEnv("PAPERCLIP_OPENCODE_PRINT_LOGS", "true");
      const hostToken = "fake-controller-jwt";
      const tokenFile = `/tmp/paperclip-atlas-${"a".repeat(32)}/bearer`;
      const stop = vi.fn(async () => {});
      if (runsExecution) startAdapterExecutionTargetPaperclipBridge.mockResolvedValueOnce({
        env: { PAPERCLIP_ATLAS_BRIDGE_TOKEN_FILE: tokenFile, PAPERCLIP_API_URL: "http://127.0.0.1:4310" }, stop,
      });
      if (outcome === "missing") startAdapterExecutionTargetPaperclipBridge.mockResolvedValueOnce(null);
      if (outcome === "unprotected") startAdapterExecutionTargetPaperclipBridge.mockResolvedValueOnce({
        env: { PAPERCLIP_API_KEY: "plaintext-bridge-token" }, stop,
      });
      if (outcome === "setup-failure") startAdapterExecutionTargetPaperclipBridge.mockRejectedValueOnce(new Error("bridge setup failed"));
      if (outcome === "staging-failure") {
        syncDirectoryToSsh.mockImplementationOnce(async () => {}).mockRejectedValueOnce(new Error("asset staging failed"));
      }
      if (outcome === "probe-failure") {
        runChildProcess.mockResolvedValueOnce({
          exitCode: 1, signal: null, timedOut: false, stdout: "", stderr: "fixture probe failure",
          pid: 122, startedAt: new Date().toISOString(),
        });
      }
      const remoteCwd = "/remote/atlas";
      const result = execute({
        runId: "atlas-run", agent: { id: "agent-1", companyId: "company-1", name: "Fixture", adapterType: "opencode_local", adapterConfig: {} },
        runtime: { sessionId: "untrusted-prior-session", sessionParams: null, sessionDisplayId: null, taskKey: null },
        context: { paperclipWorkspace: { cwd: workspace } },
        config: { command: "/worker/opencode", standalone: true, model: "openai/gpt-4.1", variant: "high",
          managedService: outcome === "managed", extraArgs: ["--attach", "http://caller.invalid"], managedAiConnection: true,
          instructionsFilePath: "/etc/passwd",
          env: { PAPERCLIP_ATLAS_BRIDGE_TOKEN_FILE: "/untrusted-file", OPENAI_API_KEY: "caller-provider-key",
            OPENCODE_DISABLE_PROJECT_CONFIG: "0", CALLER_ONLY: "caller-env-marker" } },
        executionTarget: { kind: "remote", transport: "ssh", environmentId: "atlas", leaseId: "lease-1", remoteCwd,
          spec: { host: "127.0.0.1", port: 2222, username: "worker", remoteCwd,
            remoteWorkspacePath: remoteCwd, privateKey: "fixture-key", knownHosts: "fixture-host", strictHostKeyChecking: true,
            atlas: { sshExecutable: "/bin/ssh", scratchDir: workspace, ...(instructionsFilePath ? { instructionsFilePath } : {}) } } },
        authToken: hostToken, onLog: async () => {},
      });
      if (runsExecution) {
        expect(await result).toMatchObject({ exitCode: 0 });
      } else {
        await expect(result).rejects.toThrow(outcome === "managed" ? /standalone/i
          : outcome === "staging-failure" ? "asset staging failed"
          : outcome === "setup-failure" ? "bridge setup failed"
          : outcome === "probe-failure" ? "Atlas OpenCode model probe failed"
          : outcome === "missing-instructions" ? "ENOENT"
          : outcome === "symlink-instructions" || outcome === "directory-instructions" ? "not a regular file" : "protected callback bridge");
      }
      expect(prepareWorkspaceForSshExecution).not.toHaveBeenCalled();
      expect(restoreWorkspaceFromSshExecution).not.toHaveBeenCalled();
      expect(await readdir(workspace)).toEqual([]);
      if (outcome === "managed" || badInstructions) expect(syncDirectoryToSsh).not.toHaveBeenCalled();
      if (outcome === "managed" || outcome === "staging-failure" || badInstructions) {
        expect(runChildProcess).not.toHaveBeenCalled();
        expect(startAdapterExecutionTargetPaperclipBridge).not.toHaveBeenCalled();
        return;
      }
      const attemptDir = syncDirectoryToSsh.mock.calls[0]![0].remoteDir;
      expect(attemptDir).toMatch(/^\/remote\/atlas\/attempt-/);
      expect(syncDirectoryToSsh.mock.calls.map(([input]) => input.remoteDir)).toEqual([
        attemptDir, `${attemptDir}/.paperclip-runtime/opencode/skills`,
      ]);
      expect(runChildProcess).toHaveBeenNthCalledWith(1, "atlas-run", "/worker/opencode", ["models", "--standalone"],
        expect.objectContaining({ cwd: attemptDir, env: { OPENCODE_DISABLE_PROJECT_CONFIG: "1" }, remoteExecution: expect.objectContaining({
          remoteCwd: attemptDir, atlas: expect.objectContaining({ adapterType: "opencode_local", probe: true }),
        }) }));
      if (outcome === "probe-failure") {
        expect(runChildProcess).toHaveBeenCalledTimes(1);
        expect(startAdapterExecutionTargetPaperclipBridge).not.toHaveBeenCalled();
        return;
      }
      expect(startAdapterExecutionTargetPaperclipBridge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        hostApiToken: hostToken, target: expect.objectContaining({ remoteCwd: attemptDir }),
      }));
      if (runsExecution) {
        const runCall = runChildProcess.mock.calls[1]!;
        expect(runCall[2]).toEqual(["run", "--standalone", "--format", "json", "--model", "openai/gpt-4.1#high"]);
        expect(runCall[3]).toMatchObject({ cwd: attemptDir, env: { PAPERCLIP_ATLAS_BRIDGE_TOKEN_FILE: tokenFile, OPENCODE_DISABLE_PROJECT_CONFIG: "1" },
          remoteExecution: { remoteCwd: attemptDir, atlas: { adapterType: "opencode_local" } } });
        expect(runCall[3]).toMatchObject({ stdin: expect.not.stringContaining("/etc/passwd") });
        if (outcome === "pinned-instructions") {
          expect(runCall[3]).toMatchObject({ stdin: expect.stringMatching(/^Pinned OpenCode policy\./) });
          expect((runCall[3] as { stdin: string }).stdin).not.toContain(instructionsFilePath!);
          expect((runCall[3] as { stdin: string }).stdin).not.toContain("Resolve any relative file references");
        }
      } else {
        expect(runChildProcess).toHaveBeenCalledTimes(1);
      }
      const processCalls = JSON.stringify(runChildProcess.mock.calls);
      for (const secret of [hostToken, "controller-provider-key", "caller-provider-key", "caller-env-marker", "controller.invalid", configDir, dataDir, "/untrusted-file"]) {
        expect(processCalls).not.toContain(secret);
      }
      expect(stop).toHaveBeenCalledTimes(runsExecution || outcome === "unprotected" ? 1 : 0);
    },
  );

  it.each([[false, false], [false, true], [true, false], [true, true]])(
    "uses only forwarded credentials for remote billing (forwarded=%s, timeout=%s)", async (forwarded, timedOut) => {
      vi.stubEnv("OPENROUTER_API_KEY", "host-only-api-key");
      const workspace = await mkdtemp(path.join(os.tmpdir(), "opencode-remote-billing-"));
      cleanupDirs.push(workspace);
      const usageLine = JSON.stringify({ type: "step_finish", sessionID: "session-billing",
        part: { cost: 0.001, tokens: { input: 10, output: 2, cache: { read: 1, write: 0 } } } });
      runChildProcess.mockImplementationOnce(async (_runId, _command, _args, options) => {
        await options?.onLog?.("stdout", `${usageLine}\n`);
        return { stdout: usageLine, stderr: "", exitCode: timedOut ? 143 : 0,
          signal: timedOut ? "SIGTERM" : null, timedOut, pid: 123, startedAt: new Date().toISOString() };
      });
      const onUsage = vi.fn();
      const result = await execute({
        runId: "remote-billing", agent: { id: "agent", companyId: "company", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: { command: "opencode", cwd: workspace, model: "openrouter/anthropic/claude-sonnet-4.5",
          env: { OPENCODE_ALLOW_ALL_MODELS: "1", ...(forwarded ? { OPENROUTER_API_KEY: "forwarded-api-key" } : {}) } },
        context: {}, executionTransport: { remoteExecution: { host: "127.0.0.1", port: 2222, username: "fixture", remoteCwd: "/remote/workspace", remoteWorkspacePath: "/remote/workspace" } },
        onLog: async () => {}, onUsage,
      });
      const expected = forwarded ? "metered_api" : "unknown";
      expect(result.billingType).toBe(expected);
      expect(result.timedOut).toBe(timedOut);
      expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ billingType: expected, complete: false }));
      expect(onUsage).toHaveBeenLastCalledWith(expect.objectContaining({ billingType: expected, complete: !timedOut }));
      const runCall = runChildProcess.mock.calls.find(call => call[2].includes("run"))!;
      expect((runCall[3] as { env: Record<string, string> }).env.OPENROUTER_API_KEY).toBe(forwarded ? "forwarded-api-key" : undefined);
    },
  );

  it.each([false, true])("prepares the workspace, syncs OpenCode skills, and restores workspace changes for remote SSH execution (managed=%s)", async (managed) => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-remote-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const alternateWorkspaceDir = path.join(rootDir, "workspace-other");
    const managedRemoteWorkspace = "/remote/workspace/.paperclip-runtime/runs/run-1/workspace";
    const runtimeRoot = managed ? "/tmp/paperclip-ssh-runtime.opencode" : `${managedRemoteWorkspace}/.paperclip-runtime/opencode`;
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(alternateWorkspaceDir, { recursive: true });
    await mkdir(path.join(rootDir, "config", "git"), { recursive: true });
    await writeFile(path.join(rootDir, "config", "git", "config"), "[user]\n name = Operator\n");
    let stagedConfigEntries: string[] | undefined;
    syncDirectoryToSsh.mockImplementation(async (input: { localDir: string; remoteDir: string }) => {
      if (input.remoteDir.endsWith("/xdgConfig")) stagedConfigEntries = await readdir(input.localDir);
    });

    const result = await execute({
      runId: "run-1",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "OpenCode Builder",
        adapterType: "opencode_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        command: "opencode",
        model: "opencode/gpt-5-nano",
        extraArgs: ["--", "--dir"],
        ...(managed ? {
          managedAiConnection: { provider: "openrouter", method: "api_key" },
        } : {}),
        env: {
          PWD: "/stale-host-workspace",
          XDG_CONFIG_HOME: path.join(rootDir, "config"),
          ...(managed ? { HOME: "/var/folders/qa-managed", XDG_DATA_HOME: "/var/folders/qa-managed/data" } : {}),
        },
      },
      context: {
        paperclipWorkspace: {
          cwd: workspaceDir,
          source: "project_primary",
        },
        paperclipWorkspaces: [
          {
            workspaceId: "workspace-1",
            cwd: workspaceDir,
            repoUrl: "https://github.com/paperclipai/paperclip.git",
            repoRef: "main",
          },
          {
            workspaceId: "workspace-2",
            cwd: alternateWorkspaceDir,
            repoUrl: "https://github.com/paperclipai/paperclip.git",
            repoRef: "feature/other",
          },
        ],
      },
      executionTransport: {
        remoteExecution: {
          useHostAuth: !managed,
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: "/remote/workspace",
          remoteCwd: "/remote/workspace",
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
    });

    expect(result.sessionParams).toMatchObject({
      sessionId: "session_123",
      cwd: managedRemoteWorkspace,
      remoteExecution: {
        transport: "ssh",
        host: "127.0.0.1",
        port: 2222,
        username: "fixture",
        remoteCwd: managedRemoteWorkspace,
      },
    });
    expect(prepareWorkspaceForSshExecution).toHaveBeenCalledTimes(1);
    expect(syncDirectoryToSsh).toHaveBeenCalledTimes(2);
    expect(stagedConfigEntries).toContain("opencode");
    expect(stagedConfigEntries).not.toContain("git");
    expect(syncDirectoryToSsh).toHaveBeenCalledWith(expect.objectContaining({
      remoteDir: `${runtimeRoot}/xdgConfig`,
    }));
    expect(syncDirectoryToSsh).toHaveBeenCalledWith(expect.objectContaining({
      remoteDir: `${runtimeRoot}/skills`,
      followSymlinks: true,
    }));
    if (managed) {
      expect(runSshCommand).toHaveBeenCalledTimes(2);
      expect(runSshCommand).toHaveBeenNthCalledWith(1, expect.anything(), expect.stringContaining("mktemp -d"), expect.anything());
      expect(runSshCommand).toHaveBeenNthCalledWith(2, expect.anything(), `rm -rf -- '${runtimeRoot}'`, expect.anything());
    } else {
      expect(runSshCommand).not.toHaveBeenCalled();
    }
    const runCall = runChildProcess.mock.calls.find((entry) => Array.isArray(entry[2]) && entry[2].includes("run")) as
      | [string, string, string[], { env: Record<string, string>; remoteExecution?: { remoteCwd: string } | null }]
      | undefined;
    const modelProbeCall = runChildProcess.mock.calls.find((entry) => Array.isArray(entry[2]) && entry[2].includes("models")) as
      | [string, string, string[], { env: Record<string, string>; remoteExecution?: { remoteCwd: string } | null }]
      | undefined;
    expect(modelProbeCall?.[2]).toEqual(["models"]);
    // The model probe runs after the runtime workspace is prepared (so XDG
    // points at the managed subdirectory) but the SSH session targets the
    // original target remoteCwd — the per-run subdirectory is layered
    // underneath via XDG/runtime config rather than by switching the cwd.
    expect(modelProbeCall?.[3].env.XDG_CONFIG_HOME).toBe(
      `${runtimeRoot}/xdgConfig`,
    );
    expect(modelProbeCall?.[3].remoteExecution?.remoteCwd).toBe("/remote/workspace");
    expect(runCall).toBeDefined();
    expect(runCall![2].slice(-2)).toEqual(["--", "--dir"]);
    const options = runCall![2].slice(0, -2);
    expect(options.filter((arg) => arg === "--dir")).toHaveLength(1);
    expect(options[options.indexOf("--dir") + 1]).toBe(managedRemoteWorkspace);
    expect(runCall![3].env.PWD).toBe(managedRemoteWorkspace);
    expect(modelProbeCall).toBeDefined();
    expect(modelProbeCall![3].env.PWD).toBe(managedRemoteWorkspace);
    const call = runCall as
      | [string, string, string[], { env: Record<string, string>; remoteExecution?: { remoteCwd: string } | null }]
      | undefined;
    expect(call?.[3].env.PAPERCLIP_WORKSPACE_CWD).toBe(managedRemoteWorkspace);
    const skillFiles = call?.[2].flatMap((arg, index, args) => arg === "--file" ? [args[index + 1]] : []);
    expect(skillFiles).toContain(`${runtimeRoot}/skills/paperclip/SKILL.md`);
    expect(skillFiles?.every(file => file?.startsWith(`${runtimeRoot}/skills/`))).toBe(true);
    if (managed) {
      const home = `${runtimeRoot}/managed-auth/run-1`;
      expect(call?.[3].env.HOME).toBe(home);
      expect(call?.[3].env.XDG_DATA_HOME).toBe(`${home}/data`);
      expect(modelProbeCall?.[3].env.XDG_DATA_HOME).toBe(`${home}/data`);
      expect(call?.[2].some(arg => arg.startsWith(`${home}/.claude/skills`))).toBe(false);
    }
    expect(JSON.parse(call?.[3].env.PAPERCLIP_WORKSPACES_JSON ?? "[]")).toEqual([
      {
        workspaceId: "workspace-1",
        cwd: managedRemoteWorkspace,
        repoUrl: "https://github.com/paperclipai/paperclip.git",
        repoRef: "main",
      },
      {
        workspaceId: "workspace-2",
        repoUrl: "https://github.com/paperclipai/paperclip.git",
        repoRef: "feature/other",
      },
    ]);
    expect(call?.[3].env.PAPERCLIP_API_URL).toBe("http://127.0.0.1:4310");
    expect(call?.[3].env.PAPERCLIP_API_BRIDGE_MODE).toBe("queue_v1");
    expect(call?.[3].env.XDG_CONFIG_HOME).toBe(`${runtimeRoot}/xdgConfig`);
    expect(call?.[3].remoteExecution?.remoteCwd).toBe(managedRemoteWorkspace);
    expect(startAdapterExecutionTargetPaperclipBridge).toHaveBeenCalledTimes(1);
    expect(restoreWorkspaceFromSshExecution).toHaveBeenCalledTimes(1);
  });

  it("fails before the remote run when the configured model is unavailable on the SSH target", async () => {
    runChildProcess.mockImplementationOnce(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "openai/gpt-4.1\n",
      stderr: "",
      pid: 456,
      startedAt: new Date().toISOString(),
    }));

    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-remote-model-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    await mkdir(workspaceDir, { recursive: true });

    await expect(() =>
      execute({
        runId: "run-ssh-model-missing",
        agent: {
          id: "agent-1",
          companyId: "company-1",
          name: "OpenCode Builder",
          adapterType: "opencode_local",
          adapterConfig: {},
        },
        runtime: {
          sessionId: null,
          sessionParams: null,
          sessionDisplayId: null,
          taskKey: null,
        },
        config: {
          command: "opencode",
          model: "opencode/gpt-5-nano",
        },
        context: {
          paperclipWorkspace: {
            cwd: workspaceDir,
            source: "project_primary",
          },
        },
        executionTransport: {
          remoteExecution: {
            host: "127.0.0.1",
            port: 2222,
            username: "fixture",
            remoteWorkspacePath: "/remote/workspace",
            remoteCwd: "/remote/workspace",
            privateKey: "PRIVATE KEY",
            knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
            strictHostKeyChecking: true,
          },
        },
        onLog: async () => {},
      }),
    ).rejects.toThrow("Configured OpenCode model is unavailable on the remote execution target");

    expect(runChildProcess).toHaveBeenCalledTimes(1);
    expect((runChildProcess.mock.calls[0]?.[2] as string[] | undefined) ?? []).toEqual(["models"]);
    expect(startAdapterExecutionTargetPaperclipBridge).not.toHaveBeenCalled();
  });

  it("resumes matching remote sessions and preserves an explicit run directory", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-remote-resume-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const managedRemoteWorkspace = "/remote/workspace/.paperclip-runtime/runs/run-ssh-resume/workspace";
    await mkdir(workspaceDir, { recursive: true });

    await execute({
      runId: "run-ssh-resume",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "OpenCode Builder",
        adapterType: "opencode_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: "session-123",
        sessionParams: {
          sessionId: "session-123",
          cwd: managedRemoteWorkspace,
          remoteExecution: {
            transport: "ssh",
            host: "127.0.0.1",
            port: 2222,
            username: "fixture",
            remoteCwd: managedRemoteWorkspace,
          },
        },
        sessionDisplayId: "session-123",
        taskKey: null,
      },
      config: {
        command: "opencode",
        model: "opencode/gpt-5-nano",
        extraArgs: ["--dir", "/operator-supplied"],
      },
      context: {
        paperclipWorkspace: {
          cwd: workspaceDir,
          source: "project_primary",
        },
      },
      executionTransport: {
        remoteExecution: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: "/remote/workspace",
          remoteCwd: "/remote/workspace",
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
    });

    const call = runChildProcess.mock.calls.find((entry) => Array.isArray(entry[2]) && entry[2].includes("run")) as
      | [string, string, string[]]
      | undefined;
    expect(call?.[2]).toContain("--session");
    expect(call?.[2]).toContain("session-123");
    expect(call?.[2].slice(-2)).toEqual(["--dir", "/operator-supplied"]);
    expect(call?.[2].filter((arg) => arg === "--dir" || arg.startsWith("--dir="))).toHaveLength(1);
  });
});
