import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";

export function readDeploymentCredential(file: string, privateKey = false): string {
  try {
    if (!isAbsolute(file)) throw new Error();
    const resolved = realpathSync(file);
    if (resolved === "/nix/store" || resolved.startsWith("/nix/store/")) throw new Error();
    const fd = openSync(resolved, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      const maxBytes = privateKey ? 4096 : 1024 * 1024;
      if (!stat.isFile() || (stat.mode & (privateKey ? 0o077 : 0o007)) !== 0 || stat.size > maxBytes) throw new Error();
      const value = readFileSync(fd, "utf8");
      if (Buffer.byteLength(value) > maxBytes || !value.trim() || value.includes("\0")) throw new Error();
      return value;
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error("Deployment credential is missing, invalid, oversized or publicly readable");
  }
}
