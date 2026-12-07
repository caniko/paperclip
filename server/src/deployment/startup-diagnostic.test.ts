import { describe, expect, it } from "vitest";
import { startupDiagnostic } from "./startup-diagnostic.js";
import { MissingDeploymentPluginError } from "./plugin-config.js";
import { DeploymentPolicyError } from "./runtime.js";

describe("declarative startup diagnostics", () => {
  it("reports a nested SQLSTATE without printing credential, query or filesystem material", () => {
    const secret = "test-secret-should-not-appear";
    const error = new Error(`query: SELECT '${secret}'`, {
      cause: Object.assign(new Error(`password ${secret}`), { code: "42501", detail: secret }),
    });
    const result = startupDiagnostic(error, "serve");
    expect(result).toContain("phase=serve, code=42501");
    expect(result).not.toContain(secret);
  });

  it("does not include arbitrary error codes or messages", () => {
    const result = startupDiagnostic({ code: "PASSWORD=secret", message: "sensitive" }, "configuration");
    expect(result).toContain("code=unclassified");
    expect(result).not.toMatch(/PASSWORD|secret|sensitive/);
  });

  it("reports only allowlisted reconciliation steps", () => {
    const safe = startupDiagnostic({ deploymentStage: "operator-apply", cause: new Error("secret") }, "serve");
    expect(safe).toContain("step=operator-apply, code=unclassified");
    expect(safe).not.toContain("secret");
    const unsafe = startupDiagnostic({ deploymentStage: "password-for-private-user" }, "serve");
    expect(unsafe).not.toContain("password-for-private-user");
  });

  it("prints the bundled installation remedy without logging the declared plugin key", () => {
    const result = startupDiagnostic(new MissingDeploymentPluginError("fixture-private-value"), "serve");
    expect(result).toContain("managed config's plugins.autoInstall");
    expect(result).not.toContain("fixture-private-value");
  });

  it("reports an archived adoption refusal without leaking the underlying path", () => {
    const error = new Error("/private/manifest.json", { cause: new DeploymentPolicyError("archivedSchedule") });
    expect(startupDiagnostic(error, "command")).toBe(
      "Paperclip declarative startup failed (phase=command): Cannot reconcile an archived schedule trigger; restore it before declaring it",
    );
  });
});
