import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants, existsSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { readT3Options, resolveT3Options } from "@paperclipai/adapter-t3code-local/options";
import { canonicalT3Workspace, nativeProduct, pinnedNativeHomeEnv } from "@paperclipai/adapter-t3code-local/server";
import { parseObject } from "../../adapters/utils.js";
import { issues, projects, projectWorkspaces, type Db, type agents } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { readRemoteWorkspaceAuthority, type Environment, type ExecutionWorkspace } from "@paperclipai/shared";
import { atlasExecutionPolicy, atlasLocalWritableRoots, isAtlasT3CodeAdmission, readCredential, type AtlasAdmission, type AtlasSshAdmission, type AtlasT3CodeAdmission } from "../../deployment/runtime.js";
import { forbidden } from "../../errors.js";
import { checkCanicodeCapacity, evaluateCanicode, withinCanicodeAssignment } from "./canicode-policy.js";
import { AtlasM3CheckoutBusyError, type environmentService } from "../environments.js";
import type { executionWorkspaceService } from "../execution-workspaces.js";
import { resolveProjectDefaultWorkspaceId } from "../project-default-workspace.js";
import {
  applyDefaultIsolatedExecutionWorkspacePolicy, gateProjectExecutionWorkspacePolicy,
  parseIssueExecutionWorkspaceSettings, parseProjectExecutionWorkspacePolicy, resolveExecutionWorkspaceMode,
} from "../execution-workspace-policy.js";
import { instanceSettingsService } from "../instance-settings.js";
import { resolveHomeAwarePath } from "../../home-paths.js";
import {
  findRegisteredGitWorktreeByBranch, renderWorkspaceTemplate, resolveGitOwnerRepoRoot, resolveGitWorktreeParent,
  sanitizedWorkspaceGit, sanitizeBranchName,
  type ExecutionWorkspaceAgentRef, type ExecutionWorkspaceIssueRef,
} from "../workspace-runtime.js";

type Agent = Pick<typeof agents.$inferSelect, "id" | "companyId" | "adapterType" | "adapterConfig" | "runtimeConfig" | "defaultEnvironmentId">;

const ATLAS_T3_CONFIG_KEYS = ["command", "provider", "model", "effort", "options", "timeoutSec", "graceSec", "instructionsFilePath", "cwd", "env"];
const execFileAsync = promisify(execFile);

export function pinnedAtlasT3Config(binding: AtlasT3CodeAdmission, saved: Record<string, unknown>, dispatchCwd?: string) {
  return {
    command: binding.command, provider: binding.provider, model: binding.model,
    ...(binding.options ? { options: { ...binding.options } } : {}),
    ...(binding.instructionsFilePath ? { instructionsFilePath: binding.instructionsFilePath } : {}),
    ...(typeof saved.timeoutSec === "number" ? { timeoutSec: saved.timeoutSec } : {}),
    ...(typeof saved.graceSec === "number" ? { graceSec: saved.graceSec } : {}),
    cwd: dispatchCwd ?? (typeof saved.cwd === "string" ? saved.cwd : binding.allowedWorkspaceRoots[0]!),
    ...(dispatchCwd === undefined ? {} : { allowedWorkspaceRoots: binding.allowedWorkspaceRoots, enforcePinnedSession: true }),
    env: pinnedNativeHomeEnv(binding.command, binding.baseDir, binding.product),
  };
}

export function atlasSignedAdmissionConfig(binding: AtlasT3CodeAdmission) {
  const product = nativeProduct(binding.command, {}, binding.product);
  const policy = atlasExecutionPolicy();
  return {
    product,
    launcherExcludedWorkspaceRoots: atlasLocalWritableRoots(policy?.admissions ?? []),
    admissionPrivateKeyFile: product === "canicode" ? policy?.canicodeAdmissionPrivateKeyFile : policy?.m3AdmissionPrivateKeyFile,
    ...(product === "canicode" ? { canicodeEnvironmentId: binding.canicodeEnvironmentId } : {}),
  };
}

function matchesAtlasT3Config(binding: AtlasT3CodeAdmission, config: Record<string, unknown>, dispatch: boolean) {
  const { allowedWorkspaceRoots, enforcePinnedSession, ...saved } = config;
  if (dispatch
    ? allowedWorkspaceRoots !== binding.allowedWorkspaceRoots || enforcePinnedSession !== true
    : Object.hasOwn(config, "allowedWorkspaceRoots") || Object.hasOwn(config, "enforcePinnedSession")) return false;
  if (config.provider !== binding.provider || config.model !== binding.model ||
      config.instructionsFilePath !== binding.instructionsFilePath ||
      !Object.keys(saved).every((key) => ATLAS_T3_CONFIG_KEYS.includes(key)) ||
      (config.cwd !== undefined && (typeof config.cwd !== "string" || !path.isAbsolute(config.cwd) || config.cwd.includes("\0")))) return false;
  const actualOptions = resolveT3Options(config);
  if (actualOptions === null || JSON.stringify(actualOptions) !== JSON.stringify(readT3Options(binding.options))) return false;
  if (config.env === undefined) return !dispatch;
  const env = pinnedNativeHomeEnv(binding.command, binding.baseDir, binding.product);
  // A server URL is not pinned by this admission; do not accept it as an override.
  return typeof config.env === "object" && config.env !== null && Object.getPrototypeOf(config.env) === Object.prototype &&
    (!dispatch || Object.keys(config.env).length === Object.keys(env).length) &&
    Object.entries(config.env).every(([key, value]) => Object.hasOwn(env, key) && env[key] === value);
}

function requireAtlasT3Workspace(binding: AtlasT3CodeAdmission, cwd: string) {
  const canonical = canonicalT3Workspace(cwd, binding.allowedWorkspaceRoots);
  if (canonical) return canonical;
  throw forbidden("Atlas M3 workspace must be an existing directory inside an allowed workspace root");
}

export interface AtlasT3WorkspaceSelection {
  issue: Pick<typeof issues.$inferSelect, "projectId" | "projectWorkspaceId" | "executionWorkspaceId" | "workspaceBindingRevision">
    & { settings: unknown; intent: typeof issues.$inferSelect.workspaceSelection } | undefined;
  projectId: string | null;
  projectWorkspaceId: string | null;
  canonicalSourcePath: string;
  cwd: string;
  checkoutKey: string;
  strategy: "git_worktree" | "project_primary";
  taskDirectory?: boolean;
  worktreeParentDir: string | null;
  gitOwnerRoot: string | null;
  baseRef: string | null;
  branchTemplate: string | null;
}

const SAFE_TASK_DIR_SEGMENT = /^[a-zA-Z0-9_-]+$/;

async function isInsideGitCheckout(canonicalDir: string): Promise<boolean> {
  // Reject any ancestor containing a `.git` entry (even a broken gitfile or symlink)
  // before trusting `git rev-parse` returning "not a git repository".
  let cursor = canonicalDir;
  for (;;) {
    try {
      await fs.lstat(path.join(cursor, ".git"));
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return true;
      }
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  try {
    const git = sanitizedWorkspaceGit(["rev-parse", "--show-toplevel"], { ...process.env, LC_ALL: "C" });
    const { stdout } = await execFileAsync("git", git.args, { cwd: canonicalDir, env: git.env, timeout: 30_000 });
    return Boolean(stdout.trim());
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    // Only "not a git repository" proves the path is outside Git.
    if (failure.stderr?.startsWith("fatal: not a git repository")) {
      return false;
    }
    return true;
  }
}

function assertPrivateOwnedDirectory(stat: Awaited<ReturnType<typeof fs.lstat>>, label: string) {
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw forbidden(`${label} contains a symlink or non-directory component`);
  }
  const expectedUid = typeof process.getuid === "function" ? process.getuid() : null;
  if (expectedUid !== null && stat.uid !== expectedUid) {
    throw forbidden(`${label} is not owned by the controller user`);
  }
  if ((Number(stat.mode) & 0o777) !== 0o700) {
    throw forbidden(`${label} must have private (0700) permissions`);
  }
}

function assertControllerOwnedNonWritableRoot(stat: Awaited<ReturnType<typeof fs.lstat>>, label: string) {
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw forbidden(`${label} contains a symlink or non-directory component`);
  }
  const expectedUid = typeof process.getuid === "function" ? process.getuid() : null;
  if (expectedUid !== null && stat.uid !== expectedUid) {
    throw forbidden(`${label} is not owned by the controller user`);
  }
  if ((Number(stat.mode) & 0o022) !== 0) {
    throw forbidden(`${label} must not be group- or world-writable`);
  }
}

async function resolveAtlasTaskDirectoryPath(
  binding: AtlasT3CodeAdmission,
  canonicalRoot: string,
  issueId: string,
): Promise<string> {
  if (!SAFE_TASK_DIR_SEGMENT.test(binding.companyId) || !SAFE_TASK_DIR_SEGMENT.test(issueId)) {
    throw forbidden("Atlas isolated task directory requires valid company and issue identifiers");
  }
  const root = requireAtlasT3Workspace(binding, canonicalRoot);
  assertControllerOwnedNonWritableRoot(await fs.lstat(root), "Atlas isolated task directory root");
  if (await isInsideGitCheckout(root)) {
    throw forbidden("Atlas isolated task directories cannot be placed inside a Git repository checkout");
  }
  let current = root;
  for (const segment of ["isolated-tasks", binding.companyId, issueId]) {
    current = path.join(current, segment);
    try {
      const stat = await fs.lstat(current);
      assertPrivateOwnedDirectory(stat, "Atlas isolated task directory");
      if (await isInsideGitCheckout(current)) {
        throw forbidden("Atlas isolated task directories cannot be placed inside a Git repository checkout");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
  }
  return path.join(root, "isolated-tasks", binding.companyId, issueId);
}

export async function materializeAtlasTaskDirectory(
  binding: AtlasT3CodeAdmission,
  canonicalRoot: string,
  issueId: string,
): Promise<string> {
  const target = await resolveAtlasTaskDirectoryPath(binding, canonicalRoot, issueId);
  const root = requireAtlasT3Workspace(binding, canonicalRoot);
  const dirOpenFlags = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW;
  let parentHandle = await fs.open(root, dirOpenFlags);
  try {
    assertControllerOwnedNonWritableRoot(await parentHandle.stat(), "Atlas isolated task directory root");
    let current = root;
    for (const segment of ["isolated-tasks", binding.companyId, issueId]) {
      // On Linux, bind mkdir and open directly to the already-opened verified parent directory
      // descriptor (/proc/self/fd/<fd>) so a concurrent rename/symlink swap on an ancestor
      // cannot direct creation outside the controller-allowed root.
      const basePath = process.platform === "linux" ? `/proc/self/fd/${parentHandle.fd}` : current;
      if (process.platform !== "linux") {
        if (await fs.realpath(current) !== current || requireAtlasT3Workspace(binding, current) !== current) {
          throw forbidden("Atlas isolated task directory parent escaped its controller-allowed root");
        }
      }
      const nextRelative = path.join(basePath, segment);
      await fs.mkdir(nextRelative, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      const childHandle = await fs.open(nextRelative, dirOpenFlags);
      try {
        assertPrivateOwnedDirectory(await childHandle.stat(), "Atlas isolated task directory");
      } catch (error) {
        await childHandle.close();
        throw error;
      }
      await parentHandle.close();
      parentHandle = childHandle;
      current = path.join(current, segment);
      if (await isInsideGitCheckout(current)) {
        throw forbidden("Atlas isolated task directories cannot be placed inside a Git repository checkout");
      }
    }
  } finally {
    await parentHandle.close().catch(() => undefined);
  }
  const canonical = requireAtlasT3Workspace(binding, target);
  if (canonical !== target) {
    throw forbidden("Atlas isolated task directory escaped its controller-allowed root");
  }
  if (await isInsideGitCheckout(canonical)) {
    throw forbidden("Atlas isolated task directories cannot be placed inside a Git repository checkout");
  }
  return canonical;
}

async function atlasM3FreshWorktreeDestination(
  binding: AtlasT3CodeAdmission, workspace: AtlasT3WorkspaceSelection,
  issue: ExecutionWorkspaceIssueRef | null, agent: ExecutionWorkspaceAgentRef,
  attempted?: AtlasM3CheckoutBusyError["freshWorktree"],
) {
  const branch = sanitizeBranchName(renderWorkspaceTemplate(workspace.branchTemplate || "{{issue.identifier}}-{{slug}}", {
    issue, agent, projectId: workspace.projectId, repoRef: workspace.baseRef,
  }));
  const configuredDestination = attempted?.configuredDestination ?? await resolveAtlasWorktreePath(binding,
    path.join(resolveGitWorktreeParent(workspace.gitOwnerRoot!, workspace.worktreeParentDir), branch));
  let registeredDestination = attempted?.registeredDestination;
  if (registeredDestination === undefined) {
    // Realization checks directoryExists(configuredDestination) before consulting
    // registered branch worktrees (workspace-runtime.ts:3782-3808).
    const configuredExists = await fs.stat(configuredDestination).then(stat => stat.isDirectory()).catch(() => false);
    if (configuredExists) {
      registeredDestination = null;
    } else {
      const registered = await findRegisteredGitWorktreeByBranch(workspace.gitOwnerRoot!, branch, true);
      registeredDestination = registered ? canonicalT3Workspace(registered, binding.allowedWorkspaceRoots) : null;
    }
  }
  return { branch, configuredDestination, registeredDestination };
}

export async function atlasM3WorkspaceWaitBinding(
  binding: AtlasT3CodeAdmission, issueId: string | null, workspace: AtlasT3WorkspaceSelection,
  issue: ExecutionWorkspaceIssueRef | null, agent: ExecutionWorkspaceAgentRef,
  attempted?: AtlasM3CheckoutBusyError["freshWorktree"],
) {
  const fresh = workspace.strategy === "git_worktree" && !workspace.issue?.executionWorkspaceId
    ? await atlasM3FreshWorktreeDestination(binding, workspace, issue, agent, attempted)
    : null;
  const freshDestination = fresh ? [fresh.branch, fresh.configuredDestination, fresh.registeredDestination] : null;
  return createHash("sha256").update(JSON.stringify([binding.environmentId, issueId, workspace, freshDestination])).digest("hex");
}

// For linked worktrees this is the individual checkout, not its Git owner.
export async function atlasM3CheckoutKey(canonicalCwd: string, allowMissing = false): Promise<string> {
  let gitRoot: string;
  try {
    const git = sanitizedWorkspaceGit(["rev-parse", "--show-toplevel"], { ...process.env, LC_ALL: "C" });
    const { stdout } = await execFileAsync("git", git.args, { cwd: canonicalCwd, env: git.env, timeout: 30_000 });
    gitRoot = stdout.replace(/\n$/, "");
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    if (failure.stderr?.startsWith("fatal: not a git repository") ||
        failure.stderr?.startsWith("fatal: this operation must be run in a work tree") ||
        (allowMissing && failure.code === "ENOENT" && !existsSync(canonicalCwd))) return canonicalCwd;
    throw error;
  }
  return realpathSync(gitRoot);
}

export async function assertAtlasLinkedWorktree(cwd: string, gitOwnerRoot: string) {
  if (cwd === gitOwnerRoot || !(await fs.lstat(path.join(cwd, ".git")).catch(() => null))?.isFile()
      || await atlasM3CheckoutKey(cwd).catch(() => null) !== cwd
      || await resolveGitOwnerRepoRoot(cwd, true).catch(() => null) !== gitOwnerRoot) {
    throw forbidden("Atlas M3 requires a real linked Git worktree of the selected source repository");
  }
  const gitDirCommand = sanitizedWorkspaceGit(["rev-parse", "--absolute-git-dir"]);
  const { stdout: gitDirOutput } = await execFileAsync("git", gitDirCommand.args, {
    cwd, env: gitDirCommand.env, timeout: 30_000,
  });
  const gitDir = gitDirOutput.replace(/\n$/, "");
  const backPointer = await fs.readFile(path.join(gitDir, "gitdir"), "utf8")
    .then(pointer => fs.realpath(path.resolve(gitDir, pointer.replace(/\n$/, ""))))
    .catch(() => null);
  if (backPointer !== path.join(cwd, ".git")) {
    throw forbidden("Atlas M3 requires a real linked Git worktree whose registration points back to its checkout");
  }
  const git = sanitizedWorkspaceGit(["worktree", "list", "--porcelain", "-z"]);
  const { stdout } = await execFileAsync("git", git.args, { cwd, env: git.env, timeout: 30_000 });
  if (!stdout.split("\0\0").slice(1).some(entry => entry.startsWith(`worktree ${cwd}\0`))) {
    throw forbidden("Atlas M3 requires a real linked Git worktree registered with the selected source repository");
  }
}

async function resolveAllowedAtlasCanicodePinnedBases(gitOwnerRoot: string, projectBase: string): Promise<Set<string>> {
  const readGit = async (args: string[]) => {
    const git = sanitizedWorkspaceGit(args);
    const { stdout } = await execFileAsync("git", git.args, { cwd: gitOwnerRoot, env: git.env, timeout: 30_000 });
    return stdout.trim();
  };
  const [base, heads] = await Promise.all([
    readGit(["rev-parse", "--verify", "--end-of-options", `${projectBase}^{commit}`]),
    readGit(["for-each-ref", "--format=%(objectname)", "refs/remotes/origin/auto/canicode-*"]),
  ]);
  const allowed = new Set([base]);
  if (heads) for (const head of heads.split("\n")) allowed.add(head);
  return allowed;
}

export async function resolveAtlasT3Workspace(
  db: Db, binding: AtlasT3CodeAdmission, issueId: string | null,
  workspaces: Pick<ReturnType<typeof executionWorkspaceService>, "getStoredById">,
): Promise<{
  identity: AtlasT3WorkspaceSelection;
  worktree: ExecutionWorkspace | null;
  issueRef: ExecutionWorkspaceIssueRef | null;
  repoUrl: string | null;
  repoRef: string | null;
}> {
  const [selectedIssue] = issueId ? await db.select({
    binding: {
      projectId: issues.projectId, projectWorkspaceId: issues.projectWorkspaceId,
      executionWorkspaceId: issues.executionWorkspaceId, workspaceBindingRevision: issues.workspaceBindingRevision,
      settings: issues.executionWorkspaceSettings, intent: issues.workspaceSelection,
    },
    assignee: issues.assigneeAgentId, status: issues.status,
    issueRef: { id: issues.id, identifier: issues.identifier, title: issues.title },
  }).from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, binding.companyId))) : [];
  const issue = selectedIssue?.binding;
  if (issueId && !issue) throw forbidden("Atlas M3 issue workspace binding is unavailable");
  const scope = binding.assignedWorktrees;
  if (scope && (!withinCanicodeAssignment(binding, issue?.projectId ?? null, issueId)
      || selectedIssue?.assignee !== binding.agentId || !["todo", "in_progress"].includes(selectedIssue.status))) {
    throw forbidden("Canicode requires a current commissioned assignment");
  }
  let worktree: ExecutionWorkspace | null = null;
  if (issue?.executionWorkspaceId) {
    worktree = await workspaces.getStoredById(binding.companyId, issue.executionWorkspaceId);
    if (!worktree || worktree.status !== "active" || worktree.strategyType !== "git_worktree"
      || (worktree.providerType !== "git_worktree" && worktree.providerType !== "local_fs")
      || readRemoteWorkspaceAuthority(worktree.metadata)) {
      throw forbidden("Atlas M3 requires a bound local git worktree");
    }
  }
  if (scope && worktree && (worktree.projectId !== scope.projectId || worktree.sourceIssueId !== issueId
      || worktree.mode !== "isolated_workspace")) {
    throw forbidden("Canicode worktree does not belong to this assignment");
  }
  const projectId = worktree?.projectId ?? issue?.projectId ?? null;
  const taskDirectory = !worktree && !issue?.projectWorkspaceId && issue?.intent?.selection?.kind === "task_directory";
  const sourceId = worktree?.projectWorkspaceId ?? issue?.projectWorkspaceId ??
    (projectId && !taskDirectory ? await resolveProjectDefaultWorkspaceId(db, { companyId: binding.companyId, projectId }) : null);
  const [source] = sourceId ? await db.select().from(projectWorkspaces).where(and(
    eq(projectWorkspaces.companyId, binding.companyId), eq(projectWorkspaces.id, sourceId),
  )).limit(1) : [];
  if (sourceId && !source) throw forbidden("Atlas M3 project workspace is unavailable");
  if (source && (source.sourceType === "remote_managed" || source.remoteProvider || source.remoteWorkspaceRef)) {
    throw forbidden("Atlas M3 requires a local project workspace");
  }
  if (source && !source.cwd) throw forbidden("Atlas M3 project workspace directory is unavailable");
  const canonicalSourcePath = requireAtlasT3Workspace(binding, source?.cwd ?? binding.allowedWorkspaceRoots[0]!);
  const taskDirPath = taskDirectory && issueId
    ? await resolveAtlasTaskDirectoryPath(binding, canonicalSourcePath, issueId)
    : null;
  const cwd = worktree ? requireAtlasT3Workspace(binding, worktree.cwd ?? "") : taskDirPath ?? canonicalSourcePath;
  const resolvedProjectId = source?.projectId ?? projectId;
  const [project] = resolvedProjectId ? await db.select({ policy: projects.executionWorkspacePolicy })
    .from(projects).where(and(eq(projects.id, resolvedProjectId), eq(projects.companyId, binding.companyId))) : [];
  const rawPolicy = parseObject(project?.policy);
  const rawStrategy = parseObject(rawPolicy.workspaceStrategy);
  const storedPolicy = parseProjectExecutionWorkspacePolicy(rawPolicy);
  if (taskDirectory && storedPolicy?.enabled === true && storedPolicy.defaultMode === "isolated_workspace") {
    throw forbidden("Atlas task-directory intake cannot override the project's explicit isolated workspace policy");
  }
  if (rawPolicy.storageProviderPluginId != null || rawPolicy.environmentId != null ||
      (rawStrategy.type != null && rawStrategy.type !== "git_worktree" && rawStrategy.type !== "project_primary") ||
      Object.entries(rawStrategy).some(([key, value]) => value != null &&
        (!["type", "worktreeParentDir", "baseRef", "branchTemplate"].includes(key) || typeof value !== "string"))) {
    throw forbidden("Atlas M3 permits only its controller-allowed workspace without execution overrides");
  }
  const experimental = resolvedProjectId ? await instanceSettingsService(db).getExperimentalReadOnly() : null;
  const policy = applyDefaultIsolatedExecutionWorkspacePolicy({
    projectPolicy: gateProjectExecutionWorkspacePolicy(storedPolicy, experimental?.enableIsolatedWorkspaces === true),
    defaultIsolatedWorkspacesEnabled: experimental?.enableIsolatedWorkspaces === true && experimental.enableIsolatedWorkspacesByDefault === true,
    hasProjectWorkspace: Boolean(source),
  });
  const issueSettings = parseIssueExecutionWorkspaceSettings(issue?.settings);
  const selected = issue?.intent?.selection;
  const effectiveMode = issueSettings?.mode === "reuse_existing" ? "reuse_existing"
    : resolveExecutionWorkspaceMode({ projectPolicy: policy, legacyUseProjectWorkspace: null, issueSettings });
  if ((effectiveMode !== "shared_workspace" && effectiveMode !== "isolated_workspace" && effectiveMode !== "reuse_existing") ||
      (effectiveMode === "reuse_existing" && !worktree)) {
    throw forbidden(`Atlas M3 does not support execution workspace mode "${effectiveMode}"`);
  }
  const mode = selected?.kind === "configured_source" && (!issueSettings?.mode || issueSettings.mode === "inherit")
    ? selected.mode === "managed_isolated" ? "isolated_workspace" : "shared_workspace"
    : effectiveMode;
  const strategy = worktree || (!taskDirectory && mode === "isolated_workspace") ? "git_worktree" : "project_primary";
  if (strategy === "git_worktree" && !source?.cwd) throw forbidden("Atlas M3 project workspace directory is unavailable");
  if (scope && (strategy !== "git_worktree" || source?.projectId !== scope.projectId || canonicalSourcePath !== scope.source)) {
    throw forbidden("Canicode assignment requires its isolated Git source");
  }
  const gitOwnerRoot = strategy === "git_worktree" ? await resolveGitOwnerRepoRoot(canonicalSourcePath, true) : null;
  if (worktree && gitOwnerRoot) await assertAtlasLinkedWorktree(cwd, gitOwnerRoot);
  else if (gitOwnerRoot) requireAtlasT3Workspace(binding, gitOwnerRoot);
  const { worktreeParentDir: configuredParent, baseRef, branchTemplate } = policy?.workspaceStrategy ?? {};
  const projectBase = baseRef ?? source?.repoRef ?? null;
  const pinnedBase = issueSettings?.workspaceStrategy?.baseRef;
  if (pinnedBase != null) {
    if (!gitOwnerRoot || !projectBase || !/^[0-9a-f]{40}$/.test(pinnedBase) ||
        nativeProduct(binding.command, {}, binding.product) !== "canicode") {
      throw forbidden("Atlas M3 permits only its controller-allowed workspace without execution overrides");
    }
    // Once bound, the issue's recorded base stays fixed even if the remote-tracking ref moves.
    const allowed = worktree
      ? pinnedBase === worktree.baseRef && worktree.sourceIssueId === issueId
      : (await resolveAllowedAtlasCanicodePinnedBases(gitOwnerRoot, projectBase)).has(pinnedBase);
    if (!allowed) {
      throw forbidden("Atlas M3 permits only its controller-allowed workspace without execution overrides");
    }
  }
  const worktreeParentDir = gitOwnerRoot && configuredParent
    ? await resolveAtlasWorktreePath(binding, configuredParent.startsWith("~") || path.isAbsolute(configuredParent)
      ? resolveHomeAwarePath(configuredParent) : path.resolve(gitOwnerRoot, configuredParent))
    : null;
  // Use the immutable issue ID, not a mutable title or project branch template.
  const assignedBranch = scope ? `paperclip-${issueId}` : null;
  if (scope && (gitOwnerRoot !== scope.source || worktreeParentDir !== scope.parent
      || (worktree && cwd !== path.join(scope.parent, assignedBranch!)))) {
    throw forbidden("Canicode assignment requires its commissioned worktree path");
  }
  return {
    identity: {
      issue, projectId: resolvedProjectId, projectWorkspaceId: source?.id ?? null,
      canonicalSourcePath, cwd, checkoutKey: taskDirPath ?? await atlasM3CheckoutKey(cwd), strategy,
      ...(taskDirectory ? { taskDirectory: true } : {}),
      worktreeParentDir, gitOwnerRoot, baseRef: pinnedBase ?? projectBase, branchTemplate: assignedBranch ?? branchTemplate ?? null,
    },
    issueRef: selectedIssue?.issueRef ?? null,
    worktree, repoUrl: worktree?.repoUrl ?? source?.repoUrl ?? null,
    repoRef: worktree?.baseRef ?? source?.repoRef ?? null,
  };
}

export async function assertAtlasWorktreePaths(
  binding: AtlasT3CodeAdmission, source: string, target: string, issueId: string | null,
) {
  requireAtlasT3Workspace(binding, source);
  const resolved = await resolveAtlasWorktreePath(binding, target);
  const scope = binding.assignedWorktrees;
  if (scope && (source !== scope.source || !issueId || !scope.issueIds.includes(issueId)
      || resolved !== path.join(scope.parent, `paperclip-${issueId}`))) {
    throw forbidden("Canicode worktree destination does not match the assignment");
  }
  return resolved;
}

async function resolveAtlasWorktreePath(binding: AtlasT3CodeAdmission, target: string) {
  // Resolve a not-yet-created path through its closest existing ancestor.
  let ancestor = target;
  for (;;) {
    try {
      await fs.lstat(ancestor);
      return path.join(requireAtlasT3Workspace(binding, ancestor), path.relative(ancestor, target));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      ancestor = path.dirname(ancestor);
    }
  }
}

export function prepareAtlasT3Target(binding: AtlasT3CodeAdmission, cwd: string, leaseId: string) {
  const canonical = requireAtlasT3Workspace(binding, cwd);
  return {
    kind: "local", environmentId: binding.environmentId, leaseId,
    workspaceRealization: { mode: "in_place", authoritativeRoot: canonical, pathAliases: [], outboundRestorePaths: [] },
  } satisfies AdapterExecutionTarget;
}

function matchesAtlasAdapterConfig(binding: AtlasAdmission, config: Record<string, unknown> | null | undefined, dispatch = false) {
  if (config?.command !== binding.command) return false;
  if (isAtlasT3CodeAdmission(binding)) return matchesAtlasT3Config(binding, config, dispatch);
  if (config.engine !== "cli") return false;
  const allowed = binding.adapterType === "gemini_local"
    ? ["engine", "command", "model", "timeoutSec", "cliFlavor"]
    : ["engine", "command", "model", "timeoutSec", "dangerouslySkipPermissions"];
  if (dispatch) allowed.push("env");
  if (binding.adapterType === "opencode_local") {
    allowed.push("standalone", "variant");
    if (config.standalone !== true || config.model !== binding.model || config.variant !== binding.variant) return false;
    if (Object.hasOwn(config, "env") &&
        (!config.env || Object.getPrototypeOf(config.env) !== Object.prototype)) return false;
  } else if (binding.adapterType === "gemini_local") {
    if (config.cliFlavor !== binding.cliFlavor || config.model !== binding.model) return false;
    if (Object.hasOwn(config, "env") &&
        (!config.env || Object.getPrototypeOf(config.env) !== Object.prototype)) return false;
  }
  return Object.keys(config).every((key) => allowed.includes(key)) &&
    (!dispatch || Object.keys(config.env ?? {}).length === 0);
}

export function atlasAdmissionForAgent(agent: Agent, companyId: string): AtlasAdmission | null {
  const policy = atlasExecutionPolicy();
  if (!policy) return null;
  const admission = policy.admissions.find((row) => row.companyId === companyId && row.agentId === agent.id);
  if (!admission || agent.companyId !== companyId || agent.adapterType !== admission.adapterType ||
      agent.defaultEnvironmentId !== admission.environmentId || Object.keys(agent.runtimeConfig ?? {}).some((key) => key !== "heartbeat") ||
      !matchesAtlasAdapterConfig(admission, agent.adapterConfig)) {
    throw forbidden("No qualified Atlas agent execution binding");
  }
  return admission;
}

function atlasKnownHosts(binding: AtlasSshAdmission) {
  return `${binding.port === 22 ? binding.host : `[${binding.host}]:${binding.port}`} ${binding.hostKey}`;
}

export function assertAtlasEnvironment(binding: AtlasAdmission, environment: Environment | null): asserts environment is Environment {
  if (isAtlasT3CodeAdmission(binding)) {
    if (environment?.id !== binding.environmentId || environment.driver !== "local" ||
        environment.status !== "active" || Object.keys(environment.envVars ?? {}).length > 0) {
      throw forbidden("Atlas M3 environment is unavailable or differs from the controller pin");
    }
    return;
  }
  const knownHosts = atlasKnownHosts(binding);
  const config = environment?.config;
  if (!environment || environment.id !== binding.environmentId || environment.driver !== "ssh" || environment.status !== "active" ||
      Object.keys(environment.envVars ?? {}).length > 0 || !config || config.host !== binding.host || config.port !== binding.port ||
      config.username !== binding.username || config.remoteWorkspacePath !== binding.remoteWorkspacePath ||
      config.knownHosts !== knownHosts || config.strictHostKeyChecking !== true || config.privateKeyCredential !== binding.privateKeyCredential ||
      (config.workspaceRealizationMode !== undefined && config.workspaceRealizationMode !== "copy") ||
      (config.useHostAuth !== undefined && config.useHostAuth !== true) ||
      Object.entries(config).some(([key, value]) => ![
        "host", "port", "username", "remoteWorkspacePath", "knownHosts", "strictHostKeyChecking", "privateKeyCredential", "workspaceRealizationMode", "capacity", "useHostAuth",
      ].includes(key) && value != null)) {
    throw forbidden("Atlas SSH environment is unavailable or differs from the controller pin");
  }
}

type EnvironmentService = Pick<ReturnType<typeof environmentService>, "getById" | "acquireLease" | "releaseLease">;

export async function acquireAtlasExecution(input: {
  environments: EnvironmentService;
  binding: AtlasAdmission;
  runId: string | null;
  issueId: string | null;
  workspace?: AtlasT3WorkspaceSelection | null;
  worktreeContext?: { issue: ExecutionWorkspaceIssueRef | null; agent: ExecutionWorkspaceAgentRef };
  assertOwned?: () => Promise<void>;
}) {
  const { environments, binding } = input;
  const environment = await environments.getById(binding.environmentId);
  assertAtlasEnvironment(binding, environment);
  const placement = isAtlasT3CodeAdmission(binding)
    ? { driver: "local" as const, atlasM3: true, atlasM3Host: hostname(), stopVerificationRequired: false, stopVerified: false }
    : { driver: "ssh" as const, remoteCwd: binding.remoteWorkspacePath };
  const canicode = isAtlasT3CodeAdmission(binding) && atlasExecutionPolicy()?.nativePolicy &&
    nativeProduct(binding.command, {}, binding.product) === "canicode"
    ? binding : null;
  const capacity = placement.driver === "local" ? parseObject(environment.config.capacity).maxConcurrentRuns : undefined;
  const maxConcurrentRuns = typeof capacity === "number" && Number.isFinite(capacity)
    ? Math.max(1, Math.min(canicode ? 4 : 16, Math.floor(capacity))) : 1;
  const { workspace } = input;
  if (isAtlasT3CodeAdmission(binding) && input.runId && !workspace) {
    throw forbidden("Atlas M3 run requires a selected checkout");
  }
  const decision = canicode && input.runId
    ? await evaluateCanicode(canicode, workspace?.projectId ?? null, input.runId, input.issueId) : null;
  let atlasM3Workspace: string | undefined;
  let freshWorktree: AtlasM3CheckoutBusyError["freshWorktree"];
  let atlasM3IntendedWorkspaces: string[] | undefined;
  if (isAtlasT3CodeAdmission(binding) && workspace) {
    if (workspace.strategy === "git_worktree" && !workspace.issue?.executionWorkspaceId) {
      if (!input.worktreeContext) throw forbidden("Atlas M3 run requires a fresh worktree context");
      const { issue, agent } = input.worktreeContext;
      freshWorktree = await atlasM3FreshWorktreeDestination(binding, workspace, issue, agent);
      const { configuredDestination, registeredDestination } = freshWorktree;
      atlasM3IntendedWorkspaces = registeredDestination && registeredDestination !== configuredDestination
        ? [configuredDestination, registeredDestination].sort()
        : [configuredDestination];
    } else {
      atlasM3Workspace = workspace.checkoutKey;
    }
  }
  // Reserve only the DB slot; the generic driver must not prepare directories
  // or resolve credentials outside the admitted execution path.
  const lease = await environments.acquireLease({
    companyId: binding.companyId, environmentId: binding.environmentId,
    issueId: input.issueId, heartbeatRunId: input.runId, assertCompanyBinding: true,
    leasePolicy: "ephemeral", provider: placement.driver, maxConcurrentRuns,
    atlasM3Workspace, atlasM3IntendedWorkspaces, executionWorkspaceId: workspace?.issue?.executionWorkspaceId ?? null,
    checkCapacity: canicode && decision && input.runId
      ? checkCanicodeCapacity(canicode, workspace?.projectId ?? null, input.runId, input.issueId, decision.snapshot) : undefined,
    metadata: { agentId: binding.agentId, ...placement, ...(decision ? { policySnapshot: decision.snapshot } : {}) },
  }).catch((error: unknown) => {
    if (freshWorktree && error instanceof AtlasM3CheckoutBusyError) {
      throw new AtlasM3CheckoutBusyError(error.incumbentClaim, freshWorktree);
    }
    throw error;
  });
  try {
    await input.assertOwned?.();
    const acquired = await environments.getById(lease.environmentId ?? "");
    assertAtlasEnvironment(binding, acquired);
    if (lease.companyId !== binding.companyId || lease.environmentId !== binding.environmentId ||
        lease.provider !== placement.driver || lease.status !== "active" ||
        lease.metadata?.driver !== placement.driver || lease.metadata.agentId !== binding.agentId ||
        (atlasM3Workspace && lease.metadata.atlasM3WorkspacePath !== atlasM3Workspace) ||
        (!isAtlasT3CodeAdmission(binding) && lease.metadata.remoteCwd !== binding.remoteWorkspacePath) ||
        lease.heartbeatRunId !== input.runId) {
      throw forbidden("Acquired Atlas lease differs from the admitted execution binding");
    }
    return { environment: acquired, lease };
  } catch (error) {
    await environments.releaseLease(lease.id, "failed");
    throw error;
  }
}

export async function prepareAtlasScratch(binding: AtlasSshAdmission) {
  const policy = atlasExecutionPolicy()!;
  const home = await fs.realpath(policy.home);
  const root = path.join(home, "atlas-quarantine");
  await fs.mkdir(root, { mode: 0o700 }).catch((err) => { if (err.code !== "EEXIST") throw err; });
  const dir = await fs.lstat(root);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0 || await fs.realpath(root) !== root) {
    throw forbidden("Atlas scratch quarantine must be private and controller owned");
  }
  const credential = readCredential(policy.credentialFiles[binding.privateKeyCredential]!);
  const scratchDir = await fs.mkdtemp(path.join(root, "run-"));
  return {
    kind: "remote", transport: "ssh", environmentId: binding.environmentId, leaseId: null, remoteCwd: binding.remoteWorkspacePath,
    spec: {
      host: binding.host, port: binding.port, username: binding.username, remoteCwd: binding.remoteWorkspacePath,
      remoteWorkspacePath: binding.remoteWorkspacePath, workspaceRealizationMode: "copy", strictHostKeyChecking: true,
      knownHosts: atlasKnownHosts(binding), privateKey: credential,
      atlas: {
        sshExecutable: binding.sshExecutable,
        scratchDir,
        ...(binding.instructionsFilePath ? { instructionsFilePath: binding.instructionsFilePath } : {}),
        ...(binding.adapterType === "gemini_local" && binding.dangerouslySkipPermissions === true
          ? { dangerouslySkipPermissions: true }
          : {}),
      },
    },
  } as const satisfies AdapterExecutionTarget;
}

export function assertAtlasDispatch(binding: AtlasAdmission, target: AdapterExecutionTarget | null | undefined, config: Record<string, unknown>, cwd: string) {
  if (isAtlasT3CodeAdmission(binding)) {
    if (target?.kind !== "local" || target.environmentId !== binding.environmentId || !target.leaseId ||
        target.workspaceRealization?.mode !== "in_place" || target.workspaceRealization.authoritativeRoot !== cwd ||
        config.cwd !== cwd || !matchesAtlasAdapterConfig(binding, config, true)) {
      throw forbidden("Final Atlas M3 dispatch differs from the qualified binding");
    }
    if (requireAtlasT3Workspace(binding, cwd) !== cwd) {
      throw forbidden("Final Atlas M3 dispatch requires the canonical workspace path");
    }
    return;
  }
  const expectedSkipPermissions = binding.adapterType === "gemini_local" && binding.dangerouslySkipPermissions === true;
  if (target?.kind !== "remote" || target.transport !== "ssh" || target.environmentId !== binding.environmentId || !target.leaseId ||
    target.remoteCwd !== binding.remoteWorkspacePath || target.spec.remoteCwd !== target.remoteCwd ||
    target.spec.host !== binding.host || target.spec.port !== binding.port || target.spec.username !== binding.username ||
    target.spec.knownHosts !== atlasKnownHosts(binding) || !target.spec.strictHostKeyChecking || !target.spec.privateKey ||
    target.spec.workspaceRealizationMode !== "copy" || target.spec.remoteWorkspacePath !== binding.remoteWorkspacePath ||
    target.spec.atlas?.sshExecutable !== binding.sshExecutable || target.spec.atlas.scratchDir !== cwd || target.spec.atlas.probe ||
    target.spec.atlas.instructionsFilePath !== binding.instructionsFilePath ||
    (target.spec.atlas.dangerouslySkipPermissions === true) !== expectedSkipPermissions ||
    !matchesAtlasAdapterConfig(binding, config, true)) {
    throw forbidden("Final Atlas dispatch differs from the qualified binding");
  }
}
