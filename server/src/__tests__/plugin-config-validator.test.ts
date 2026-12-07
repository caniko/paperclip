import { describe, expect, it } from "vitest";
import type { JsonSchema } from "@paperclipai/shared";
import { validateInstanceConfig } from "../services/plugin-config-validator.js";

const SECRET_ID = "11111111-1111-4111-8111-111111111111";
const binding = { type: "secret_ref", secretId: SECRET_ID, version: "latest" };

// The shape plugin manifests use: a string field marked as a secret reference.
const schema = {
  type: "object",
  properties: {
    apiKey: { type: "string", title: "API key", format: "secret-ref" },
    region: { type: "string" },
    auth: {
      type: "object",
      properties: { token: { type: "string", format: "secret-ref" } },
      additionalProperties: false,
    },
  },
  required: ["apiKey"],
  additionalProperties: false,
} as unknown as JsonSchema;

describe("validateInstanceConfig secret-ref fields", () => {
  it("accepts the secret_ref binding object the settings form saves for a string secret-ref field", () => {
    const configJson = { apiKey: binding, region: "us", auth: { token: { ...binding, version: 2 } } };
    expect(validateInstanceConfig(configJson, schema)).toEqual({ valid: true });
    // Validation does not rewrite what gets stored or sent to the worker.
    expect(configJson.apiKey).toEqual(binding);
  });

  it("still enforces the rest of the schema around a binding", () => {
    expect(validateInstanceConfig({ apiKey: binding, region: 5 }, schema)).toMatchObject({
      valid: false,
      errors: [{ field: "/region" }],
    });
    expect(validateInstanceConfig({ region: "us" }, schema).valid).toBe(false);
  });

  it("rejects objects that are not valid secret_ref bindings and objects in ordinary string fields", () => {
    expect(validateInstanceConfig({ apiKey: { type: "secret_ref", secretId: "not-a-uuid" } }, schema)).toMatchObject({
      valid: false,
      errors: [{ field: "/apiKey", message: "must be string" }],
    });
    expect(validateInstanceConfig({ apiKey: binding, region: binding }, schema)).toMatchObject({
      valid: false,
      errors: [{ field: "/region", message: "must be string" }],
    });
  });
});

describe("validateInstanceConfig secret-ref array items", () => {
  const arraySchema = {
    type: "object",
    properties: {
      keys: { type: "array", items: { type: "string", format: "secret-ref" } },
      accounts: {
        type: "array",
        items: {
          type: "object",
          properties: { name: { type: "string" }, token: { type: "string", format: "secret-ref" } },
          required: ["name", "token"],
          additionalProperties: false,
        },
      },
    },
    additionalProperties: false,
  } as unknown as JsonSchema;

  it("accepts bindings the settings form saves in array items and nested array objects", () => {
    const configJson = {
      keys: [binding, { ...binding, version: 3 }],
      accounts: [{ name: "primary", token: binding }],
    };
    expect(validateInstanceConfig(configJson, arraySchema)).toEqual({ valid: true });
    expect(configJson.keys[0]).toEqual(binding);
    expect(configJson.accounts[0]!.token).toEqual(binding);
  });

  it("still rejects malformed bindings and wrong types inside arrays", () => {
    expect(validateInstanceConfig({ keys: [binding, { type: "secret_ref", secretId: "nope" }] }, arraySchema)).toMatchObject({
      valid: false,
      errors: [{ field: "/keys/1", message: "must be string" }],
    });
    expect(validateInstanceConfig({ accounts: [{ name: binding, token: binding }] }, arraySchema)).toMatchObject({
      valid: false,
      errors: [{ field: "/accounts/0/name", message: "must be string" }],
    });
  });

  it("normalizes explicit tuple slots and additional items, but not ordinary string slots", () => {
    const reference = { type: "string", format: "secret-ref" };
    const schema = { type: "object", properties: {
      keys: { type: "array", items: [{ type: "string" }, reference], additionalItems: reference },
    } };
    expect(validateInstanceConfig({ keys: ["primary", binding, binding] }, schema)).toEqual({ valid: true });
    expect(validateInstanceConfig({ keys: [binding, binding, binding] }, schema)).toMatchObject({
      valid: false, errors: [{ field: "/keys/0", message: "must be string" }],
    });
  });
  it("normalizes object bindings resolved against a nested $id schema resource root", () => {
    const nestedSchema = {
      type: "object",
      definitions: { field: { type: "string" } },
      properties: {
        child: {
          $id: "https://example.test/nested-validator.json",
          type: "object",
          definitions: { field: { type: "string", format: "secret-ref" } },
          properties: { signing: { $ref: "#/definitions/field" }, note: { type: "string" } },
        },
      },
    };
    expect(validateInstanceConfig({ child: { signing: binding, note: "ok" } }, nestedSchema)).toEqual({ valid: true });
    expect(validateInstanceConfig({ child: { signing: { type: "secret_ref", secretId: "bad" }, note: "ok" } }, nestedSchema)).toMatchObject({
      valid: false,
      errors: [{ field: "/child/signing", message: "must be string" }],
    });
  });

  it.each(["oneOf", "anyOf"] as const)("keeps secret_ref binding acceptance branch-local across mode-discriminated %s refs", (keyword) => {
    const discriminated = {
      type: "object",
      definitions: {
        plainVariant: {
          type: "object",
          properties: { mode: { const: "plain" }, value: { type: "string" } },
          required: ["mode", "value"],
          additionalProperties: false,
        },
        secretVariant: {
          type: "object",
          properties: { mode: { const: "secret" }, value: { type: "string", format: "secret-ref" } },
          required: ["mode", "value"],
          additionalProperties: false,
        },
      },
      [keyword]: [{ $ref: "#/definitions/plainVariant" }, { $ref: "#/definitions/secretVariant" }],
    } as unknown as JsonSchema;
    expect(validateInstanceConfig({ mode: "secret", value: binding }, discriminated)).toEqual({ valid: true });
    expect(validateInstanceConfig({ mode: "plain", value: "ordinary-text" }, discriminated)).toEqual({ valid: true });
    expect(validateInstanceConfig({ mode: "plain", value: binding }, discriminated).valid).toBe(false);
  });

  it("preserves the enclosing resource root for Draft-07 fragment-only $id anchors", () => {
    const anchored = {
      type: "object",
      definitions: { field: { type: "string", format: "secret-ref" } },
      properties: {
        section: {
          $id: "#section",
          type: "object",
          properties: { signing: { $ref: "#/definitions/field" }, note: { type: "string" } },
        },
      },
    } as unknown as JsonSchema;
    expect(validateInstanceConfig({ section: { signing: binding, note: "ok" } }, anchored)).toEqual({ valid: true });
    expect(validateInstanceConfig({ section: { signing: { type: "secret_ref", secretId: "bad" }, note: "ok" } }, anchored).valid).toBe(false);
  });

  it("normalizes bindings when a pointer crosses an intermediate $id schema resource", () => {
    const crossing = {
      type: "object",
      definitions: { field: { type: "string" } },
      properties: {
        inner: {
          $id: "https://example.test/inner-cross.json",
          type: "object",
          definitions: {
            field: { type: "string", format: "secret-ref" },
            box: { type: "object", properties: { signing: { $ref: "#/definitions/field" }, note: { type: "string" } } },
          },
        },
        alias: { $ref: "#/properties/inner/definitions/box" },
      },
    } as unknown as JsonSchema;
    expect(validateInstanceConfig({ alias: { signing: binding, note: "ok" } }, crossing)).toEqual({ valid: true });
  });

  it("supports secret fields named default, local refs inside secret fields, and parent type + allOf conjunctions", () => {
    const complex = {
      $id: "https://example.test/complex-secret.json",
      type: "object",
      definitions: {
        nonEmptyString: { type: "string", minLength: 1 },
        secretMarker: { format: "secret-ref" },
      },
      properties: {
        default: { type: "string", format: "secret-ref" },
        refInsideSecret: { format: "secret-ref", allOf: [{ $ref: "#/definitions/nonEmptyString" }] },
        parentTypeWithAllOf: { type: "string", allOf: [{ $ref: "#/definitions/secretMarker" }] },
      },
      additionalProperties: false,
    } as unknown as JsonSchema;
    expect(validateInstanceConfig({
      default: binding,
      refInsideSecret: binding,
      parentTypeWithAllOf: binding,
    }, complex)).toEqual({ valid: true });
    expect(validateInstanceConfig({
      default: { type: "secret_ref", secretId: "bad" },
    }, complex).valid).toBe(false);
    expect(validateInstanceConfig({
      parentTypeWithAllOf: { type: "secret_ref", secretId: "bad" },
    }, complex).valid).toBe(false);
  });

  it("resolves nested relative $id resources and Draft-07 schema dependencies while preserving array dependencies", () => {
    const relAndDeps = {
      $id: "https://example.test/dir/root.json",
      type: "object",
      properties: {
        child: {
          $id: "sub.json",
          type: "object",
          definitions: { secret: { type: "string", format: "secret-ref" } },
          properties: { signing: { $ref: "#/definitions/secret" } },
        },
        useAuth: { type: "boolean" },
        depTrigger: { type: "string" },
        depTarget: { type: "string" },
      },
      dependencies: {
        useAuth: {
          properties: {
            depSecret: { type: "string", format: "secret-ref" },
          },
          required: ["depSecret"],
        },
        depTrigger: ["depTarget"],
      },
    } as unknown as JsonSchema;
    expect(validateInstanceConfig({
      child: { signing: binding },
      useAuth: true,
      depSecret: binding,
      depTrigger: "go",
      depTarget: "present",
    }, relAndDeps)).toEqual({ valid: true });
    expect(validateInstanceConfig({
      child: { signing: binding },
      useAuth: true,
      depSecret: { type: "secret_ref", secretId: "bad" },
    }, relAndDeps).valid).toBe(false);
    expect(validateInstanceConfig({ depTrigger: "go" }, relAndDeps).valid).toBe(false);

    const relativeRoot = {
      $id: "dir/root.json",
      type: "object",
      properties: {
        child: {
          $id: "sub.json",
          type: "object",
          definitions: { secret: { type: "string", format: "secret-ref" } },
          properties: { signing: { $ref: "#/definitions/secret" } },
        },
      },
    } as unknown as JsonSchema;
    expect(validateInstanceConfig({ child: { signing: binding } }, relativeRoot)).toEqual({ valid: true });
    expect(validateInstanceConfig({ child: { signing: { type: "secret_ref", secretId: "bad" } } }, relativeRoot).valid).toBe(false);

    // Non-canonical relative root $id ("./dir/root.json") must resolve both
    // root-level and nested secret fields without MissingRefError.
    const dotRelativeRoot = {
      $id: "./dir/root.json",
      definitions: { rootSecret: { type: "string", format: "secret-ref" } },
      type: "object",
      properties: {
        token: { $ref: "#/definitions/rootSecret" },
        child: {
          $id: "sub.json",
          type: "object",
          properties: { signing: { $ref: "root.json#/definitions/rootSecret" } },
        },
      },
    } as unknown as JsonSchema;
    expect(validateInstanceConfig({ token: binding, child: { signing: binding } }, dotRelativeRoot)).toEqual({ valid: true });
    expect(validateInstanceConfig({ token: { type: "secret_ref", secretId: "bad" } }, dotRelativeRoot).valid).toBe(false);
  });
});

describe("validateInstanceConfig secret-ref parsing matches the secrets handler", () => {
  it("rejects a padded secret id that the secrets handler would also refuse", () => {
    expect(validateInstanceConfig({ apiKey: { ...binding, secretId: ` ${SECRET_ID} ` } }, schema)).toMatchObject({
      valid: false,
      errors: [{ field: "/apiKey", message: "must be string" }],
    });
  });
});
