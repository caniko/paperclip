import { createHash, createPublicKey } from "node:crypto";
import type {
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestContext,
  AdapterEnvironmentTestResult,
} from "@paperclipai/adapter-utils";
import {
  asString,
  ensureCommandResolvable,
  ensurePathInEnv,
  isForbiddenConfigEnvKey,
  parseObject,
  runChildProcess,
} from "@paperclipai/adapter-utils/server-utils";
import { firstNonEmptyLine, isT3ProjectNotFound, isT3ServerUnavailable } from "./parse.js";
import { readT3Options, T3_OPTIONS_INVALID, T3_OPTIONS_NEED_MODEL } from "./options.js";
import { readPaperclipAdmissionStatus } from "./native-rpc.js";
import { canicodeChannelSuffix, nativeProduct, readAdmissionKey, resolveAdmissionLauncher } from "./admission.js";

const PROBE_TIMEOUT_SEC = 15;
const START_SERVER_HINT = "Start the T3 Code server: `t3 serve`, or `systemctl --user start t3code` when it runs as a user service.";

export async function testEnvironment(ctx: AdapterEnvironmentTestContext): Promise<AdapterEnvironmentTestResult> {
  const checks: AdapterEnvironmentCheck[] = [];
  const finish = (): AdapterEnvironmentTestResult => ({
    adapterType: ctx.adapterType,
    status: checks.some((check) => check.level === "error")
      ? "fail"
      : checks.some((check) => check.level === "warn") ? "warn" : "pass",
    checks,
    testedAt: new Date().toISOString(),
  });

  if (ctx.executionTarget?.kind === "remote") {
    checks.push({
      code: "t3code_local_only",
      level: "error",
      message: "T3 Code runs only on the Paperclip host.",
      hint: "Use a local environment for this agent.",
    });
    return finish();
  }

  const config = parseObject(ctx.config);
  const command = asString(config.command, "t3");
  const cwd = asString(config.cwd, "") || process.cwd();
  const provider = asString(config.provider, "").trim();
  const model = asString(config.model, "").trim();
  if (Boolean(provider) !== Boolean(model)) {
    checks.push({
      code: "t3code_provider_model_pair",
      level: "error",
      message: "Set provider and model together, or neither to use the project's default model.",
    });
  }
  const options = readT3Options(config.options);
  if (options === null || (options && (!provider || !model))) {
    checks.push({
      code: "t3code_options_invalid",
      level: "error",
      message: options === null ? T3_OPTIONS_INVALID : T3_OPTIONS_NEED_MODEL,
    });
  }
  if (checks.length > 0) return finish();
  const env = Object.fromEntries(
    Object.entries(parseObject(config.env)).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && !isForbiddenConfigEnvKey(entry[0]),
    ),
  );
  const runtimeEnv = ensurePathInEnv({ ...process.env, ...env });
  let product: "canicode" | "m3" | "t3";
  try {
    product = nativeProduct(command, runtimeEnv, config.product);
  } catch (error) {
    checks.push({ code: "t3code_product_invalid", level: "error", message: (error as Error).message });
    return finish();
  }
  const canicode = product === "canicode";
  const name = canicode ? "Canicode" : "T3 Code";
  const pinned = config.enforcePinnedSession === true;
  const probeId = `t3code-envtest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  let executable = command;
  if (pinned) {
    try {
      const key = await readAdmissionKey(asString(config.admissionPrivateKeyFile, ""), canicode ? "Canicode" : "M3");
      executable = resolveAdmissionLauncher(command, cwd, [cwd,
        ...(Array.isArray(config.allowedWorkspaceRoots) ? config.allowedWorkspaceRoots : []),
        ...(Array.isArray(config.launcherExcludedWorkspaceRoots) ? config.launcherExcludedWorkspaceRoots : []),
      ], runtimeEnv);
      if (canicode) {
        const status = await readPaperclipAdmissionStatus({ runId: probeId, command, executable, cwd, env, product });
        if (!status) throw new Error("Could not read Canicode's Paperclip admission status from the running daemon.");
        if (status.admissionRequired !== true) throw new Error("The running Canicode daemon does not enforce Paperclip admission.");
        const fingerprint = createHash("sha256").update(createPublicKey(key).export({ type: "spki", format: "der" })).digest("hex");
        if (status.publicKeyFingerprint !== fingerprint) throw new Error("The Canicode daemon's Paperclip admission public key does not match the configured private key.");
      }
    } catch (error) {
      checks.push({ code: "t3code_admission_unverified", level: "error", message: (error as Error).message });
      return finish();
    }
  }

  try {
    if (!pinned) await ensureCommandResolvable(command, cwd, runtimeEnv);
  } catch (err) {
    checks.push({
      code: "t3code_command_missing",
      level: "error",
      message: err instanceof Error ? err.message : String(err),
      hint: `Install ${name} so the \`${canicode ? "canicode" : "t3"}\` CLI is on PATH, or set command to its absolute path.`,
    });
    return finish();
  }

  const probe = (args: string[]) =>
    runChildProcess(`${probeId}-${args[0]}`, executable, args, {
      cwd,
      env,
      timeoutSec: PROBE_TIMEOUT_SEC,
      graceSec: 2,
      onLog: async () => {},
    });

  const version = await probe(["--version"]);
  if (version.exitCode !== 0) {
    checks.push({
      code: "t3code_version_failed",
      level: "error",
      message: `\`${command} --version\` failed.`,
      detail: firstNonEmptyLine(version.stderr) || firstNonEmptyLine(version.stdout) || null,
    });
    return finish();
  }
  checks.push({
    code: "t3code_version",
    level: "info",
    message: `${name} CLI ${firstNonEmptyLine(version.stdout) || "found"}.`,
  });

  const authHelp = await probe(["auth", "session", "issue", "--help"]);
  if (authHelp.exitCode !== 0) {
    checks.push({
      code: "t3code_native_stop_unsupported",
      level: "error",
      message: `This CLI has no \`${canicode ? "canicode" : "t3"} auth session issue\` command, so Paperclip cannot confirm a stopped ${name} turn.`,
      detail: firstNonEmptyLine(authHelp.stderr) || null,
      hint: canicode ? "Update Canicode to a version with native stop support." : "Update T3 Code to nightly 0.1.8-nightly.20261107.4327 or later.",
    });
  }

  const list = await probe(["thread", "list", "--json"]);
  if (list.exitCode === 0) {
    checks.push({ code: "t3code_server_reachable", level: "info", message: `The ${name} server is running.` });
  } else if (isT3ProjectNotFound(list.stderr)) {
    checks.push({
      code: "t3code_server_reachable",
      level: "info",
      message: `The ${name} server is running. The working directory is not a ${name} project yet; the first run adds it.`,
    });
  } else {
    const service = "canicode-v2" + canicodeChannelSuffix(firstNonEmptyLine(version.stdout).split(/\s+/).at(-1) ?? "") + ".service";
    checks.push({
      code: "t3code_server_unreachable",
      level: "error",
      message: isT3ServerUnavailable(list.stderr)
        ? `No ${name} server is running for this user.`
        : `Could not list ${name} threads.`,
      detail: firstNonEmptyLine(list.stderr) || null,
      hint: canicode
        ? `Start Canicode with \`canicode serve\` or \`systemctl --user start ${service}\`. The CLI and service must use the same CANICODE_HOME.`
        : START_SERVER_HINT,
    });
  }
  return finish();
}
