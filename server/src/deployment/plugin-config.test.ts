import { describe, expect, it } from "vitest";
import { validateDeclaredPluginConfig } from "./plugin-config.js";

const secretId = "1c9d8b27-e673-4af4-aab6-b36744acc894";
const reference = { type: "string", format: "secret-ref" };
const label = { type: "string" };

describe("declarative plugin config arrays", () => {
  it.each([
    { items: reference },
    { items: [reference, label] },
  ])("protects bare references selected by %j", (itemSchema) => {
    const schema = { type: "object", properties: {
      accounts: { type: "array", ...itemSchema }, label,
    } };
    const existing = { accounts: [secretId], label: "old" };
    expect(() => validateDeclaredPluginConfig({ label: "new" }, schema, existing)).not.toThrow();
    expect(() => validateDeclaredPluginConfig({ accounts: [] }, schema, existing))
      .toThrow("cannot replace a value containing a runtime secret binding");
    expect(() => validateDeclaredPluginConfig({ accounts: [secretId] }, schema, {}))
      .toThrow("must not contain credentials");
  });

  it("checks prefixItems for bindings before instance schema validation", () => {
    const schema = { type: "object", properties: {
      accounts: { type: "array", prefixItems: [label, reference] },
    } };
    const accounts = ["primary", secretId];
    expect(() => validateDeclaredPluginConfig({ accounts: [] }, schema, { accounts }))
      .toThrow("cannot replace a value containing a runtime secret binding");
    expect(() => validateDeclaredPluginConfig({ accounts }, schema, {}))
      .toThrow("must not contain credentials");
  });

  it("walks nested array objects without treating ordinary UUIDs as secret refs", () => {
    const schema = { type: "object", properties: {
      accounts: { type: "array", items: { type: "object", properties: { id: label, signing: reference } } },
    } };
    const proposal = { accounts: [{ id: secretId }] };
    expect(() => validateDeclaredPluginConfig(proposal, schema, { accounts: [] })).not.toThrow();
    expect(() => validateDeclaredPluginConfig(proposal, schema, { accounts: [{ id: secretId, signing: secretId }] }))
      .toThrow("cannot replace a value containing a runtime secret binding");
  });
});

describe("declarative plugin config references and dynamic properties", () => {
  it.each([
    { $ref: "#/definitions/bindings" },
    { additionalProperties: reference },
    { patternProperties: { "^slot": reference } },
  ])("accepts an unrelated label update with an existing binding under %j", (accountSchema) => {
    const schema = {
      type: "object",
      definitions: { bindings: { type: "object", allOf: [{ properties: { slot1: reference } }] } },
      properties: { accounts: { type: "object", ...accountSchema }, label },
    };
    const existing = { accounts: { slot1: { type: "secret_ref", secretId } }, label: "old" };
    validateDeclaredPluginConfig({ label: "new" }, schema, existing);
    expect(existing).toEqual({ accounts: { slot1: { type: "secret_ref", secretId } }, label: "old" });
  });

  it.each(["$defs", "definitions"])("protects a local reference through %s", (keyword) => {
    const schema = {
      type: "object",
      [keyword]: { "a/b~c": { type: "object", allOf: [{ properties: { signing: reference } }], properties: { label } } },
      properties: { account: { $ref: `#/${keyword}/a~1b~0c` }, label },
    };
    const existing = { account: { signing: secretId, label: "old" } };
    expect(() => validateDeclaredPluginConfig({ label: "new" }, schema, existing)).not.toThrow();
    expect(() => validateDeclaredPluginConfig({ account: { label: "new" } }, schema, existing))
      .toThrow("cannot replace a value containing a runtime secret binding");
    expect(() => validateDeclaredPluginConfig(existing, schema, undefined)).toThrow("must not contain credentials");
  });

  it.each([
    { additionalProperties: reference },
    { patternProperties: { "^slot": reference } },
    { anyOf: [{ additionalProperties: reference }, {}] },
    { oneOf: [{ patternProperties: { "^slot": reference } }, {}] },
  ])("protects dynamic fields selected by %j", (dynamic) => {
    const schema = { type: "object", properties: { accounts: { type: "object", ...dynamic } } };
    const existing = { accounts: { slot1: secretId } };
    expect(() => validateDeclaredPluginConfig({ accounts: {} }, schema, existing))
      .toThrow("cannot replace a value containing a runtime secret binding");
    expect(() => validateDeclaredPluginConfig(existing, schema, undefined)).toThrow("must not contain credentials");
  });

  it.each([undefined, true])("protects explicit bindings under open additionalProperties=%j", (additionalProperties) => {
    const accounts = { slot1: [{ type: "secret_ref", secretId }] };
    const schema = { type: "object", properties: { accounts: {
      type: "object", ...(additionalProperties === undefined ? {} : { additionalProperties }),
    } } };
    expect(() => validateDeclaredPluginConfig({ accounts: {} }, schema, { accounts }))
      .toThrow("cannot replace a value containing a runtime secret binding");
    expect(() => validateDeclaredPluginConfig({ accounts }, schema, undefined)).toThrow("must not contain credentials");
  });

  it("follows a recursive schema at each nested value", () => {
    const schema = {
      type: "object", properties: { account: { $ref: "#/definitions/account" } },
      definitions: { account: { type: "object", properties: {
        children: { type: "array", items: { $ref: "#/definitions/account" } },
        signing: reference, label,
      } } },
    };
    const replacement = { account: { children: [{ label: "safe" }] } };
    const existing = { account: { children: [{ children: [{ signing: secretId }] }] } };
    expect(() => validateDeclaredPluginConfig(replacement, schema, undefined)).not.toThrow();
    expect(() => validateDeclaredPluginConfig(replacement, schema, existing))
      .toThrow("cannot replace a value containing a runtime secret binding");
    expect(() => validateDeclaredPluginConfig(existing, schema, undefined)).toThrow("must not contain credentials");
  });

  it("rejects a cycle without value descent instead of recursing indefinitely", () => {
    const schema = { type: "object", properties: { account: { $ref: "#/definitions/a" } }, definitions: {
      a: { $ref: "#/definitions/b" }, b: { $ref: "#/definitions/a" },
    } };
    expect(() => validateDeclaredPluginConfig({ account: {} }, schema, undefined)).toThrow("cyclic schema reference");
  });

  it.each(["https://example.test/schema.json", "#/definitions/missing"])("rejects an unsupported reference %s", ($ref) => {
    const schema = { type: "object", properties: { account: { $ref } } };
    expect(() => validateDeclaredPluginConfig({ account: {} }, schema, undefined))
      .toThrow("requires resolvable local schema references");
  });

  it("resolves local refs against a nested $id schema resource root", () => {
    const schema = {
      type: "object",
      definitions: { field: { type: "string" } },
      properties: {
        label,
        child: {
          $id: "https://example.test/child.json",
          type: "object",
          definitions: { field: reference },
          properties: { signing: { $ref: "#/definitions/field" }, note: label },
        },
      },
    };
    const existing = { child: { signing: { type: "secret_ref", secretId }, note: "keep" } };
    expect(() => validateDeclaredPluginConfig({ label: "updated" }, schema, existing)).not.toThrow();
    expect(() => validateDeclaredPluginConfig({ child: { note: "override" } }, schema, { child: { signing: secretId } }))
      .toThrow("cannot replace a value containing a runtime secret binding");
    expect(() => validateDeclaredPluginConfig({ child: { signing: "opaque" } }, schema, undefined))
      .toThrow("must not contain credentials");
  });

  it("carries the effective resource root when a local pointer crosses an intermediate $id", () => {
    const schema = {
      type: "object",
      definitions: { field: { type: "string" } },
      properties: {
        label,
        inner: {
          $id: "https://example.test/intermediate-root.json",
          type: "object",
          definitions: {
            field: reference,
            box: {
              type: "object",
              properties: { signing: { $ref: "#/definitions/field" }, note: label },
            },
          },
        },
        alias: { $ref: "#/properties/inner/definitions/box" },
      },
    };
    const existing = { alias: { signing: { type: "secret_ref", secretId }, note: "keep" } };
    expect(() => validateDeclaredPluginConfig({ label: "updated" }, schema, existing)).not.toThrow();
    expect(() => validateDeclaredPluginConfig({ alias: { note: "override" } }, schema, { alias: { signing: secretId } }))
      .toThrow("cannot replace a value containing a runtime secret binding");
    expect(() => validateDeclaredPluginConfig({ alias: { signing: "opaque" } }, schema, undefined))
      .toThrow("must not contain credentials");
  });

  it("preserves the enclosing resource root across Draft-07 fragment-only $id anchors", () => {
    const schema = {
      type: "object",
      definitions: { field: reference },
      properties: {
        label,
        section: {
          $id: "#section",
          type: "object",
          properties: { signing: { $ref: "#/definitions/field" }, note: label },
        },
        alias: { $ref: "#/properties/section" },
      },
    };
    const existing = { section: { signing: { type: "secret_ref", secretId }, note: "keep" } };
    expect(() => validateDeclaredPluginConfig({ label: "updated" }, schema, existing)).not.toThrow();
    expect(() => validateDeclaredPluginConfig({ alias: { note: "override" } }, schema, { alias: { signing: secretId } }))
      .toThrow("cannot replace a value containing a runtime secret binding");
    expect(() => validateDeclaredPluginConfig({ section: { signing: "opaque" } }, schema, undefined))
      .toThrow("must not contain credentials");
  });

  it.each(["oneOf", "anyOf"] as const)("applies branch-local discriminant exclusion for %s while staying conservative on ambiguous or existing secret branches", (keyword) => {
    const schema = {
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
          properties: { mode: { const: "secret" }, value: reference },
          required: ["mode", "value"],
          additionalProperties: false,
        },
      },
      [keyword]: [{ $ref: "#/definitions/plainVariant" }, { $ref: "#/definitions/secretVariant" }],
    };
    expect(() => validateDeclaredPluginConfig({ mode: "plain", value: "ordinary-text" }, schema, undefined)).not.toThrow();
    expect(() => validateDeclaredPluginConfig({ mode: "secret", value: "literal-secret" }, schema, undefined))
      .toThrow("must not contain credentials");
    expect(() => validateDeclaredPluginConfig({ value: "ambiguous-literal" }, schema, undefined))
      .toThrow("must not contain credentials");
    expect(() => validateDeclaredPluginConfig({ mode: "plain", value: "ordinary-text" }, schema, { mode: "secret", value: secretId }))
      .toThrow("cannot replace a value containing a runtime secret binding");
  });

  it("uses structural equality for object/array const and enum discriminants", () => {
    const schema = {
      type: "object",
      oneOf: [
        {
          type: "object",
          properties: {
            selector: { const: { kind: "secret", tags: ["a"] } },
            value: reference,
          },
          required: ["selector", "value"],
          additionalProperties: false,
        },
        {
          type: "object",
          properties: {
            selector: { enum: [{ kind: "plain", tags: ["b"] }] },
            value: { type: "string" },
          },
          required: ["selector", "value"],
          additionalProperties: false,
        },
      ],
    };
    expect(() => validateDeclaredPluginConfig({
      selector: { kind: "secret", tags: ["a"] },
      value: "literal-secret",
    }, schema, undefined)).toThrow("must not contain credentials");
    expect(() => validateDeclaredPluginConfig({
      selector: { kind: "plain", tags: ["b"] },
      value: "ordinary-text",
    }, schema, undefined)).not.toThrow();
    // Signed zeros are equal under JSON Schema (Ajv).
    const zeroSchema = {
      type: "object",
      oneOf: [
        { type: "object", properties: { zero: { const: { n: 0 } }, value: reference }, required: ["zero", "value"], additionalProperties: false },
        { type: "object", properties: { zero: { const: { n: 1 } }, value: { type: "string" } }, required: ["zero", "value"], additionalProperties: false },
      ],
    };
    expect(() => validateDeclaredPluginConfig({ zero: { n: -0 }, value: "literal-secret" }, zeroSchema, undefined))
      .toThrow("must not contain credentials");
  });

  it("enforces Draft-07 schema dependencies when triggered while keeping unrelated updates allowed", () => {
    const schema = {
      type: "object",
      properties: { useAuth: { type: "boolean" }, label },
      dependencies: {
        useAuth: {
          properties: {
            depSecret: reference,
            nested: { type: "object", properties: { depSecret: reference, note: label } },
          },
        },
      },
    };
    expect(() => validateDeclaredPluginConfig({ useAuth: true, depSecret: "literal" }, schema, undefined))
      .toThrow("must not contain credentials");
    expect(() => validateDeclaredPluginConfig({ depSecret: "literal" }, schema, { useAuth: true }))
      .toThrow("must not contain credentials");
    expect(() => validateDeclaredPluginConfig({ nested: { note: "clean" } }, schema, { useAuth: true, nested: { depSecret: secretId } }))
      .toThrow("cannot replace a value containing a runtime secret binding");
    expect(() => validateDeclaredPluginConfig({ label: "updated" }, schema, { useAuth: true, depSecret: { type: "secret_ref", secretId } }))
      .not.toThrow();

    // When a stored object supplies both the trigger and a non-secret union
    // discriminant, a value-only patch must exclude the secret branch using
    // the merged context while still scanning only the patched keys.
    const unionDepSchema = {
      type: "object",
      properties: { trigger: { type: "boolean" }, mode: { type: "string" }, value: { type: "string" } },
      dependencies: {
        trigger: {
          oneOf: [
            { properties: { mode: { const: "plain" }, value: { type: "string" } }, required: ["mode", "value"] },
            { properties: { mode: { const: "secret" }, value: reference }, required: ["mode", "value"] },
          ],
        },
      },
    };
    expect(() => validateDeclaredPluginConfig(
      { value: "ordinary-text" },
      unionDepSchema,
      { trigger: true, mode: "plain", value: "previous" },
    )).not.toThrow();
    expect(() => validateDeclaredPluginConfig(
      { value: "literal-secret" },
      unionDepSchema,
      { trigger: true, mode: "secret", value: secretId },
    )).toThrow("must not contain credentials");
    expect(() => validateDeclaredPluginConfig(
      { mode: "plain", value: "ordinary-text" },
      unionDepSchema,
      { trigger: true, mode: "secret", value: secretId },
    )).toThrow("cannot replace a value containing a runtime secret binding");

    // Stored secret_ref bindings are projected to secretId by the validator,
    // so a discriminator matching secretId must keep the secret branch eligible.
    const bindingDiscriminatorSchema = {
      type: "object",
      oneOf: [
        {
          properties: {
            selector: { type: "string", format: "secret-ref", const: secretId },
            value: reference,
          },
          required: ["selector", "value"],
        },
        {
          properties: {
            selector: { type: "string", const: "plain-selector" },
            value: { type: "string" },
          },
          required: ["selector", "value"],
        },
      ],
    };
    expect(() => validateDeclaredPluginConfig(
      { value: "literal-secret" },
      bindingDiscriminatorSchema,
      { selector: { type: "secret_ref", secretId }, value: "other-secret-id" },
    )).toThrow("must not contain credentials");

    // An unmarked selector const/enum is NOT projected by the validator, so a
    // stored binding object uniquely selects the object-selector plain branch
    // and allows a value-only update.
    const unmarkedDiscriminatorSchema = {
      type: "object",
      oneOf: [
        {
          properties: {
            selector: { type: "object" },
            value: { type: "string" },
          },
          required: ["selector", "value"],
        },
        {
          properties: {
            selector: { const: secretId },
            value: reference,
          },
          required: ["selector", "value"],
        },
      ],
    };
    expect(() => validateDeclaredPluginConfig(
      { value: "ordinary-text" },
      unmarkedDiscriminatorSchema,
      { selector: { type: "secret_ref", secretId }, value: "previous" },
    )).not.toThrow();

    // When a union branch itself is wrapped (marked secret-ref), originalAjv
    // validates descendants without projecting child bindings, so an object
    // const on a marked child matches the raw stored binding and keeps the
    // secret-bearing branch eligible.
    const wrappedBranchSchema = {
      type: "object",
      oneOf: [
        {
          format: "secret-ref",
          properties: {
            selector: { format: "secret-ref", const: { type: "secret_ref", secretId } },
            value: { type: "string" },
          },
          required: ["selector", "value"],
        },
        {
          properties: {
            selector: { const: "plain-selector" },
            value: { type: "string" },
          },
          required: ["selector", "value"],
        },
      ],
    };
    expect(() => validateDeclaredPluginConfig(
      { value: "literal-secret" },
      wrappedBranchSchema,
      { selector: { type: "secret_ref", secretId }, value: "previous" },
    )).toThrow("must not contain credentials");

    // When the merged root itself forms a secret_ref binding under a wrapped
    // branch, originalAjv validates the projected secretId string (ignoring
    // `properties`), so a mismatching property const must not exclude the branch.
    const bindingRootBranchSchema = {
      type: "object",
      oneOf: [
        {
          format: "secret-ref",
          properties: {
            type: { const: "other-type" },
          },
        },
        {
          properties: {
            type: { const: "plain" },
          },
          required: ["type"],
        },
      ],
    };
    expect(() => validateDeclaredPluginConfig(
      { secretId },
      bindingRootBranchSchema,
      { type: "secret_ref" },
    )).toThrow("must not contain credentials");
  });
});
