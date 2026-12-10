import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { testEnvironment } from "./test.js";

const roots: string[] = [];

async function fakeT3(listStderr: string | null, authSupported = true, commandName = "t3", version = "0.0.27") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-t3code-envtest-"));
  roots.push(root);
  const command = path.join(root, commandName);
  await fs.writeFile(command, [
    "#!/bin/sh",
    `if [ "$1" = "--version" ]; then echo ${version}; exit 0; fi`,
    authSupported
      ? "if [ \"$1\" = \"auth\" ]; then exit 0; fi"
      : "if [ \"$1\" = \"auth\" ]; then echo 'unknown subcommand' >&2; exit 1; fi",
    listStderr === null ? "echo '[]'; exit 0" : `echo '${listStderr}' >&2; exit 1`,
    "",
  ].join("\n"), { mode: 0o755 });
  return { command, cwd: root };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe("t3code_local testEnvironment", () => {
  it("passes when the CLI runs and the server answers", async () => {
    const result = await testEnvironment({ companyId: "c", adapterType: "t3code_local", config: await fakeT3(null) });
    expect(result.status).toBe("pass");
    expect(result.checks.map((check) => check.code)).toEqual(["t3code_version", "t3code_server_reachable"]);
  });

  it("reports the M3 server reachable before the workspace is registered", async () => {
    const config = await fakeT3("No M3 Code project matches /workspace.");
    const report = await testEnvironment({ companyId: "c", adapterType: "t3code_local", config });
    expect(report.status).toBe("pass");
    expect(report.checks.at(-1)).toMatchObject({
      code: "t3code_server_reachable",
      message: expect.stringContaining("the first run adds it"),
    });
  });

  it("explains how to start a server that is not running", async () => {
    const config = await fakeT3("No running T3 Code server uses /home/u/.t3. Start T3 Code, then retry.");
    const result = await testEnvironment({ companyId: "c", adapterType: "t3code_local", config });
    expect(result.status).toBe("fail");
    expect(result.checks.at(-1)).toMatchObject({
      code: "t3code_server_unreachable",
      message: "No T3 Code server is running for this user.",
      hint: expect.stringContaining("t3 serve"),
    });
  });

  it.each([["canicode", "0.0.27", "canicode-v2.service"], ["C2.cmd", "0.0.27-nightly.10", "canicode-v2-nightly.service"]])(
    "describes the Canicode service for %s (%s) even when the CLI reports a T3 Code diagnostic", async (command, version, service) => {
    const config = await fakeT3("No running T3 Code server uses /run/canicode. Start T3 Code, then retry.", true, command, version);
    const result = await testEnvironment({ companyId: "c", adapterType: "t3code_local", config });
    expect(result.status).toBe("fail");
    expect(result.checks.at(-1)).toMatchObject({
      code: "t3code_server_unreachable",
      message: "No Canicode server is running for this user.",
      hint: expect.stringContaining(`systemctl --user start ${service}`),
    });
  });

  it("rejects contradictory product settings before probing the launcher", async () => {
    const result = await testEnvironment({ companyId: "c", adapterType: "t3code_local",
      config: { command: "/nonexistent/C2.CMD", env: { M3CODE_HOME: "/legacy" } },
    });
    expect(result.checks).toEqual([{ code: "t3code_product_invalid", level: "error", message: expect.stringMatching(/contradict/i) }]);
  });

  it("fails when the CLI cannot issue the session needed to confirm a stop", async () => {
    const result = await testEnvironment({
      companyId: "c",
      adapterType: "t3code_local",
      config: await fakeT3(null, false),
    });

    expect(result.status).toBe("fail");
    expect(result.checks).toContainEqual(expect.objectContaining({
      code: "t3code_native_stop_unsupported",
      level: "error",
      hint: expect.stringContaining("0.1.8-nightly.20261107.4327"),
    }));
  });

  it("rejects remote execution targets", async () => {
    const result = await testEnvironment({
      companyId: "c",
      adapterType: "t3code_local",
      config: {},
      executionTarget: { kind: "remote" } as never,
    });
    expect(result.checks[0]?.code).toBe("t3code_local_only");
  });
});
