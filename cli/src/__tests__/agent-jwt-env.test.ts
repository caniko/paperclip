import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ensureAgentJwtSecret,
  ensureToolActionSigningSecret,
  invalidateLoadedPaperclipEnvFile,
  loadPaperclipEnvFile,
  mergePaperclipEnvEntries,
  readAgentJwtSecretFromEnv,
  readAgentJwtSecretFromEnvFile,
  readPaperclipEnvEntries,
  resolveAgentJwtEnvFile,
} from "../config/env.js";
import { agentJwtSecretCheck } from "../checks/agent-jwt-secret-check.js";

const ORIGINAL_ENV = { ...process.env };

function tempConfigPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-jwt-env-"));
  const configDir = path.join(dir, "custom");
  fs.mkdirSync(configDir, { recursive: true });
  return path.join(configDir, "config.json");
}

describe("agent jwt env helpers", () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
    delete process.env.PAPERCLIP_TOOL_ACTION_SIGNING_SECRET;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("writes .env next to explicit config path", () => {
    const configPath = tempConfigPath();
    const result = ensureAgentJwtSecret(configPath);

    expect(result.created).toBe(true);

    const envPath = resolveAgentJwtEnvFile(configPath);
    expect(fs.existsSync(envPath)).toBe(true);
    const contents = fs.readFileSync(envPath, "utf-8");
    expect(contents).toContain("PAPERCLIP_AGENT_JWT_SECRET=");
  });

  it("creates an independent tool-action signing secret next to the config", () => {
    const configPath = tempConfigPath();
    const result = ensureToolActionSigningSecret(configPath);

    expect(result.created).toBe(true);
    expect(result.secret).toHaveLength(64);
    const entries = readPaperclipEnvEntries(resolveAgentJwtEnvFile(configPath));
    expect(entries.PAPERCLIP_TOOL_ACTION_SIGNING_SECRET).toBe(result.secret);
    expect(entries.PAPERCLIP_AGENT_JWT_SECRET).toBeUndefined();
  });

  it("loads secret from .env next to explicit config path", () => {
    const configPath = tempConfigPath();
    const envPath = resolveAgentJwtEnvFile(configPath);
    const secret = "s".repeat(32);
    fs.writeFileSync(envPath, `PAPERCLIP_AGENT_JWT_SECRET=" ${secret} "\n`, { mode: 0o600 });

    const loaded = readAgentJwtSecretFromEnv(configPath);
    expect(loaded).toBe(secret);
    expect(readAgentJwtSecretFromEnvFile(envPath)).toBe(secret);
  });

  it("doctor check passes when secret exists in adjacent .env", () => {
    const configPath = tempConfigPath();
    const envPath = resolveAgentJwtEnvFile(configPath);
    fs.writeFileSync(envPath, `PAPERCLIP_AGENT_JWT_SECRET=${"s".repeat(32)}\n`, { mode: 0o600 });

    const result = agentJwtSecretCheck(configPath);
    expect(result.status).toBe("pass");
  });

  it("rejects a padded short key in the file and process, then repairs both", () => {
    const configPath = tempConfigPath();
    const envPath = resolveAgentJwtEnvFile(configPath);
    fs.writeFileSync(envPath, `PAPERCLIP_AGENT_JWT_SECRET=" ${"s".repeat(31)} "\n`, { mode: 0o600 });

    expect(readAgentJwtSecretFromEnvFile(envPath)).toBeNull();
    expect(readAgentJwtSecretFromEnv(configPath)).toBeNull();
    expect(agentJwtSecretCheck(configPath).status).toBe("fail");

    const { secret, created } = ensureAgentJwtSecret(configPath);
    expect(created).toBe(true);
    expect(secret).toHaveLength(64);
    expect(readAgentJwtSecretFromEnvFile(envPath)).toBe(secret);
    expect(readAgentJwtSecretFromEnv(configPath)).toBe(secret);
    expect(agentJwtSecretCheck(configPath).status).toBe("pass");
  });

  it("loads the repaired key into process.env when an existing .env only has unrelated entries", () => {
    const configPath = tempConfigPath();
    const envPath = resolveAgentJwtEnvFile(configPath);
    fs.writeFileSync(envPath, "PAPERCLIP_UNRELATED_SETTING=1\n", { mode: 0o600 });

    expect(agentJwtSecretCheck(configPath).status).toBe("fail");
    const { secret, created } = ensureAgentJwtSecret(configPath);
    expect(created).toBe(true);
    expect(secret).toHaveLength(64);
    expect(readAgentJwtSecretFromEnvFile(envPath)).toBe(secret);
    expect(readAgentJwtSecretFromEnv(configPath)).toBe(secret);
    expect(agentJwtSecretCheck(configPath).status).toBe("pass");
  });

  it("does not reuse a process-local repair from one config when ensuring another config, while keeping operator overrides", () => {
    const configA = tempConfigPath();
    const configB = tempConfigPath();
    const configC = tempConfigPath();
    const first = ensureAgentJwtSecret(configA);
    expect(first.created).toBe(true);
    expect(readAgentJwtSecretFromEnv(configA)).toBe(first.secret);
    expect(readAgentJwtSecretFromEnv(configB)).toBeNull();

    const second = ensureAgentJwtSecret(configB);
    expect(second.created).toBe(true);
    expect(second.secret).not.toBe(first.secret);
    expect(readAgentJwtSecretFromEnvFile(resolveAgentJwtEnvFile(configB))).toBe(second.secret);
    expect(agentJwtSecretCheck(configB).status).toBe("pass");

    const operatorOverride = "o".repeat(32);
    process.env.PAPERCLIP_AGENT_JWT_SECRET = operatorOverride;
    expect(ensureAgentJwtSecret(configC)).toEqual({ secret: operatorOverride, created: false });
  });

  it("activates preexisting config B key after repairing A and does not leak populated A into empty B", () => {
    const configA = tempConfigPath();
    const configB = tempConfigPath();
    const keyB = "b".repeat(32);
    fs.writeFileSync(resolveAgentJwtEnvFile(configB), `PAPERCLIP_AGENT_JWT_SECRET=${keyB}\n`, { mode: 0o600 });

    const repairedA = ensureAgentJwtSecret(configA);
    expect(repairedA.created).toBe(true);
    expect(process.env.PAPERCLIP_AGENT_JWT_SECRET).toBe(repairedA.secret);

    expect(readAgentJwtSecretFromEnv(configB)).toBe(keyB);
    expect(process.env.PAPERCLIP_AGENT_JWT_SECRET).toBe(keyB);
    expect(agentJwtSecretCheck(configB).status).toBe("pass");

    const populated = tempConfigPath();
    const empty = tempConfigPath();
    const populatedKey = "p".repeat(32);
    fs.writeFileSync(resolveAgentJwtEnvFile(populated), `PAPERCLIP_AGENT_JWT_SECRET=${populatedKey}\n`, { mode: 0o600 });
    delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
    expect(readAgentJwtSecretFromEnv(populated)).toBe(populatedKey);
    expect(process.env.PAPERCLIP_AGENT_JWT_SECRET).toBe(populatedKey);

    const ensuredEmpty = ensureAgentJwtSecret(empty);
    expect(ensuredEmpty.created).toBe(true);
    expect(ensuredEmpty.secret).not.toBe(populatedKey);
    expect(readAgentJwtSecretFromEnvFile(resolveAgentJwtEnvFile(empty))).toBe(ensuredEmpty.secret);
    expect(process.env.PAPERCLIP_AGENT_JWT_SECRET).toBe(ensuredEmpty.secret);

    // Switching through the shared loader clears A for a missing file and
    // reactivates a previously cached file without losing operator overrides.
    const missing = tempConfigPath();
    loadPaperclipEnvFile(missing);
    expect(process.env.PAPERCLIP_AGENT_JWT_SECRET).toBeUndefined();
    loadPaperclipEnvFile(populated);
    expect(process.env.PAPERCLIP_AGENT_JWT_SECRET).toBe(populatedKey);
    expect(readAgentJwtSecretFromEnv(missing)).toBeNull();
    expect(process.env.PAPERCLIP_AGENT_JWT_SECRET).toBeUndefined();

    // Replacing or deleting the same-path .env invalidates the file-owned
    // process key so ensureAgentJwtSecret generates and persists a new key.
    loadPaperclipEnvFile(populated);
    expect(process.env.PAPERCLIP_AGENT_JWT_SECRET).toBe(populatedKey);
    fs.writeFileSync(resolveAgentJwtEnvFile(populated), "PAPERCLIP_HOST=127.0.0.1\n", { mode: 0o600 });
    const regenerated = ensureAgentJwtSecret(populated);
    expect(regenerated.created).toBe(true);
    expect(regenerated.secret).not.toBe(populatedKey);
    expect(readAgentJwtSecretFromEnvFile(resolveAgentJwtEnvFile(populated))).toBe(regenerated.secret);
    expect(process.env.PAPERCLIP_AGENT_JWT_SECRET).toBe(regenerated.secret);

    // If an operator overrides process.env from file-loaded A to B before
    // invalidation/replacement, restoring A later in the same process must
    // remain an explicit operator override and must not be discarded for B.
    const overrideKey = "o".repeat(32);
    const keyA = regenerated.secret;
    process.env.PAPERCLIP_AGENT_JWT_SECRET = overrideKey;
    invalidateLoadedPaperclipEnvFile(resolveAgentJwtEnvFile(populated));
    fs.writeFileSync(resolveAgentJwtEnvFile(populated), `PAPERCLIP_AGENT_JWT_SECRET=${overrideKey}\n`, { mode: 0o600 });
    expect(ensureAgentJwtSecret(populated)).toEqual({ secret: overrideKey, created: false });
    process.env.PAPERCLIP_AGENT_JWT_SECRET = keyA;
    expect(readAgentJwtSecretFromEnv(populated)).toBe(keyA);
    expect(process.env.PAPERCLIP_AGENT_JWT_SECRET).toBe(keyA);
  });

  it("quotes hash-prefixed env values so dotenv round-trips them", () => {
    const configPath = tempConfigPath();
    const envPath = resolveAgentJwtEnvFile(configPath);

    mergePaperclipEnvEntries(
      {
        PAPERCLIP_WORKTREE_COLOR: "#439edb",
      },
      envPath,
    );

    const contents = fs.readFileSync(envPath, "utf-8");
    expect(contents).toContain('PAPERCLIP_WORKTREE_COLOR="#439edb"');
    expect(readPaperclipEnvEntries(envPath).PAPERCLIP_WORKTREE_COLOR).toBe("#439edb");
  });

  it("preserves operator content and CRLF while updating only managed entries", () => {
    const configPath = tempConfigPath();
    const envPath = resolveAgentJwtEnvFile(configPath);
    const original = [
      "# operator comment",
      "DATABASE_URL='postgres://operator:encoded@localhost/paperclip'",
      "",
      "export PAPERCLIP_HOME = '/old path'  # managed path",
      "PAPERCLIP_DUPLICATE=stale",
      'PAPERCLIP_DUPLICATE="current"',
      "UNKNOWN_VALUE=operator-owned",
      "",
    ].join("\r\n");
    fs.writeFileSync(envPath, original, { mode: 0o600 });

    mergePaperclipEnvEntries(
      {
        PAPERCLIP_HOME: "/new path",
        PAPERCLIP_DUPLICATE: "current",
        PAPERCLIP_WORKTREE_COLOR: "#439edb",
        DATABASE_URL: "postgres://paperclip-must-not-overwrite",
      },
      envPath,
    );

    const updated = fs.readFileSync(envPath, "utf8");
    expect(updated).toBe([
      "# operator comment",
      "DATABASE_URL='postgres://operator:encoded@localhost/paperclip'",
      "",
      'export PAPERCLIP_HOME = "/new path"  # managed path',
      "PAPERCLIP_DUPLICATE=current",
      'PAPERCLIP_DUPLICATE="current"',
      "UNKNOWN_VALUE=operator-owned",
      'PAPERCLIP_WORKTREE_COLOR="#439edb"',
      "",
    ].join("\r\n"));
    expect(updated.replaceAll("\r\n", "")).not.toContain("\n");
  });

  it("does not replace the env file when managed values are already current", () => {
    const configPath = tempConfigPath();
    const envPath = resolveAgentJwtEnvFile(configPath);
    const original = [
      "# preserve this file byte-for-byte",
      "export PAPERCLIP_HOME = '/same path'",
      "UNKNOWN=\"operator encoding\"",
      "",
    ].join("\n");
    fs.writeFileSync(envPath, original, { mode: 0o600 });
    const previousInode = fs.statSync(envPath).ino;

    mergePaperclipEnvEntries({ PAPERCLIP_HOME: "/same path" }, envPath);

    expect(fs.readFileSync(envPath, "utf8")).toBe(original);
    expect(fs.statSync(envPath).ino).toBe(previousInode);
  });
});
