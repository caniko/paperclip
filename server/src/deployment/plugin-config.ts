import { looksLikeCredentialToken, type JsonSchema } from "@paperclipai/shared";
import { SECRET_PAYLOAD_KEY_RE } from "../redaction.js";
import { isSchemaObject, isSchemaResourceId, parseSecretRefBindingObject, resolveLocalSchemaRef } from "../services/json-schema-secret-refs.js";
import {
  projectSecretRefValidatorValue,
  schemaMarksSecretRef,
  validateInstanceConfig,
} from "../services/plugin-config-validator.js";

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

/** JSON Schema equality (matches Ajv: -0 equals +0, structural arrays/objects). */
function jsonSchemaEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((item, index) => jsonSchemaEqual(item, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => Object.hasOwn(right, key) && jsonSchemaEqual(left[key], right[key]));
}

function branchExcludedByDiscriminant(
  root: JsonSchema, schema: unknown, value: unknown, seen = new Set<JsonSchema>(), insideWrapper = false,
): boolean {
  if (!isSchemaObject(schema) || !isSchemaObject(value) || seen.has(schema)) return false;
  seen.add(schema);
  try {
    const resourceRoot = isSchemaResourceId(schema.$id) ? schema : root;
    // Once a branch (or enclosing node) is wrapped by paperclipSecretRef,
    // originalAjv validates a binding value as its projected secretId string
    // (where object `properties` do not apply) and non-binding objects without
    // projecting child secret_ref bindings.
    const newlyWrapped = !insideWrapper && schemaMarksSecretRef(schema, resourceRoot);
    if (newlyWrapped && projectSecretRefValidatorValue(value) !== value) return false;
    const wrapped = insideWrapper || newlyWrapped;
    if (Object.hasOwn(schema, "$ref")) {
      const resolved = resolveLocalSchemaRef(resourceRoot, schema.$ref);
      if (resolved && isSchemaObject(resolved.target) && branchExcludedByDiscriminant(resolved.resourceRoot, resolved.target, value, seen, wrapped)) {
        return true;
      }
    }
    if (Array.isArray(schema.allOf) && schema.allOf.some((branch) => branchExcludedByDiscriminant(resourceRoot, branch, value, seen, wrapped))) {
      return true;
    }
    if (isSchemaObject(schema.properties)) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (!Object.hasOwn(value, key) || !isSchemaObject(propSchema)) continue;
        const effective = !wrapped && schemaMarksSecretRef(propSchema, resourceRoot)
          ? projectSecretRefValidatorValue(value[key])
          : value[key];
        if (Object.hasOwn(propSchema, "const") && !jsonSchemaEqual(propSchema.const, effective)) return true;
        if (Array.isArray(propSchema.enum) && !(propSchema.enum as unknown[]).some((candidate) => jsonSchemaEqual(candidate, effective))) return true;
      }
    }
    return false;
  } finally {
    seen.delete(schema);
  }
}

function containsSchemaSecretField(
  root: JsonSchema, schema: unknown, value: unknown, existing = false,
  replaced?: Record<string, unknown>, refs?: Set<JsonSchema>, triggerContext?: Record<string, unknown>,
): boolean {
  if (value === undefined || (existing && value === null) || !isSchemaObject(schema)) return false;
  const resourceRoot = isSchemaResourceId(schema.$id) ? schema : root;
  if (schema.format === "secret-ref") return true;
  if (Object.hasOwn(schema, "$ref")) {
    const resolved = resolveLocalSchemaRef(resourceRoot, schema.$ref);
    if (resolved === undefined) throw new Error("Declared plugin configuration requires resolvable local schema references");
    if (isSchemaObject(resolved.target)) {
      // Only guard reference cycles at the same value. Recursive object and
      // array schemas must still check refs when descending into child values.
      const active = refs ?? new Set<JsonSchema>();
      if (active.has(resolved.target)) throw new Error("Declared plugin configuration has a cyclic schema reference without value descent");
      active.add(resolved.target);
      try {
        if (containsSchemaSecretField(resolved.resourceRoot, resolved.target, value, existing, replaced, active, triggerContext)) return true;
      } finally {
        active.delete(resolved.target);
      }
    }
  }
  for (const keyword of ["allOf", "anyOf", "oneOf"] as const) {
    const branches = schema[keyword];
    if (Array.isArray(branches) && branches.some(branch => {
      if (keyword !== "allOf" && branchExcludedByDiscriminant(resourceRoot, branch, triggerContext ?? value)) return false;
      return containsSchemaSecretField(resourceRoot, branch, value, existing, replaced, refs, triggerContext);
    })) return true;
  }
  if (Array.isArray(value)) {
    const tuple = Array.isArray(schema.prefixItems) ? schema.prefixItems : Array.isArray(schema.items) ? schema.items : undefined;
    const rest = Array.isArray(schema.items) ? schema.additionalItems : schema.items;
    return value.some((item, index) => containsSchemaSecretField(
      resourceRoot, tuple && index < tuple.length ? tuple[index] : rest, item, existing,
    ));
  }
  if (!value || typeof value !== "object") return false;
  if (isSchemaObject(schema.dependencies)) {
    const triggerSource = triggerContext ?? (value as Record<string, unknown>);
    for (const [triggerKey, depSchema] of Object.entries(schema.dependencies)) {
      if (!isSchemaObject(depSchema)) continue;
      if (Object.hasOwn(value, triggerKey) || Object.hasOwn(triggerSource, triggerKey)) {
        if (containsSchemaSecretField(resourceRoot, depSchema, value, existing, replaced, refs, triggerContext)) return true;
      }
    }
  }
  const properties = schema.properties;
  const patterns = isSchemaObject(schema.patternProperties)
    ? Object.entries(schema.patternProperties).map(([pattern, child]) => [new RegExp(pattern, "u"), child] as const)
    : [];
  for (const [key, nested] of Object.entries(value)) {
    if (replaced && !Object.hasOwn(replaced, key)) continue;
    const named = isSchemaObject(properties) && Object.hasOwn(properties, key);
    if (named && containsSchemaSecretField(resourceRoot, properties[key], nested, existing)) return true;
    let matched = false;
    for (const [pattern, child] of patterns) {
      if (!pattern.test(key)) continue;
      matched = true;
      if (containsSchemaSecretField(resourceRoot, child, nested, existing)) return true;
    }
    // Explicit bindings in open/unschematized values are already checked at
    // every depth by containsRuntimeSecretBinding. Only schemas mark bare IDs.
    if (!named && !matched && containsSchemaSecretField(resourceRoot, schema.additionalProperties, nested, existing)) return true;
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
  const merged = { ...existing, ...config };
  if (schema && containsSchemaSecretField(schema, schema, config, false, undefined, undefined, merged)) {
    throw new Error("Declared plugin configuration must not contain credentials");
  }
  if (schema && containsSchemaSecretField(schema, schema, existing, true, config)) {
    throw new Error("Declared plugin configuration cannot replace a value containing a runtime secret binding");
  }
  if (schema && !validateInstanceConfig(merged, schema).valid) {
    throw new Error("Declared plugin configuration does not match the installed plugin's instanceConfigSchema");
  }
}
