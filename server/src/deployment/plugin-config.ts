import { looksLikeCredentialToken, type JsonSchema } from "@paperclipai/shared";
import { SECRET_PAYLOAD_KEY_RE } from "../redaction.js";
import { parseSecretRefBindingObject } from "../services/json-schema-secret-refs.js";
import { validateInstanceConfig } from "../services/plugin-config-validator.js";

export class MissingDeploymentPluginError extends Error {
  static readonly remedy = "Install the plugin first, or list the bundle in the managed config's plugins.autoInstall and start the server, then retry.";

  constructor(pluginKey: string) {
    super(`Declared plugin ${JSON.stringify(pluginKey)} is not installed. ${MissingDeploymentPluginError.remedy}`);
  }
}

export function assertNonSecretPluginConfig(value: unknown): void {
  if (typeof value === "string") {
    if (!looksLikeCredentialToken(value) && !/^[a-z][a-z0-9+.-]*:\/\/[^/\s]*@/i.test(value)) return;
  } else if (Array.isArray(value)) {
    for (const item of value) assertNonSecretPluginConfig(item);
    return;
  } else if (value !== null && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      if (SECRET_PAYLOAD_KEY_RE.test(key)) throw new Error("Declared plugin configuration must not contain credentials");
      assertNonSecretPluginConfig(nested);
    }
    return;
  } else return;
  throw new Error("Declared plugin configuration must not contain credentials");
}

function containsRuntimeSecretBinding(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (parseSecretRefBindingObject(value)) return true;
  return Object.values(value).some(containsRuntimeSecretBinding);
}

function isSchemaObject(value: unknown): value is JsonSchema {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveSchemaRef(root: JsonSchema, ref: unknown): JsonSchema | boolean {
  const unsupported = () => new Error("Declared plugin configuration requires resolvable local schema references");
  if (typeof ref !== "string" || !ref.startsWith("#")) throw unsupported();
  const pointer = decodeURIComponent(ref.slice(1));
  if (pointer === "") return root;
  if (!pointer.startsWith("/") || /~(?![01])/.test(pointer)) throw unsupported();
  let target: unknown = root;
  for (const token of pointer.slice(1).split("/")) {
    const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!target || typeof target !== "object" || !Object.hasOwn(target, key)) throw unsupported();
    target = (target as Record<string, unknown>)[key];
  }
  if (typeof target !== "boolean" && !isSchemaObject(target)) throw unsupported();
  return target;
}

function containsSchemaSecretField(
  root: JsonSchema, schema: unknown, value: unknown, existing = false,
  replaced?: Record<string, unknown>, refs?: Set<JsonSchema>,
): boolean {
  if (value === undefined || (existing && value === null) || !isSchemaObject(schema)) return false;
  if (schema.format === "secret-ref") return true;
  if (Object.hasOwn(schema, "$ref")) {
    const target = resolveSchemaRef(root, schema.$ref);
    if (isSchemaObject(target)) {
      // Only guard reference cycles at the same value. Recursive object and
      // array schemas must still check refs when descending into child values.
      const active = refs ?? new Set<JsonSchema>();
      if (active.has(target)) throw new Error("Declared plugin configuration has a cyclic schema reference without value descent");
      active.add(target);
      try {
        if (containsSchemaSecretField(root, target, value, existing, replaced, active)) return true;
      } finally {
        active.delete(target);
      }
    }
  }
  for (const keyword of ["allOf", "anyOf", "oneOf"] as const) {
    const branches = schema[keyword];
    if (Array.isArray(branches) && branches.some(branch =>
      containsSchemaSecretField(root, branch, value, existing, replaced, refs))) return true;
  }
  if (Array.isArray(value)) {
    const tuple = Array.isArray(schema.prefixItems) ? schema.prefixItems : Array.isArray(schema.items) ? schema.items : undefined;
    const rest = Array.isArray(schema.items) ? schema.additionalItems : schema.items;
    return value.some((item, index) => containsSchemaSecretField(
      root, tuple && index < tuple.length ? tuple[index] : rest, item, existing,
    ));
  }
  if (!value || typeof value !== "object") return false;
  const properties = schema.properties;
  const patterns = isSchemaObject(schema.patternProperties)
    ? Object.entries(schema.patternProperties).map(([pattern, child]) => [new RegExp(pattern, "u"), child] as const)
    : [];
  for (const [key, nested] of Object.entries(value)) {
    if (replaced && !Object.hasOwn(replaced, key)) continue;
    const named = isSchemaObject(properties) && Object.hasOwn(properties, key);
    if (named && containsSchemaSecretField(root, properties[key], nested, existing)) return true;
    let matched = false;
    for (const [pattern, child] of patterns) {
      if (!pattern.test(key)) continue;
      matched = true;
      if (containsSchemaSecretField(root, child, nested, existing)) return true;
    }
    // Explicit bindings in open/unschematized values are already checked at
    // every depth by containsRuntimeSecretBinding. Only schemas mark bare IDs.
    if (!named && !matched && containsSchemaSecretField(root, schema.additionalProperties, nested, existing)) return true;
  }
  return false;
}

export function validateDeclaredPluginConfig(
  config: Record<string, unknown>, schema: JsonSchema | null | undefined, existing: Record<string, unknown> | undefined,
): void {
  for (const field of Object.keys(config)) {
    if (containsRuntimeSecretBinding(config[field])) throw new Error("Declared plugin configuration must not contain credentials");
    if (containsRuntimeSecretBinding(existing?.[field])) {
      throw new Error("Declared plugin configuration cannot replace a value containing a runtime secret binding");
    }
  }
  if (schema && containsSchemaSecretField(schema, schema, config)) {
    throw new Error("Declared plugin configuration must not contain credentials");
  }
  if (schema && containsSchemaSecretField(schema, schema, existing, true, config)) {
    throw new Error("Declared plugin configuration cannot replace a value containing a runtime secret binding");
  }
  if (schema && !validateInstanceConfig({ ...existing, ...config }, schema).valid) {
    throw new Error("Declared plugin configuration does not match the installed plugin's instanceConfigSchema");
  }
}
