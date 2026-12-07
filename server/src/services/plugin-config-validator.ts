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
import { isSchemaObject } from "./json-schema-secret-refs.js";

export interface ConfigValidationResult {
  valid: boolean;
  errors?: { field: string; message: string }[];
}

const LITERAL_SCHEMA_KEYS = new Set(["const", "enum", "default", "examples"]);
const STRUCTURAL_WRAPPER_KEYS = new Set(["$id", "$defs", "definitions"]);

/**
 * Secret-ref fields are declared `type: "string"`, but the settings form and the
 * plugin secrets API store the `{ type: "secret_ref", secretId, version }` binding
 * object there. Rewrite only `format: "secret-ref"` schema nodes to a custom Ajv
 * keyword so binding acceptance stays branch-local under `oneOf`/`anyOf`, `$ref`,
 * nested `$id`, and dynamic properties without mutating or pre-normalizing input.
 */
function rewriteSecretRefNodes(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(rewriteSecretRefNodes);
  if (!isSchemaObject(node)) return node;

  const rewritten: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    rewritten[key] = LITERAL_SCHEMA_KEYS.has(key) ? value : rewriteSecretRefNodes(value);
  }
  if (rewritten.format !== "secret-ref") return rewritten;

  const wrapper: Record<string, unknown> = {};
  const inner: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rewritten)) {
    if (STRUCTURAL_WRAPPER_KEYS.has(key)) wrapper[key] = value;
    else inner[key] = value;
  }
  wrapper.paperclipSecretRef = inner;
  return wrapper;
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
  ajv.addKeyword({
    keyword: "paperclipSecretRef",
    errors: true,
    compile(innerSchema: Record<string, unknown>) {
      const validateInner = ajv.compile(innerSchema);
      const validateSecretRef = Object.assign(
        (data: unknown, dataCxt?: { instancePath?: string }) => {
          const binding =
            data !== null && typeof data === "object" && !Array.isArray(data)
              ? envBindingSecretRefSchema.safeParse(data)
              : null;
          const target = binding?.success ? binding.data.secretId : data;
          const ok = Boolean(validateInner(target));
          if (!ok) {
            const prefix = dataCxt?.instancePath ?? "";
            validateSecretRef.errors = (validateInner.errors ?? []).map((err: ErrorObject) => ({
              ...err,
              instancePath: `${prefix}${err.instancePath}`,
            }));
          } else {
            validateSecretRef.errors = null;
          }
          return ok;
        },
        { errors: null as ErrorObject[] | null },
      );
      return validateSecretRef;
    },
  });
  const validate = ajv.compile(rewriteSecretRefNodes(schema) as JsonSchema);
  const valid = validate(configJson);

  if (valid) {
    return { valid: true };
  }

  const errors = (validate.errors ?? []).map((err: ErrorObject) => ({
    field: err.instancePath || "/",
    message: err.message ?? "validation failed",
  }));

  return { valid: false, errors };
}
