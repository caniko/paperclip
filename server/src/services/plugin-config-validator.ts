/**
 * @fileoverview Validates plugin instance configuration against its JSON Schema.
 *
 * Uses Ajv to validate `configJson` values against the `instanceConfigSchema`
 * declared in a plugin's manifest. This ensures that invalid configuration is
 * rejected at the API boundary, not discovered later at worker startup.
 *
 * @module server/services/plugin-config-validator
 */

import Ajv, { type ErrorObject } from "ajv";
import addFormats from "ajv-formats";
import { envBindingSecretRefSchema, type JsonSchema } from "@paperclipai/shared";
import { isSchemaObject, resolveLocalSchemaRef } from "./json-schema-secret-refs.js";

export interface ConfigValidationResult {
  valid: boolean;
  errors?: { field: string; message: string }[];
}

/**
 * Secret-ref fields are declared `type: "string"`, but the settings form and the
 * plugin secrets API store the `{ type: "secret_ref", secretId, version }` binding
 * object there. Validate the binding's secret id in its place so the schema
 * checks the field without rejecting the binding object. The parser is the
 * same one used by the secrets handler.
 */
function secretRefsAsIds(
  value: unknown, schema: unknown, root: JsonSchema, refs?: Set<Record<string, unknown>>,
): unknown {
  if (value === null || typeof value !== "object" || !isSchemaObject(schema)) return value;
  const resourceRoot = typeof schema.$id === "string" && schema.$id.trim().length > 0 ? schema : root;

  if (schema.format === "secret-ref") {
    const binding = envBindingSecretRefSchema.safeParse(value);
    if (binding.success) return binding.data.secretId;
  }

  let result: unknown = value;
  if (Object.hasOwn(schema, "$ref")) {
    const target = resolveLocalSchemaRef(resourceRoot, schema.$ref);
    if (isSchemaObject(target) && !refs?.has(target)) {
      // Only guard reference cycles at the same value; child values can
      // legitimately reuse a recursive schema.
      const active = refs ?? new Set();
      active.add(target);
      try { result = secretRefsAsIds(result, target, resourceRoot, active); }
      finally { active.delete(target); }
    }
  }
  for (const keyword of ["allOf", "anyOf", "oneOf"] as const) {
    const branches = schema[keyword];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) result = secretRefsAsIds(result, branch, resourceRoot, refs);
  }

  if (Array.isArray(result)) {
    const tuple = Array.isArray(schema.prefixItems) ? schema.prefixItems : Array.isArray(schema.items) ? schema.items : undefined;
    const rest = Array.isArray(schema.items) ? schema.additionalItems : schema.items;
    if (!tuple && !isSchemaObject(rest)) return result;
    let updated: unknown[] | undefined;
    for (const [index, item] of result.entries()) {
      const normalized = secretRefsAsIds(item, tuple && index < tuple.length ? tuple[index] : rest, resourceRoot);
      if (normalized !== item) (updated ??= [...result])[index] = normalized;
    }
    return updated ?? result;
  }

  if (!isSchemaObject(result)) return result;
  const properties = schema.properties;
  const patterns = isSchemaObject(schema.patternProperties)
    ? Object.entries(schema.patternProperties).map(([pattern, child]) => [new RegExp(pattern, "u"), child] as const)
    : [];
  if (!isSchemaObject(properties) && !patterns.length && !isSchemaObject(schema.additionalProperties)) return result;
  let updated: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(result)) {
    const named = isSchemaObject(properties) && Object.hasOwn(properties, key);
    let normalized = named ? secretRefsAsIds(value, properties[key], resourceRoot) : value;
    let matched = false;
    for (const [pattern, child] of patterns) {
      if (!pattern.test(key)) continue;
      matched = true;
      normalized = secretRefsAsIds(normalized, child, resourceRoot);
    }
    if (!named && !matched) normalized = secretRefsAsIds(value, schema.additionalProperties, resourceRoot);
    if (normalized !== value) (updated ??= { ...result })[key] = normalized;
  }
  return updated ?? result;
}

/**
 * Validate a config object against a JSON Schema.
 *
 * @param configJson - The configuration values to validate.
 * @param schema - The JSON Schema from the plugin manifest's `instanceConfigSchema`.
 * @returns Validation result with structured field errors on failure.
 */
export function validateInstanceConfig(
  configJson: Record<string, unknown>,
  schema: JsonSchema,
): ConfigValidationResult {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const AjvCtor = (Ajv as any).default ?? Ajv;
  const ajv = new AjvCtor({ allErrors: true });
  // ajv-formats v3 default export is a FormatsPlugin object; call it as a plugin.
  const applyFormats = (addFormats as any).default ?? addFormats;
  applyFormats(ajv);
  // Register the secret-ref format used by plugin manifests to mark fields that
  // hold a Paperclip secret UUID rather than a raw value. The format is a UI
  // hint only — UUID validation happens in the secrets handler at resolve time.
  ajv.addFormat("secret-ref", { validate: () => true });
  const validate = ajv.compile(schema);
  const valid = validate(secretRefsAsIds(configJson, schema, schema));

  if (valid) {
    return { valid: true };
  }

  const errors = (validate.errors ?? []).map((err: ErrorObject) => ({
    field: err.instancePath || "/",
    message: err.message ?? "validation failed",
  }));

  return { valid: false, errors };
}
