lib: let
  # Mirror SECRET_PAYLOAD_KEY_RE in server/src/redaction.ts.
  isCredentialKey = key:
    builtins.match
    "[a-z0-9_-]*(api[-_]?key|access[-_]?token|auth(_?token)?|token|authorization([-_]?code)?|bearer|secrets?|passwd|passwords?|credentials?|jwt|private[-_]?key|cookie|connectionstring|browser[-_]?code|login[-_]?url)([-_]?(value|header|prod(uction)?|dev(elopment)?|test|staging|primary|secondary))*(_plain|_ref)?"
    (lib.toLower key)
    != null;

  # Mirror looksLikeCredentialToken in packages/shared/src/validators/secret.ts.
  tokenPattern = lib.concatStringsSep "|" [
    "(gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}"
    "sk-(ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}"
    "(sk|rk)_(live|test)_[A-Za-z0-9]{16,}"
    "xox[baprs]-[A-Za-z0-9-]{10,}"
    "(AKIA|ASIA)[0-9A-Z]{16}"
    "AIza[A-Za-z0-9_-]{20,}"
    "glpat-[A-Za-z0-9_-]{16,}"
    "(npm|hf|lin_api|sbp)_[A-Za-z0-9]{20,}"
    "SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}"
    "eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}"
    ".*-----BEGIN ([A-Z ]+ )?PRIVATE KEY-----.*"
    "[Bb][Ee][Aa][Rr][Ee][Rr][[:space:]]+[^[:space:]].*"
  ];
  hasNoPathValues = value:
    if builtins.isPath value
    then false
    else if builtins.isList value
    then lib.all hasNoPathValues value
    else if builtins.isAttrs value
    then lib.all hasNoPathValues (builtins.attrValues value)
    else true;
  # Match ECMAScript String.prototype.trim() boundary characters (ASCII whitespace + Unicode White_Space/LineTerminator/BOM).
  ecmascriptWhitespace = builtins.fromJSON ''[
    " ", "\t", "\n", "\r", "\u000b", "\u000c", "\u00a0", "\ufeff",
    "\u1680", "\u2000", "\u2001", "\u2002", "\u2003", "\u2004", "\u2005",
    "\u2006", "\u2007", "\u2008", "\u2009", "\u200a", "\u2028", "\u2029",
    "\u202f", "\u205f", "\u3000"
  ]'';
  trimStart = value: let
    ws = lib.findFirst (c: lib.hasPrefix c value) null ecmascriptWhitespace;
  in
    if ws == null then value else trimStart (lib.removePrefix ws value);
  trimEnd = value: let
    ws = lib.findFirst (c: lib.hasSuffix c value) null ecmascriptWhitespace;
  in
    if ws == null then value else trimEnd (lib.removeSuffix ws value);
  trimEcmascript = value: trimEnd (trimStart value);
  isNonSecret = isSecretKey: value:
    if builtins.isPath value
    then false
    else if builtins.isString value
    then let
      trimmed = trimEcmascript value;
    in
      builtins.match tokenPattern trimmed == null
      && builtins.match "[A-Za-z][A-Za-z0-9+.-]*://[^/[:space:]]*@.*" trimmed == null
    else if builtins.isList value
    then lib.all (isNonSecret isSecretKey) value
    else if builtins.isAttrs value
    then (value.type or null) != "secret_ref" && lib.all (key: !isSecretKey key && isNonSecret isSecretKey value.${key}) (builtins.attrNames value)
    else true;

  # Include both redaction keys and the server's SECRET_LIKE_CONFIG_KEY_PATTERN.
  isManagedSecretKey = key:
    isCredentialKey key
    || builtins.match ".*(api[-_]?key|token|secret|password|credential).*" (lib.toLower key) != null;
  hasOnlyKeys = allowed: value:
    lib.all (key: builtins.elem key allowed) (builtins.attrNames value);
  isRequiredTrimmedSafeString = isSecretKey: attrs: field:
    builtins.hasAttr field attrs
    && builtins.isString attrs.${field}
    && attrs.${field} != ""
    && trimEcmascript attrs.${field} == attrs.${field}
    && isNonSecret isSecretKey attrs.${field};
  isOptionalSafeString = isSecretKey: attrs: field:
    !(builtins.hasAttr field attrs)
    || (builtins.isString attrs.${field} && isNonSecret isSecretKey attrs.${field});
  isOptionalBool = attrs: field:
    !(builtins.hasAttr field attrs) || builtins.isBool attrs.${field};
  checkEnvironmentConfig = env: field:
    !(builtins.hasAttr field env)
    || (builtins.isAttrs env.${field} && isNonSecret isManagedSecretKey env.${field});
  # Mirror SANDBOX_ENTRY_KEYS and PLUGIN_ENTRY_KEYS in server/src/services/managed-config.ts.
  checkEnvironment = env:
    builtins.isAttrs env
    && (
      let driver = env.driver or "sandbox";
      in
        if driver == "sandbox"
        then
          hasOnlyKeys ["name" "description" "driver" "provider" "config"] env
          && lib.all (isRequiredTrimmedSafeString isManagedSecretKey env) ["name" "provider"]
          && lib.all (isOptionalSafeString isManagedSecretKey env) ["description" "driver"]
          && checkEnvironmentConfig env "config"
        else if driver == "plugin"
        then
          hasOnlyKeys ["name" "description" "driver" "pluginKey" "driverKey" "driverConfig" "runnerLifecycleMode" "instanceDefault"] env
          && lib.all (isRequiredTrimmedSafeString isManagedSecretKey env) ["name" "pluginKey" "driverKey"]
          && lib.all (isOptionalSafeString isManagedSecretKey env) ["description" "driver" "runnerLifecycleMode"]
          && isOptionalBool env "instanceDefault"
          && checkEnvironmentConfig env "driverConfig"
        else false
    );
in {
  inherit isCredentialKey;
  checkManifest = manifest:
    assert lib.assertMsg (!(manifest ? plugins) || (
      builtins.isAttrs manifest.plugins
      && hasNoPathValues manifest.plugins
      && lib.all (alias: !isCredentialKey alias && isNonSecret isCredentialKey alias) (builtins.attrNames manifest.plugins)
      && lib.all (plugin:
        builtins.isAttrs plugin
        && hasOnlyKeys ["pluginKey" "enabled" "config"] plugin
        && (plugin ? pluginKey && builtins.isString plugin.pluginKey && trimEcmascript plugin.pluginKey != "" && isNonSecret isCredentialKey plugin.pluginKey)
        && isOptionalBool plugin "enabled"
        && (!(plugin ? config) || (builtins.isAttrs plugin.config && isNonSecret isCredentialKey plugin.config)))
      (builtins.attrValues manifest.plugins)
    ))
    "Paperclip declared plugins must be an attribute set with nonsecret aliases and objects with only string pluginKey, optional bool enabled, and optional nonsecret, path-free config fields.";
    manifest;
  checkManagedConfig = config:
    assert lib.assertMsg (config == null || (
      builtins.isAttrs config
      && hasNoPathValues config
      && (!(config ? environments) || (
        builtins.isList config.environments
        && lib.all checkEnvironment config.environments
      ))
    ))
    "Paperclip managedConfig must be a path-free object with an optional environments list of sandbox or plugin objects containing only fields allowed for that driver; config and driverConfig must be nonsecret objects when present.";
    config;
}
