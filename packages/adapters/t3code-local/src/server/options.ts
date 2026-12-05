export type T3Options = Record<string, string | boolean>;

/** An omitted map and an empty map select the same provider defaults. */
export function readT3Options(raw: unknown): T3Options | undefined | null {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Object.getPrototypeOf(raw) !== Object.prototype) return null;
  const entries = new Map<string, string | boolean>();
  for (const [rawKey, rawValue] of Object.entries(raw)) {
    const key = rawKey.trim();
    if (!/^[A-Za-z0-9._-]+$/.test(key) || entries.has(key)) return null;
    if (typeof rawValue === "boolean") {
      entries.set(key, rawValue);
    } else if (typeof rawValue === "string") {
      const value = rawValue.trim();
      if (!value || value.includes("\0")) return null;
      entries.set(key, value === "true" ? true : value === "false" ? false : value);
    } else {
      return null;
    }
  }
  return entries.size ? Object.fromEntries([...entries.keys()].sort().map(key => [key, entries.get(key)!])) : undefined;
}

export const T3_OPTIONS_INVALID = "Options must map unique letters, digits, dot, underscore or hyphen keys to non-blank strings without NUL or booleans.";
export const T3_OPTIONS_NEED_MODEL = "Options require both provider and model.";
