import { createPrivateKey } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";
import { z } from "zod";
import { readT3Options, T3_OPTIONS_INVALID } from "@paperclipai/adapter-t3code-local/options";
import { nativeProduct } from "@paperclipai/adapter-t3code-local/admission";
import { paperclipConfigSchema, deploymentManifestSchema, instanceGeneralSettingsSchema } from "@paperclipai/shared";
import { SECRET_PAYLOAD_KEY_RE } from "../redaction.js";
import { parseManagedConfigEnv } from "../services/managed-config.js";
import { readDeploymentCredential as readCredential } from "./credentials.js";
export { readDeploymentCredential as readCredential } from "./credentials.js";

export const runtimeFile = z.string().refine((p) => isAbsolute(p) && normalize(p) === p
  && p !== "/" && p !== "/nix/store" && !p.startsWith("/nix/store/") && !p.includes("\0"),
  "Expected an absolute runtime file outside the Nix store");
const credentialName = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/);
const executablePath = z.string().regex(/^\/(?:[a-zA-Z0-9_+.-]+\/)*[a-zA-Z0-9_+.-]+$/)
  .refine((p) => normalize(p) === p && !p.split("/").some((part) => part === "." || part === ".."));
const nixStoreFile = z.string().regex(/^\/nix\/store\/[0-9a-df-np-sv-z]{32}-[A-Za-z0-9._+?=-]+$/);
const atlasAdmissionFields = {
  companyId: z.string().uuid(),
  agentId: z.string().uuid(),
  environmentId: z.string().uuid(),
  workspaceClass: z.literal("copy-scratch"),
  command: executablePath,
  sshExecutable: executablePath,
  host: z.enum(["127.0.0.1", "::1"]),
  port: z.number().int().min(1).max(65535),
  username: z.string().regex(/^[a-z_][a-z0-9_-]{0,63}$/).refine((user) => user !== "root"),
  hostKey: z.string().regex(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/),
  privateKeyCredential: credentialName,
  remoteWorkspacePath: executablePath,
  instructionsFilePath: nixStoreFile.optional(),
};
export const atlasOpenCodePins = {
  command: executablePath,
  standalone: z.literal(true),
  // Slashes inside model IDs are valid; # separates the two pins in the CLI model reference.
  model: z.string().regex(/^(?!-)(?:[^/\s\p{C}#]+\/)+[^/\s\p{C}#]+$/u),
  variant: z.string().regex(/^(?!-)[^\s\p{C}#]+$/u),
};
export const t3OptionsSchema = z.unknown().transform((raw, ctx) => {
  const options = readT3Options(raw);
  if (options !== null) return options;
  ctx.addIssue({ code: "custom", message: T3_OPTIONS_INVALID });
  return z.NEVER;
});
const atlasAdmissionSchema = z.discriminatedUnion("adapterType", [
  z.object({ ...atlasAdmissionFields, adapterType: z.literal("claude_local") }).strict(),
  z.object({ ...atlasAdmissionFields, ...atlasOpenCodePins, adapterType: z.literal("opencode_local") }).strict(),
  z.object({
    ...atlasAdmissionFields,
    adapterType: z.literal("gemini_local"),
    cliFlavor: z.literal("agy"),
    model: z.string().max(128).regex(/^gemini-[A-Za-z0-9._-]+$/),
    dangerouslySkipPermissions: z.boolean().optional(),
  }).strict(),
  z.object({
    adapterType: z.literal("t3code_local"),
    companyId: atlasAdmissionFields.companyId,
    agentId: atlasAdmissionFields.agentId,
    environmentId: atlasAdmissionFields.environmentId,
    command: executablePath,
    baseDir: runtimeFile,
    product: z.enum(["canicode", "m3", "t3"]).optional(),
    canicodeEnvironmentId: z.string().trim().min(1).max(256).optional(),
    provider: z.string().min(1).max(128).regex(/^[A-Za-z0-9._-]+$/),
    model: z.string().min(1).max(256).regex(/^(?!-)(?:[^/\s\p{C}#]+\/)*[^/\s\p{C}#]+$/u),
    options: t3OptionsSchema.optional(),
    allowedWorkspaceRoots: z.array(runtimeFile).min(1).readonly(),
    assignedWorktrees: z.object({
      projectId: z.string().uuid(),
      issueIds: z.array(z.string().uuid()).min(1).readonly(),
      source: runtimeFile,
      parent: runtimeFile,
    }).strict().readonly().optional(),
    instructionsFilePath: nixStoreFile.optional(),
  }).strict(),
]);
export type AtlasAdmission = Readonly<z.infer<typeof atlasAdmissionSchema>>;
export type AtlasT3CodeAdmission = Extract<AtlasAdmission, { adapterType: "t3code_local" }>;
export type AtlasSshAdmission = Exclude<AtlasAdmission, AtlasT3CodeAdmission>;

export function isAtlasT3CodeAdmission(binding: AtlasAdmission): binding is AtlasT3CodeAdmission {
  return binding.adapterType === "t3code_local";
}
function admissionProduct(binding: AtlasAdmission): "canicode" | "m3" | "t3" | null {
  if (!isAtlasT3CodeAdmission(binding)) return null;
  try {
    return nativeProduct(binding.command, {}, binding.product);
  } catch {
    return null;
  }
}
const atlasExecutionPolicySchema = z.object({
  admissions: z.array(atlasAdmissionSchema),
  m3AdmissionPrivateKeyFile: runtimeFile.optional(),
  canicodeAdmissionPrivateKeyFile: runtimeFile.optional(),
}).strict()
  .refine(({ admissions }) => new Set(admissions.map(({ agentId }) => agentId)).size === admissions.length)
  .refine(({ admissions }) => admissions.every(binding => {
    if (!isAtlasT3CodeAdmission(binding)) return true;
    const product = admissionProduct(binding);
    return product !== null && (product === "canicode"
      || (binding.canicodeEnvironmentId === undefined && binding.assignedWorktrees === undefined));
  }), "Contradictory Atlas daemon product configuration")
  .refine(({ admissions, m3AdmissionPrivateKeyFile }) => m3AdmissionPrivateKeyFile !== undefined
    || !admissions.some(binding => {
      const product = admissionProduct(binding);
      return product !== null && product !== "canicode";
    }), {
      path: ["m3AdmissionPrivateKeyFile"], error: "Pinned M3 admissions require m3AdmissionPrivateKeyFile",
    })
  .refine(({ admissions, canicodeAdmissionPrivateKeyFile }) => canicodeAdmissionPrivateKeyFile !== undefined
    || !admissions.some(binding => admissionProduct(binding) === "canicode"), {
      path: ["canicodeAdmissionPrivateKeyFile"], error: "Pinned Canicode admissions require canicodeAdmissionPrivateKeyFile",
    });

const inheritedEnvironment = [
  "PATH", "HOME", "LANG", "LC_ALL", "TZ", "TMPDIR", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME",
  "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "LD_LIBRARY_PATH", "SSL_CERT_FILE", "NIX_SSL_CERT_FILE",
];
const explicitOperationalEnvironment = /^(?:PAPERCLIP_(?:LOG_LEVEL|SERVER_METRICS|AUTH_RATE_LIMIT_ENABLED|ENABLE_COMPANY_DELETION|CHAT_WEBHOOK_PUBLIC_URL|HIDDEN_SETTINGS|SETTING_DEFAULTS|BUNDLED_PLUGIN_ROOT)|(?:PAPERCLIP_(?:GIT_RESTORE_POINTS?|WORKSPACE|GIT_CACHE_EXPIRATION|GIT_BASE_EXPIRATION|SKILL_VERSION|NATIVE_HARNESS_BACKUP|TASK_DIRECTORY)|HEARTBEAT_SCHEDULER)_[A-Z0-9_]+)$/;
const nonSecretAwsEnvironment = ["PAPERCLIP_SECRETS_AWS_DEPLOYMENT_ID", "PAPERCLIP_SECRETS_AWS_KMS_KEY_ID", "AWS_REGION"];
const nonSecretGitConfigEnvironment = /^GIT_CONFIG_(?:COUNT|(?:KEY|VALUE)_[0-9]+)$/;
const reservedEnvironment = /^(?:PORT$|HOST$|PAPERCLIP_BIND|PAPERCLIP_PORT$|PAPERCLIP_(?:DECLARATIVE_)?MANAGED_CONFIG$|DATABASE_URL|BETTER_AUTH_|AWS_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)(?:_|$))/i;
const secretEnvironment = (name: string) => SECRET_PAYLOAD_KEY_RE.test(name.replace(/[_-](?:FILE|PATH)$/i, ""))
  || /SECRET|TOKEN|PASSWORD|PASSWD|COOKIE|CREDENTIAL|(?:^|_)KEY/i.test(name)
  || /(?:^|_)JWT(?:_|$)/i.test(name);
const explicitEnvironmentName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).refine(name =>
  !reservedEnvironment.test(name) && (nonSecretAwsEnvironment.includes(name) || nonSecretGitConfigEnvironment.test(name) || (!secretEnvironment(name)
    && (inheritedEnvironment.includes(name) || explicitOperationalEnvironment.test(name)
      || !/^(?:PAPERCLIP_|DATABASE_|NODE_|LD_|DYLD_|BASH_ENV$|ENV$|BASH_FUNC_|GIT_CONFIG_)/i.test(name)))),
  "Extra environment must not declare credentials or reserved runtime variables");

export const deploymentDescriptorSchema = z.object({
  version: z.literal(1),
  home: runtimeFile,
  instance: z.string().regex(/^[a-z][a-z0-9_-]{0,30}$/),
  executionProfile: z.enum(["trusted-local", "remote-only", "atlas-ssh"]).optional(),
  atlasExecutionPolicy: atlasExecutionPolicySchema.optional(),
  configFile: z.string(),
  apiUrl: z.string().url().optional(),
  managedConfigFile: z.string().min(1).optional(),
  manifestFile: z.string().optional(),
  extraEnv: z.array(explicitEnvironmentName).optional(),
  backupRetention: instanceGeneralSettingsSchema.shape.backupRetention.removeDefault().strict().optional(),
  credentialFiles: z.record(credentialName, runtimeFile).default({}),
  serverCredentials: z.object({
    auth: runtimeFile.optional(),
    oidc: runtimeFile.optional(),
    database: runtimeFile.optional(),
    migration: runtimeFile.optional(),
    encryption: runtimeFile.optional(),
    decisionSigning: runtimeFile.optional(),
    toolActionSigning: runtimeFile.optional(),
    agentJwt: runtimeFile.optional(),
  }).strict().default({}),
  embedded: z.object({
    user: z.string().regex(/^[a-z_][a-z0-9_-]{0,62}$/),
    database: z.string().regex(/^[a-z_][a-z0-9_-]{0,62}$/),
    passwordFile: runtimeFile,
  }).strict().optional(),
  bootstrap: z.object({ email: z.string().email(), name: z.string().min(1), passwordFile: runtimeFile }).strict().optional(),
}).strict().refine((d) => d.executionProfile === "atlas-ssh"
  ? d.atlasExecutionPolicy !== undefined && d.atlasExecutionPolicy.admissions.every(
    (binding) => isAtlasT3CodeAdmission(binding) || Object.hasOwn(d.credentialFiles, binding.privateKeyCredential))
  : d.atlasExecutionPolicy === undefined);
export type DeploymentDescriptor = z.infer<typeof deploymentDescriptorSchema>;

let atlasDeployment: {
  readonly admissions: readonly AtlasAdmission[];
  readonly home: string;
  readonly credentialFiles: Readonly<Record<string, string>>;
  readonly m3AdmissionPrivateKeyFile?: string;
  readonly canicodeAdmissionPrivateKeyFile?: string;
  readonly nativePolicy?: Readonly<{ executable?: string; file?: string }>;
} | null = null;
export function atlasExecutionPolicy() {
  return atlasDeployment;
}

export function atlasLocalWritableRoots(admissions: readonly AtlasAdmission[]): string[] {
  return [...new Set(admissions.filter(isAtlasT3CodeAdmission).flatMap(binding => binding.allowedWorkspaceRoots))];
}

export class UnqualifiedRemoteExecutionError extends Error {
  constructor() {
    super("Paperclip remote-only execution is not yet qualified; refusing startup before adapter/plugin loading or database mutation.");
  }
}

const publicDeploymentErrors = {
  archivedSchedule: "Cannot reconcile an archived schedule trigger; restore it before declaring it",
  pinnedAtlasSkills: "Declared skills are unsupported for pinned Atlas agents",
  pinnedAtlasHostAuth: "Pinned Atlas SSH environments require useHostAuth to be true or omitted",
  attachedSkill: "Cannot adopt a source-owned skill; detach it from its source before declaring it",
  diskBackedSkill: "Cannot adopt a local_path skill; copy its content into a new declared skill instead",
  agentCredentialProvider: "Declared agent credentials require secrets.provider to be local_encrypted",
  invalidManagedConfig: "Cannot read deployment managed config JSON or it does not match the managed config contract",
  missingM3SigningKey: "Pinned M3 admissions require m3AdmissionPrivateKeyFile",
  invalidM3SigningKey: "Pinned M3 could not read a protected Ed25519 admission private key file",
  shortAgentJwt: "Agent JWT signing secret must contain at least 32 characters",
  shortDecisionSigning: "Decision signing secret must contain at least 32 characters",
  shortToolActionSigning: "Tool action signing secret must contain at least 32 characters",
  instanceMismatch: "Database belongs to another deployment instance",
  ownerMismatch: "Deployment owner changed; an explicit ownership handoff is required",
  migrationNamespaceMismatch: "The application and migration connections must resolve the same deployment schema and relations",
  migrationJournalMismatch: "The database must have at most one migration journal, belonging to the deployment schema",
  shortAuth: "Authentication signing secret must contain at least 32 characters",
} as const;

export class DeploymentPolicyError extends Error {
  constructor(readonly policy: keyof typeof publicDeploymentErrors) {
    super(publicDeploymentErrors[policy]);
  }
}

export function assertDeploymentIdentity(
  general: Record<string, unknown> | undefined, instance: string, owner: string | undefined,
) {
  if (general && general.instance !== instance) throw new DeploymentPolicyError("instanceMismatch");
  if (owner !== undefined && general?.owner && general.owner !== owner) throw new DeploymentPolicyError("ownerMismatch");
}

type ControllerCredential = "auth" | "oidc" | "database" | "migration" | "agentJwt" | "decisionSigning" | "toolActionSigning";
let serverCredentials: Partial<Record<ControllerCredential, string>> = {};
export function deploymentServerCredential(name: keyof typeof serverCredentials) {
  return process.env.PAPERCLIP_DECLARATIVE === "true" ? serverCredentials[name] : undefined;
}

export function readJson(file: string): unknown {
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch { throw new Error("Deployment JSON could not be read or parsed"); }
}

function rejectUnknown(value: unknown, schema: z.ZodType, path: string[] = []): void {
  let current = schema;
  while (current instanceof z.ZodOptional || current instanceof z.ZodDefault || current instanceof z.ZodPrefault) {
    current = current.unwrap() as z.ZodType;
  }
  if (!(current instanceof z.ZodObject) || !value || typeof value !== "object" || Array.isArray(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const childSchema = current.shape[key];
    if (!childSchema) throw new Error(`Unsupported deployment config field: ${[...path, key].join(".")}`);
    rejectUnknown(child, childSchema, [...path, key]);
  }
}

export function validateDeploymentConfig(raw: unknown) {
  rejectUnknown(raw, paperclipConfigSchema);
  const parsed = paperclipConfigSchema.safeParse(raw);
  if (!parsed.success) throw new Error("Invalid deployment application configuration");
  return parsed.data;
}

export function assertDeclaredAgentCredentialProvider(
  manifest: z.output<typeof deploymentManifestSchema>, provider: string | undefined,
) {
  if (provider !== undefined && provider !== "local_encrypted"
    && Object.values(manifest.agents).some(agent => Object.keys(agent.credentials).length > 0)) {
    throw new DeploymentPolicyError("agentCredentialProvider");
  }
}

export function loadDeploymentDescriptor(file: string): DeploymentDescriptor {
  const parsed = deploymentDescriptorSchema.safeParse(readJson(file));
  if (!parsed.success) {
    if (parsed.error.issues.some(issue => issue.path.length === 2
      && issue.path[0] === "atlasExecutionPolicy" && issue.path[1] === "m3AdmissionPrivateKeyFile" && issue.code === "custom"
      && issue.message === publicDeploymentErrors.missingM3SigningKey)) {
      throw new DeploymentPolicyError("missingM3SigningKey");
    }
    throw new Error("Invalid deployment descriptor");
  }
  const descriptor = parsed.data;
  if (descriptor.executionProfile === "remote-only") throw new UnqualifiedRemoteExecutionError();
  const config = validateDeploymentConfig(readJson(descriptor.configFile));
  if (descriptor.executionProfile === "atlas-ssh" && config.server.deploymentMode !== "authenticated") {
    throw new Error("Atlas SSH requires authenticated Board access");
  }
  if (config.database.connectionString) throw new Error("Database connections must use runtime credential files");
  if (descriptor.manifestFile) {
    const manifest = deploymentManifestSchema.safeParse(readJson(descriptor.manifestFile));
    if (!manifest.success) throw new Error("Invalid deployment manifest");
    assertDeclaredAgentCredentialProvider(manifest.data, config.secrets?.provider);
  }
  if (!descriptor.serverCredentials.auth) {
    throw new Error("Deployment requires a signing credential for authentication and scoped agent tokens");
  }
  if (config.database.mode === "postgres" && !descriptor.serverCredentials.database) {
    throw new Error("External PostgreSQL requires a database credential file");
  }
  if (config.database.mode === "embedded-postgres" && !descriptor.embedded) {
    throw new Error("Embedded deployment requires a database identity and password file");
  }
  if (config.database.mode === "embedded-postgres" && (descriptor.serverCredentials.database || descriptor.serverCredentials.migration)) {
    throw new Error("Embedded deployment cannot declare external database or migration credentials");
  }
  return descriptor;
}

export function embeddedDeploymentIdentity() {
  const file = process.env.PAPERCLIP_DEPLOYMENT_FILE;
  const embedded = file ? loadDeploymentDescriptor(file).embedded : undefined;
  const user = embedded?.user ?? "paperclip";
  const database = embedded?.database ?? "paperclip";
  const password = embedded ? readCredential(embedded.passwordFile).trimEnd() : "paperclip";
  if (embedded && password.length < 16) throw new Error("Embedded database password requires at least 16 characters");
  return { user, database, password,
    url: (port: number, db = database) => `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:${port}/${encodeURIComponent(db)}` };
}

export function deploymentEnvironment(d: DeploymentDescriptor, inherited: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of inheritedEnvironment) if (inherited[key] !== undefined) env[key] = inherited[key];
  for (const name of d.extraEnv ?? []) {
    if (explicitEnvironmentName.safeParse(name).success && inherited[name] !== undefined) env[name] = inherited[name];
  }
  Object.assign(env, {
    NODE_ENV: "production", PAPERCLIP_HOME: d.home, PAPERCLIP_INSTANCE_ID: d.instance,
    PAPERCLIP_CONFIG: d.configFile, PAPERCLIP_DECLARATIVE: "true",
    PAPERCLIP_MIGRATION_PROMPT: "never", PAPERCLIP_MIGRATION_AUTO_APPLY: "true",
  });
  if (d.apiUrl) env.PAPERCLIP_API_URL = d.apiUrl;
  if (d.managedConfigFile) {
    try {
      env.PAPERCLIP_DECLARATIVE_MANAGED_CONFIG = readFileSync(d.managedConfigFile, "utf8");
      parseManagedConfigEnv(env);
    } catch {
      throw new DeploymentPolicyError("invalidManagedConfig");
    }
  }
  const credentials: typeof serverCredentials = {};
  for (const name of ["auth", "oidc", "database", "migration"] as const) {
    const file = d.serverCredentials[name];
    if (file) credentials[name] = readCredential(file).trimEnd();
  }
  if (credentials.auth !== undefined && credentials.auth.trim().length < 32) throw new DeploymentPolicyError("shortAuth");
  for (const [name, policy] of [
    ["agentJwt", "shortAgentJwt"],
    ["decisionSigning", "shortDecisionSigning"],
    ["toolActionSigning", "shortToolActionSigning"],
  ] as const) {
    const file = d.serverCredentials[name];
    if (!file) continue;
    const secret = readCredential(file).trim();
    if (secret.length < 32) throw new DeploymentPolicyError(policy);
    credentials[name] = secret;
  }
  if (d.serverCredentials.encryption) {
    readCredential(d.serverCredentials.encryption);
    env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = d.serverCredentials.encryption;
  }
  const { m3AdmissionPrivateKeyFile, canicodeAdmissionPrivateKeyFile } = d.atlasExecutionPolicy ?? {};
  for (const admissionKeyFile of [m3AdmissionPrivateKeyFile, canicodeAdmissionPrivateKeyFile]) {
    if (!admissionKeyFile) continue;
    try {
      if (createPrivateKey(readCredential(admissionKeyFile, true)).asymmetricKeyType !== "ed25519") throw new Error();
    } catch {
      throw new DeploymentPolicyError("invalidM3SigningKey");
    }
  }
  atlasDeployment = d.executionProfile === "atlas-ssh" ? Object.freeze({
    home: d.home,
    // Install the gate for every deployment, even when either pin is absent.
    // Uncommissioned controllers can still inspect and settle historical runs.
    nativePolicy: Object.freeze({
      executable: z.string().regex(/^\/nix\/store\/[0-9a-df-np-sv-z]{32}-[A-Za-z0-9._+?=-]+\/bin\/canicode-native$/).optional().parse(env.CANICODE_PAPERCLIP_NATIVE),
      file: nixStoreFile.optional().parse(env.CANICODE_PAPERCLIP_POLICY),
    }),
    admissions: Object.freeze(d.atlasExecutionPolicy!.admissions.map(binding => {
      if (!isAtlasT3CodeAdmission(binding)) return Object.freeze({ ...binding });
      const allowedWorkspaceRoots = Object.freeze(binding.allowedWorkspaceRoots.map(root => {
        const canonical = runtimeFile.parse(realpathSync(root));
        if (!statSync(canonical).isDirectory()) throw new Error(`Atlas workspace root is not a directory: ${root}`);
        return canonical;
      }));
      return Object.freeze({
        ...binding, allowedWorkspaceRoots,
        ...(binding.options ? { options: Object.freeze({ ...binding.options }) } : {}),
      });
    })),
    credentialFiles: Object.freeze({ ...d.credentialFiles }),
    ...(m3AdmissionPrivateKeyFile ? { m3AdmissionPrivateKeyFile } : {}),
    ...(canicodeAdmissionPrivateKeyFile ? { canicodeAdmissionPrivateKeyFile } : {}),
  }) : null;
  serverCredentials = credentials;
  return env;
}

/** Reads a declared instance credential file at use time; the value is never stored in the database. */
export function deploymentExecutionCredential(name: string): string {
  const file = process.env.PAPERCLIP_DEPLOYMENT_FILE;
  if (process.env.PAPERCLIP_DECLARATIVE !== "true" || !file) {
    throw new Error("Declared execution credentials are available only to a declarative deployment");
  }
  const raw = readJson(file) as { credentialFiles?: unknown };
  const credentialFiles = deploymentDescriptorSchema.shape.credentialFiles.parse(raw.credentialFiles ?? {});
  const path = credentialFiles[name];
  if (!path) throw new Error("Missing declared execution credential");
  return readCredential(path);
}
