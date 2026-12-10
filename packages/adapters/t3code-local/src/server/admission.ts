import { createPrivateKey } from "node:crypto";
import { accessSync, constants, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

export function nativeProduct(command: string, env: NodeJS.ProcessEnv = {}, explicit?: unknown): "canicode" | "m3" | "t3" {
  const basename = path.posix.basename(command.replaceAll("\\", "/")).toLowerCase().replace(/\.(?:exe|cmd)$/, "");
  const inferred = basename === "canicode" || basename === "c2" ? "canicode"
    : basename === "m3" || basename === "m3code" ? "m3"
    : basename === "t3" || basename === "t3code" ? "t3" : undefined;
  if (explicit !== undefined && (explicit !== "canicode" && explicit !== "m3" && explicit !== "t3" ||
      inferred !== undefined && explicit !== inferred)) {
    throw new Error("Configured product contradicts the T3 Code launcher command");
  }
  const product = explicit ?? inferred ?? "t3";
  if (product === "canicode"
    ? [env.M3CODE_BASE_DIR, env.M3CODE_HOME, env.T3CODE_HOME].some(value => value?.trim())
    : env.CANICODE_HOME?.trim()) {
    throw new Error(`Contradictory product home configuration for ${product}`);
  }
  return product;
}

export function canicodeChannelSuffix(version: string): string {
  const tag = /^[^-+]+-([^.]+)/.exec(version)?.[1];
  return tag === "nightly" ? "-nightly" : tag === "preview" || tag === "pr" ? "-preview" : "";
}

export async function readAdmissionKey(file: string, productName: string) {
  if (!path.isAbsolute(file)) throw new Error(`Pinned ${productName} requires a configured admission private key file.`);
  try {
    const resolved = await fs.realpath(file);
    if (resolved === "/nix/store" || resolved.startsWith("/nix/store/")) throw new Error();
    const handle = await fs.open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 4096) throw new Error();
      const data = await handle.readFile();
      const key = data.subarray(0, 27).toString() === "-----BEGIN PRIVATE KEY-----"
        ? createPrivateKey(data)
        : createPrivateKey({ key: data, format: "der", type: "pkcs8" });
      if (key.asymmetricKeyType !== "ed25519") throw new Error();
      return key;
    } finally {
      await handle.close();
    }
  } catch {
    throw new Error(`Pinned ${productName} could not read a protected Ed25519 admission private key file.`);
  }
}

function realpathThroughExistingAncestor(name: string): string {
  try {
    return realpathSync(name);
  } catch (error) {
    const parent = path.dirname(name);
    if (parent === name || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return path.join(realpathThroughExistingAncestor(parent), path.basename(name));
  }
}

function isInsideRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function collectResolvedPathHops(candidate: string): {
  executable: string;
  hops: Set<string>;
  parents: Set<string>;
} {
  const hops = new Set<string>();
  const parents = new Set<string>();
  const sepPattern = process.platform === "win32" ? /[\\/]+/ : /\/+/;
  const absolute = path.resolve(candidate);
  const root = path.parse(absolute).root;
  const segments = absolute.slice(root.length).split(sepPattern).filter(Boolean);
  let current = root;
  let linkCount = 0;
  hops.add(absolute);
  while (segments.length > 0) {
    const segment = segments.shift()!;
    if (segment === ".") continue;
    if (segment === "..") {
      current = path.dirname(current);
      hops.add(current);
      continue;
    }
    const next = path.join(current, segment);
    hops.add(next);
    const stat = lstatSync(next);
    if (stat.isSymbolicLink()) {
      parents.add(current);
      linkCount += 1;
      if (linkCount > 40) throw Object.assign(new Error("Too many symbolic links"), { code: "ELOOP" });
      const target = readlinkSync(next);
      if (path.isAbsolute(target)) {
        const targetRoot = path.parse(target).root;
        current = targetRoot;
        segments.unshift(...target.slice(targetRoot.length).split(sepPattern).filter(Boolean));
      } else {
        segments.unshift(...target.split(sepPattern).filter(Boolean));
      }
    } else {
      current = next;
    }
  }
  const executable = realpathSync(candidate);
  if (current !== executable) {
    throw new Error("Admission launcher canonical path did not match resolved symlink walk");
  }
  hops.add(executable);
  parents.add(path.dirname(executable));
  return { executable, hops, parents };
}

export function resolveAdmissionLauncher(command: string, cwd: string, roots: readonly unknown[], env: NodeJS.ProcessEnv): string {
  const candidates = /[/\\]/.test(command) ? [path.resolve(cwd, command)]
    : (env.PATH ?? env.Path ?? "").split(path.delimiter).map(dir => path.resolve(cwd, dir, command));
  const excludedRoots = new Set<string>();
  for (const root of roots) {
    if (typeof root !== "string" || !path.isAbsolute(root)) throw new Error("Invalid admission workspace root");
    const lexical = path.resolve(root);
    excludedRoots.add(lexical);
    excludedRoots.add(realpathThroughExistingAncestor(lexical));
  }
  for (const candidate of candidates) {
    let resolved: { executable: string; hops: Set<string>; parents: Set<string> };
    try {
      resolved = collectResolvedPathHops(candidate);
      accessSync(resolved.executable, constants.X_OK);
    } catch (error) {
      if (["ENOENT", "ENOTDIR", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
      throw error;
    }
    const { executable, hops, parents } = resolved;
    const stat = statSync(executable);
    if (!stat.isFile()) continue;
    const entryParent = path.dirname(candidate);
    const canonicalEntryParent = realpathSync(entryParent);
    hops.add(canonicalEntryParent);
    parents.add(entryParent);
    parents.add(canonicalEntryParent);
    for (const name of hops) {
      for (const root of excludedRoots) {
        if (isInsideRoot(root, name)) {
          throw new Error("Admission launcher must be outside agent-writable workspace roots");
        }
      }
    }
    if ((stat.mode & 0o002) !== 0) throw new Error("Admission launcher must not be world-writable");
    const checkedParents = new Set<string>();
    for (const parent of parents) {
      for (let dir = parent; ; dir = path.dirname(dir)) {
        if (dir !== parent && checkedParents.has(dir)) break;
        const mode = statSync(dir).mode;
        // A sticky ancestor such as /tmp protects a private child directory from replacement.
        if ((mode & 0o002) !== 0 && (dir === parent || (mode & 0o1000) === 0)) {
          throw new Error("Admission launcher must not have a world-writable parent directory");
        }
        checkedParents.add(dir);
        if (dir === path.dirname(dir)) break;
      }
    }
    return executable;
  }
  throw new Error("Admission launcher must be a regular executable file");
}
