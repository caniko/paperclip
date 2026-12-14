export type T3Options = Record<string, string | boolean>;

// OMP's ACP choices include explicit Off and Auto, distinct from omitting the option.
export function t3ThinkingEfforts(provider: unknown, model: unknown): readonly string[] {
  if (provider !== "ohmypi" && provider !== "omp") return [];
  switch (model) {
    case "openai-codex/gpt-6.3-astra": return ["off", "auto", "low", "medium", "high", "xhigh", "max"];
    case "antigravity/gemini-4-neon": return ["off", "auto", "minimal", "low", "medium", "high"];
    default: return [];
  }
}

/** Signing, CLI arguments and session reuse must agree on one canonical option map. */
export function resolveT3Options(config: Record<string, unknown>): T3Options | undefined | null {
  const options = readT3Options(config.options);
  if (options === null) return null;
  const choices = t3ThinkingEfforts(config.provider, config.model);
  const effort = config.effort === undefined && choices.length ? options?.thinking ?? "high" : config.effort;
  if (effort === undefined) return options;
  if (typeof effort !== "string" || !choices.includes(effort) ||
      (options?.thinking !== undefined && options.thinking !== effort)) return null;
  return readT3Options({ ...options, thinking: effort });
}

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

export const T3_OPTIONS_INVALID = "Use an effort supported by the selected provider and model, without a conflicting options.thinking. Options must map unique letters, digits, dot, underscore or hyphen keys to non-blank strings without NUL or booleans.";
export const T3_OPTIONS_NEED_MODEL = "Options require both provider and model.";
