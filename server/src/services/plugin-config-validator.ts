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
import { isSchemaObject, isSchemaResourceId, resolveLocalSchemaRef } from "./json-schema-secret-refs.js";

export interface ConfigValidationResult {
  valid: boolean;
  errors?: { field: string; message: string }[];
}

const SCHEMA_MAP_KEYS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
const SCHEMA_ARRAY_KEYS = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const SCHEMA_VALUE_KEYS = new Set([
  "items",
  "additionalItems",
  "additionalProperties",
  "contains",
  "propertyNames",
  "if",
  "then",
  "else",
  "not",
  "unevaluatedItems",
  "unevaluatedProperties",
]);
const STRUCTURAL_WRAPPER_KEYS = new Set(["$id", "$defs", "definitions"]);
const NON_VALIDATION_SIBLING_KEYS = new Set(["$id", "$defs", "definitions", "$ref", "title", "description", "default", "examples", "$comment"]);

function createConfiguredAjv() {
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
  return ajv;
}

function encodePointerSegment(segment: string): string {
  return encodeURIComponent(segment.replaceAll("~", "~0").replaceAll("/", "~1"));
}

export function schemaMarksSecretRef(
  node: unknown,
  resourceRoot: Record<string, unknown>,
  seen = new Set<Record<string, unknown>>(),
): boolean {
  if (!isSchemaObject(node) || seen.has(node)) return false;
  seen.add(node);
  try {
    const activeRoot = isSchemaResourceId(node.$id) ? node : resourceRoot;
    if (node.format === "secret-ref") return true;
    if (Object.hasOwn(node, "$ref")) {
      const resolved = resolveLocalSchemaRef(activeRoot, node.$ref);
      if (resolved && schemaMarksSecretRef(resolved.target, resolved.resourceRoot, seen)) return true;
    }
    if (Array.isArray(node.allOf) && node.allOf.some((branch) => schemaMarksSecretRef(branch, activeRoot, seen))) {
      return true;
    }
    return false;
  } finally {
    seen.delete(node);
  }
}

export function projectSecretRefValidatorValue(data: unknown): unknown {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return data;
  const parsed = envBindingSecretRefSchema.safeParse(data);
  return parsed.success ? parsed.data.secretId : data;
}

/**
 * Secret-ref fields are declared `type: "string"`, but the settings form and the
 * plugin secrets API store the `{ type: "secret_ref", secretId, version }` binding
 * object there. Rewrite secret-ref schema nodes (including `allOf` conjunctions
 * on the same value) to a custom Ajv keyword that validates the projected ID
 * against the unmodified subschema in its original Ajv resource. This preserves
 * enclosing `$id`/`$defs`/`definitions` for local `$ref`s and keeps binding
 * acceptance branch-local under `oneOf`/`anyOf`.
 */
function rewriteSecretRefSchema(
  node: unknown,
  resourceRoot: Record<string, unknown>,
  resourceUri: string,
  pointer: string,
  resolveUri: (base: string, relative: string) => string,
): unknown {
  if (!isSchemaObject(node)) return node;

  const hasId = isSchemaResourceId(node.$id);
  const activeRoot = hasId ? node : resourceRoot;
  const activeUri = hasId
    ? (resolveUri(resourceUri, (node.$id as string).trim()).split("#")[0]! || resourceUri)
    : resourceUri;
  const activePointer = hasId ? "#" : pointer;
  const childPointer = (segment: string) =>
    activePointer === "#" ? `#/${encodePointerSegment(segment)}` : `${activePointer}/${encodePointerSegment(segment)}`;

  const rewritten: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (SCHEMA_MAP_KEYS.has(key) && isSchemaObject(value)) {
      const mapPrefix = childPointer(key);
      const mapCopy: Record<string, unknown> = {};
      for (const [entryKey, entrySchema] of Object.entries(value)) {
        mapCopy[entryKey] = rewriteSecretRefSchema(
          entrySchema,
          activeRoot,
          activeUri,
          `${mapPrefix}/${encodePointerSegment(entryKey)}`,
          resolveUri,
        );
      }
      rewritten[key] = mapCopy;
    } else if (key === "dependencies" && isSchemaObject(value)) {
      const mapPrefix = childPointer(key);
      const depCopy: Record<string, unknown> = {};
      for (const [entryKey, entryValue] of Object.entries(value)) {
        depCopy[entryKey] = isSchemaObject(entryValue)
          ? rewriteSecretRefSchema(
              entryValue,
              activeRoot,
              activeUri,
              `${mapPrefix}/${encodePointerSegment(entryKey)}`,
              resolveUri,
            )
          : entryValue;
      }
      rewritten[key] = depCopy;
    } else if (SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(value)) {
      const arrayPrefix = childPointer(key);
      rewritten[key] = value.map((item, index) =>
        rewriteSecretRefSchema(item, activeRoot, activeUri, `${arrayPrefix}/${index}`, resolveUri),
      );
    } else if (key === "items" && Array.isArray(value)) {
      const arrayPrefix = childPointer(key);
      rewritten[key] = value.map((item, index) =>
        rewriteSecretRefSchema(item, activeRoot, activeUri, `${arrayPrefix}/${index}`, resolveUri),
      );
    } else if (SCHEMA_VALUE_KEYS.has(key) && isSchemaObject(value)) {
      rewritten[key] = rewriteSecretRefSchema(value, activeRoot, activeUri, childPointer(key), resolveUri);
    } else {
      rewritten[key] = value;
    }
  }

  // Only wrap a node when it directly declares `format: "secret-ref"`, or
  // combines a secret-ref marker via `allOf` / sibling keywords with `$ref`.
  // A bare `{ $ref }` delegates directly to its target without double-wrapping.
  const hasValidationSiblings = Object.keys(node).some((key) => !NON_VALIDATION_SIBLING_KEYS.has(key));
  const shouldWrap =
    node.format === "secret-ref"
    || (Array.isArray(node.allOf) && schemaMarksSecretRef(node, activeRoot))
    || (Object.hasOwn(node, "$ref") && hasValidationSiblings && schemaMarksSecretRef(node, activeRoot));
  if (!shouldWrap) return rewritten;

  const wrapper: Record<string, unknown> = {};
  for (const key of STRUCTURAL_WRAPPER_KEYS) {
    if (Object.hasOwn(rewritten, key)) wrapper[key] = rewritten[key];
  }
  wrapper.paperclipSecretRef = `${activeUri}${activePointer}`;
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
  const originalAjv = createConfiguredAjv();
  const resolveUri = (base: string, relative: string): string => originalAjv.opts.uriResolver.resolve(base, relative);
  const rawRootId = isSchemaResourceId(schema.$id) ? schema.$id.trim() : null;
  const canonicalRootId = rawRootId !== null ? resolveUri("", rawRootId).split("#")[0]! : null;
  const rootUri = canonicalRootId || "https://paperclip.invalid/instance-config-root.json";
  originalAjv.addSchema(schema, rootUri);

  const ajv = createConfiguredAjv();
  ajv.addKeyword({
    keyword: "paperclipSecretRef",
    errors: true,
    compile(refUri: string) {
      const validateInner = originalAjv.compile({ $ref: refUri });
      const validateSecretRef = Object.assign(
        (data: unknown, dataCxt?: { instancePath?: string }) => {
          const target = projectSecretRefValidatorValue(data);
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
  const validate = ajv.compile(
    rewriteSecretRefSchema(schema, schema, canonicalRootId ? "" : rootUri, "#", resolveUri) as JsonSchema,
  );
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
