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

function containsSchemaSecretField(
  schema: unknown, value: unknown, existing = false, replaced?: Record<string, unknown>,
): boolean {
  if (value === undefined || (existing && value === null)
    || !schema || typeof schema !== "object" || Array.isArray(schema)) return false;
  const node = schema as JsonSchema;
  if (node.format === "secret-ref") return true;
  for (const keyword of ["allOf", "anyOf", "oneOf"] as const) {
    const branches = node[keyword];
    if (Array.isArray(branches) && branches.some(branch => containsSchemaSecretField(branch, value, existing, replaced))) return true;
  }
  if (Array.isArray(value)) {
    const tuple = Array.isArray(node.prefixItems) ? node.prefixItems : Array.isArray(node.items) ? node.items : undefined;
    const rest = Array.isArray(node.items) ? node.additionalItems : node.items;
    return value.some((item, index) => containsSchemaSecretField(
      tuple && index < tuple.length ? tuple[index] : rest, item, existing,
    ));
  }
  if (!value || typeof value !== "object" || !node.properties || typeof node.properties !== "object") return false;
  const values = value as Record<string, unknown>;
  return Object.entries(node.properties).some(([key, child]) =>
    (!replaced || Object.hasOwn(replaced, key)) && Object.hasOwn(values, key)
    && containsSchemaSecretField(child, values[key], existing));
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
  if (containsSchemaSecretField(schema, config)) {
    throw new Error("Declared plugin configuration must not contain credentials");
  }
  if (containsSchemaSecretField(schema, existing, true, config)) {
    throw new Error("Declared plugin configuration cannot replace a value containing a runtime secret binding");
  }
  if (schema && !validateInstanceConfig({ ...existing, ...config }, schema).valid) {
    throw new Error("Declared plugin configuration does not match the installed plugin's instanceConfigSchema");
  }
}
