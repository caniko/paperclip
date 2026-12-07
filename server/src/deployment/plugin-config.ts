import { looksLikeCredentialToken, type JsonSchema } from "@paperclipai/shared";
import { SECRET_PAYLOAD_KEY_RE } from "../redaction.js";
import { collectSecretRefPaths, parseSecretRefBindingObject, readConfigValueAtPath } from "../services/json-schema-secret-refs.js";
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

export function validateDeclaredPluginConfig(
  config: Record<string, unknown>, schema: JsonSchema | null | undefined, existing: Record<string, unknown> | undefined,
): void {
  for (const field of Object.keys(config)) {
    if (containsRuntimeSecretBinding(config[field])) throw new Error("Declared plugin configuration must not contain credentials");
    if (containsRuntimeSecretBinding(existing?.[field])) {
      throw new Error("Declared plugin configuration cannot replace a value containing a runtime secret binding");
    }
  }
  for (const path of collectSecretRefPaths(schema)) {
    if (readConfigValueAtPath(config, path) !== undefined) {
      throw new Error("Declared plugin configuration must not contain credentials");
    }
    if (existing && Object.hasOwn(config, path.split(".", 1)[0]) && readConfigValueAtPath(existing, path) != null) {
      throw new Error("Declared plugin configuration cannot replace a value containing a runtime secret binding");
    }
  }
  if (schema && !validateInstanceConfig({ ...existing, ...config }, schema).valid) {
    throw new Error("Declared plugin configuration does not match the installed plugin's instanceConfigSchema");
  }
}
