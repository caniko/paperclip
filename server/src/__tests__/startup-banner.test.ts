import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { printStartupBanner } from "../startup-banner.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "paperclip-banner-"));
  vi.stubEnv("PAPERCLIP_CONFIG", join(home, "config.json"));
  vi.stubEnv("PAPERCLIP_DECLARATIVE", undefined);
  vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", undefined);
  vi.stubEnv("BETTER_AUTH_SECRET", undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function jwtBannerRow() {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  printStartupBanner({
    bind: "loopback", host: "127.0.0.1", deploymentMode: "local_trusted", deploymentExposure: "private",
    authReady: true, requestedPort: 3100, listenPort: 3100, uiMode: "none",
    db: { mode: "embedded-postgres", dataDir: home, port: 5432 }, migrationSummary: "current",
    heartbeatSchedulerEnabled: false, heartbeatSchedulerIntervalMs: 1000,
    databaseBackupEnabled: false, databaseBackupIntervalMinutes: 60, databaseBackupRetentionDays: 7,
    databaseBackupDir: home,
  });
  return stripVTControlCharacters(log.mock.calls[0][0]).split("\n")
    .find((line) => line.startsWith("Agent JWT"))?.slice("Agent JWT".length).trim();
}

const shortKey = ` ${"s".repeat(31)} `;
const validKey = ` ${"v".repeat(32)} `;

it.each(["PAPERCLIP_AGENT_JWT_SECRET", "BETTER_AUTH_SECRET"])("warns when %s is short after trimming", (key) => {
  vi.stubEnv(key, shortKey);
  expect(jwtBannerRow()).toBe(`${key} must contain at least 32 characters`);
});

it("reports a valid dedicated signing key", () => {
  vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", validKey);
  expect(jwtBannerRow()).toBe("set");
});

it("reports the valid auth fallback when the dedicated signing key is too short", () => {
  vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", shortKey);
  vi.stubEnv("BETTER_AUTH_SECRET", validKey);
  expect(jwtBannerRow()).toBe("set (BETTER_AUTH_SECRET)");
});

it.each([shortKey, validKey])("distinguishes a short file key from one that just hasn't loaded (%j)", (key) => {
  const file = join(home, ".env");
  writeFileSync(file, `PAPERCLIP_AGENT_JWT_SECRET="${key}"\n`);
  expect(jwtBannerRow()).toBe(key === shortKey
    ? `PAPERCLIP_AGENT_JWT_SECRET in ${file} must contain at least 32 characters`
    : `found in ${file} but not loaded`);
});
