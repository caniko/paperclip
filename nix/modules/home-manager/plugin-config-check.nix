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
  isNonSecret = isSecretKey: value:
    if builtins.isString value
    then
      builtins.match tokenPattern (lib.trim value) == null
      && builtins.match "[A-Za-z][A-Za-z0-9+.-]*://[^/[:space:]]*@.*" value == null
    else if builtins.isList value
    then lib.all (isNonSecret isSecretKey) value
    else if builtins.isAttrs value
    then (value.type or null) != "secret_ref" && lib.all (key: !isSecretKey key && isNonSecret isSecretKey value.${key}) (builtins.attrNames value)
    else true;

  # Mirror SECRET_LIKE_CONFIG_KEY_PATTERN in server/src/services/managed-config.ts.
  isManagedSecretKey = key:
    builtins.match ".*(api[-_]?key|token|secret|password|credential).*" (lib.toLower key) != null;
  checkEnvironmentConfig = env: field:
    !(builtins.hasAttr field env)
    || (builtins.isAttrs env.${field} && isNonSecret isManagedSecretKey env.${field});
in {
  inherit isCredentialKey;
  checkManifest = manifest: let
    plugins = manifest.plugins or null;
  in
    assert lib.assertMsg (plugins == null || (
      builtins.isAttrs plugins
      && lib.all (plugin: builtins.isAttrs plugin && isNonSecret isCredentialKey (plugin.config or null)) (builtins.attrValues plugins)
    ))
    "Paperclip declared plugins must be an attribute set of plugin objects with nonsecret configuration.";
    manifest;
  checkManagedConfig = config:
    assert lib.assertMsg (config == null || (
      builtins.isAttrs config
      && (!(config ? environments) || (
        builtins.isList config.environments
        && lib.all (env:
          builtins.isAttrs env
          && checkEnvironmentConfig env "config"
          && checkEnvironmentConfig env "driverConfig")
        config.environments
      ))
    ))
    "Paperclip managedConfig must be an object with an optional environments list of objects; config and driverConfig must be nonsecret objects when present.";
    config;
}
