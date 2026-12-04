import { realpathSync, statSync } from "node:fs";
import path from "node:path";

/** Resolve the directory, never re-resolve the controller's pinned roots. */
export function canonicalT3Workspace(cwd: string, roots: readonly unknown[], strict = false): string | null {
  if (!path.isAbsolute(cwd)) return null;
  try {
    const canonical = realpathSync(cwd);
    if (!statSync(canonical).isDirectory()) return null;
    for (const root of roots) {
      if (typeof root !== "string" || !path.isAbsolute(root)) continue;
      const relative = path.relative(root, canonical);
      if ((!strict || relative !== "") && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) return canonical;
    }
  } catch {
    // A missing cwd cannot be dispatched.
  }
  return null;
}
