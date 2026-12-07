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
