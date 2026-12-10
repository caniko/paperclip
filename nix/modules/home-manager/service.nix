{
  config,
  lib,
  pkgs,
  ...
}: let
  cfg = config.services.paperclip;
  json = pkgs.formats.json {};
  inherit (import ./plugin-config-check.nix lib) checkManagedConfig checkManifest isCredentialKey;
  runtimePath = lib.types.strMatching "^/[^[:space:]]+$";
  inherit (lib) types;
  option = type: default: description: lib.mkOption {inherit type default description;};
  optional = type: option (types.nullOr type) null;
  group = options: option (types.submodule {inherit options;}) {};
  nonNull = lib.filterAttrs (_: value: value != null);
  orDefault = fallback: value:
    if value == null then fallback else value;
  embedded = cfg.database.mode == "embedded-postgres";
  databaseCredentials = lib.optionalAttrs (!embedded) (nonNull {
    database = cfg.database.connectionStringFile;
    migration = cfg.database.migrationUrlFile;
  });
  signingCredentials = nonNull {
    decisionSigning = cfg.signingSecrets.decisionSigningSecretFile;
    toolActionSigning = cfg.signingSecrets.toolActionSigningSecretFile;
    agentJwt = cfg.signingSecrets.agentJwtSecretFile;
  };
  trimmedHost = lib.trim cfg.host;
  # IPv6 URL brackets are not part of the address passed to the listener.
  listenHost =
    if lib.hasPrefix "[" trimmedHost && lib.hasSuffix "]" trimmedHost && lib.hasInfix ":" trimmedHost
    then lib.removePrefix "[" (lib.removeSuffix "]" trimmedHost)
    else trimmedHost;
  defaultLocalApiUrl = let
    host =
      if cfg.bind != "custom" || listenHost == "0.0.0.0"
      then "127.0.0.1"
      else if listenHost == "::"
      then "[::1]"
      else if lib.hasInfix ":" listenHost
      then "[${listenHost}]"
      else listenHost;
  in "http://${host}:${toString cfg.port}";
  healthBaseUrl = if cfg.bind == "tailnet" then cfg.localApiUrl else defaultLocalApiUrl;
  moduleEnv = nonNull {
    PAPERCLIP_SECRETS_AWS_DEPLOYMENT_ID = cfg.secrets.awsSecretsManager.deploymentId;
    PAPERCLIP_SECRETS_AWS_KMS_KEY_ID = cfg.secrets.awsSecretsManager.kmsKeyId;
    AWS_REGION = cfg.secrets.awsSecretsManager.region;
    PAPERCLIP_SERVER_METRICS = cfg.serverMetrics;
    PAPERCLIP_GIT_RESTORE_POINTS_ENABLED = cfg.gitRestorePoints.enabled;
    PAPERCLIP_GIT_RESTORE_POINT_RETENTION_DAYS = cfg.gitRestorePoints.retentionDays;
    PAPERCLIP_GIT_RESTORE_POINT_TERMINAL_DELAY_DAYS = cfg.gitRestorePoints.terminalDelayDays;
    PAPERCLIP_GIT_RESTORE_POINT_IDLE_DAYS = cfg.gitRestorePoints.idleDays;
    PAPERCLIP_WORKSPACE_REAPER_COOLDOWN_DAYS = cfg.workspaceMaintenance.reaperCooldownDays;
    PAPERCLIP_WORKSPACE_COMPACTION_ENABLED = cfg.workspaceMaintenance.compactionEnabled;
    PAPERCLIP_WORKSPACE_COMPACTION_DELAY_HOURS = cfg.workspaceMaintenance.compactionDelayHours;
    PAPERCLIP_GIT_CACHE_EXPIRATION_ENABLED = cfg.workspaceMaintenance.gitCacheExpirationEnabled;
    PAPERCLIP_GIT_BASE_EXPIRATION_ENABLED = cfg.workspaceMaintenance.gitBaseExpirationEnabled;
    PAPERCLIP_SKILL_VERSION_RETENTION_ENABLED = cfg.retention.skillVersionEnabled;
    PAPERCLIP_SKILL_VERSION_RETENTION_KEEP = cfg.retention.skillVersionKeep;
    PAPERCLIP_SKILL_VERSION_RETENTION_GRACE_MINUTES = cfg.retention.skillVersionGraceMinutes;
    PAPERCLIP_NATIVE_HARNESS_BACKUP_EXPIRATION_ENABLED = cfg.retention.nativeHarnessBackupEnabled;
    PAPERCLIP_NATIVE_HARNESS_BACKUP_EXPIRATION_DAYS = cfg.retention.nativeHarnessBackupDays;
    PAPERCLIP_TASK_DIRECTORY_RETENTION_ENABLED = cfg.retention.taskDirectoryEnabled;
    PAPERCLIP_TASK_DIRECTORY_ORPHAN_GRACE_DAYS = cfg.retention.taskDirectoryOrphanGraceDays;
    HEARTBEAT_SCHEDULER_ENABLED = cfg.heartbeatScheduler.enabled;
    HEARTBEAT_SCHEDULER_INTERVAL_MS = cfg.heartbeatScheduler.intervalMs;
    PAPERCLIP_AUTH_RATE_LIMIT_ENABLED = cfg.authRateLimitEnabled;
    PAPERCLIP_ENABLE_COMPANY_DELETION = cfg.enableCompanyDeletion;
    PAPERCLIP_CHAT_WEBHOOK_PUBLIC_URL = cfg.chatWebhookPublicUrl;
    PAPERCLIP_HIDDEN_SETTINGS =
      if cfg.hiddenSettings == null then null else lib.concatStringsSep "," cfg.hiddenSettings;
    PAPERCLIP_SETTING_DEFAULTS =
      if cfg.settingDefaults == null then null else builtins.toJSON cfg.settingDefaults;
  };
  # Mirror explicitEnvironmentName in server/src/deployment/runtime.ts.
  inheritedEnvironment = [
    "PATH" "HOME" "LANG" "LC_ALL" "TZ" "TMPDIR" "XDG_RUNTIME_DIR" "XDG_CONFIG_HOME"
    "XDG_DATA_HOME" "XDG_STATE_HOME" "XDG_CACHE_HOME" "LD_LIBRARY_PATH" "SSL_CERT_FILE" "NIX_SSL_CERT_FILE"
  ];
  explicitOperationalEnvironment =
    "PAPERCLIP_(LOG_LEVEL|SERVER_METRICS|AUTH_RATE_LIMIT_ENABLED|ENABLE_COMPANY_DELETION|CHAT_WEBHOOK_PUBLIC_URL|HIDDEN_SETTINGS|SETTING_DEFAULTS|BUNDLED_PLUGIN_ROOT)"
    + "|(PAPERCLIP_(GIT_RESTORE_POINTS?|WORKSPACE|GIT_CACHE_EXPIRATION|GIT_BASE_EXPIRATION|SKILL_VERSION|NATIVE_HARNESS_BACKUP|TASK_DIRECTORY)|HEARTBEAT_SCHEDULER)_[A-Z0-9_]+";
  nonSecretAwsEnvironment = ["PAPERCLIP_SECRETS_AWS_DEPLOYMENT_ID" "PAPERCLIP_SECRETS_AWS_KMS_KEY_ID" "AWS_REGION"];
  nonSecretGitEnvironment = "GIT_CONFIG_(COUNT|(KEY|VALUE)_[0-9]+)";
  isExplicitEnvName = name: let
    lower = lib.toLower name;
    fileName = builtins.match "(.*)[_-](file|path)" lower;
    secret =
      isCredentialKey (if fileName == null then lower else builtins.head fileName)
      || builtins.match ".*(secret|token|password|passwd|cookie|credential).*" lower != null
      || builtins.match "(.*_)?key.*" lower != null
      || builtins.match "(.*_)?jwt(_.*)?" lower != null;
    reserved =
      "port|host|paperclip_bind.*|paperclip_port|paperclip_(declarative_)?managed_config"
      + "|database_url.*|better_auth_.*|aws_(access_key_id|secret_access_key|session_token)(_.*)?";
    restricted = "(paperclip_|database_|node_|ld_|dyld_|bash_func_|git_config_).*|bash_env|env";
  in
    builtins.match "[A-Za-z_][A-Za-z0-9_]*" name != null
    && builtins.match reserved lower == null
    && (
      lib.elem name nonSecretAwsEnvironment
      || builtins.match nonSecretGitEnvironment name != null
      || (!secret && (
        lib.elem name inheritedEnvironment
        || builtins.match explicitOperationalEnvironment name != null
        || builtins.match restricted lower == null
      ))
    );
  envValue = value: lib.replaceStrings ["%"] ["%%"] (
    if builtins.isBool value then lib.boolToString value else toString value
  );
  envAssignment = name: value: let
    assignment = "${name}=${value}";
  in
    if builtins.match "[^[:space:]\"'\\\\]*" value != null
    then assignment
    else builtins.toJSON assignment;
  state = "${cfg.dataDir}/instances/${cfg.instance}";
  credentials = "${cfg.dataDir}/credentials";
  publicHost = let
    match = builtins.match "[a-z]+://([^/:?#[]+).*" cfg.publicBaseUrl;
  in
    if match == null
    then ""
    else builtins.head match;
  application = json.generate "paperclip-${cfg.instance}-config.json" ({
    "$meta" = {
      version = 1;
      updatedAt = "1970-01-01T00:00:00.000Z";
      source = "configure";
    };
    database =
      {
        inherit (cfg.database) mode;
        backup = {
          inherit (cfg.database.backup) enabled intervalMinutes;
          retentionDays = 30;
          dir = orDefault "${state}/data/backups" cfg.database.backup.dir;
        };
      }
      // lib.optionalAttrs embedded {
        embeddedPostgresDataDir = "${state}/db";
        inherit (cfg.database) embeddedPostgresPort;
      };
    logging = {
      mode = "file";
      logDir = "${state}/logs";
    };
    server =
      {
        deploymentMode = "authenticated";
        exposure = "private";
        inherit (cfg) bind port serveUi;
        host = listenHost;
        allowedHostnames = lib.unique (["127.0.0.1" "localhost"] ++ lib.optional (publicHost != "") publicHost ++ cfg.allowedHostnames);
      }
      // lib.optionalAttrs (cfg.bind == "custom") {
        customBindHost = listenHost;
      };
    auth =
      {
        baseUrlMode = "explicit";
        inherit (cfg) publicBaseUrl;
        inherit (cfg) disableSignUp;
      }
      // lib.optionalAttrs (cfg.oidc != null) {
        oidc = {
          inherit (cfg.oidc) providerId displayName discoveryUrl clientId;
        }
        // lib.filterAttrs (_: value: value != null) {
          inherit (cfg.oidc) authorizationUrl tokenUrl userInfoUrl;
        };
      };
    storage =
      {
        inherit (cfg.storage) provider;
        localDisk.baseDir = orDefault "${state}/data/storage" cfg.storage.localDisk.baseDir;
      }
      // lib.optionalAttrs (cfg.storage.provider == "s3") {s3 = nonNull cfg.storage.s3;};
    secrets = {
      inherit (cfg.secrets) provider;
      localEncrypted.keyFilePath = cfg.encryptionKeyFile;
    } // nonNull {inherit (cfg.secrets) strictMode;};
  }
  // lib.optionalAttrs (cfg.telemetry.enabled != null) {inherit (cfg) telemetry;});
  atlasExecutionPolicy =
    lib.filterAttrs (
      name: value:
        value != null || !(lib.elem name ["m3AdmissionPrivateKeyFile" "canicodeAdmissionPrivateKeyFile"])
    ) (
      if cfg.atlasExecutionPolicy == null
      then {}
      else cfg.atlasExecutionPolicy
    )
    // lib.optionalAttrs (cfg.m3AdmissionPrivateKeyFile != null) {inherit (cfg) m3AdmissionPrivateKeyFile;}
    // lib.optionalAttrs (cfg.canicodeAdmissionPrivateKeyFile != null) {inherit (cfg) canicodeAdmissionPrivateKeyFile;};
  admissionKeysAreRuntimeFiles = lib.all (file:
    file == null || (
      builtins.isString file && !(builtins.hasContext file)
      && runtimePath.check file && file != builtins.storeDir && !(lib.hasPrefix "${builtins.storeDir}/" file)
      && lib.all (segment: segment != "" && segment != "." && segment != "..")
        (lib.splitString "/" (lib.removePrefix "/" file))
    )
  ) [
    (atlasExecutionPolicy.m3AdmissionPrivateKeyFile or null)
    (atlasExecutionPolicy.canicodeAdmissionPrivateKeyFile or null)
  ];
  admissionKeyError = "Paperclip admission keys must be canonical absolute runtime file strings outside the Nix store.";
  descriptor = json.generate "paperclip-${cfg.instance}-deployment.json" (assert lib.assertMsg admissionKeysAreRuntimeFiles admissionKeyError; {
    version = 1;
    home = cfg.dataDir;
    inherit (cfg) instance;
    inherit (cfg) executionProfile;
    apiUrl = cfg.localApiUrl;
    configFile = application;
    manifestFile = json.generate "paperclip-${cfg.instance}-manifest.json" (cfg.manifest
      // lib.optionalAttrs (cfg.operatorKeys != {}) {
        operatorKeys = lib.mapAttrs (key: _: {credential = "operator-${key}";}) cfg.operatorKeys;
      });
    credentialFiles = cfg.credentialFiles // lib.mapAttrs' (key: file: lib.nameValuePair "operator-${key}" file) cfg.operatorKeys;
    serverCredentials =
      {
        auth = cfg.authSecretFile;
        encryption = cfg.encryptionKeyFile;
      }
      // lib.optionalAttrs (cfg.oidc != null) {oidc = cfg.oidc.secretFile;}
      // databaseCredentials
      // signingCredentials;
    bootstrap = {
      inherit (cfg.operator) email name;
      passwordFile = cfg.operator.passwordFile;
    };
  }
  // lib.optionalAttrs embedded {
    embedded = {
      user = "paperclip";
      database = "paperclip";
      passwordFile = cfg.databasePasswordFile;
    };
  }
  // lib.optionalAttrs (cfg.managedConfig != null) {
    managedConfigFile = json.generate "paperclip-${cfg.instance}-managed-config.json" cfg.managedConfig;
  }
  // lib.optionalAttrs (cfg.database.backup.retention != null) {
    backupRetention = cfg.database.backup.retention;
  }
  // lib.optionalAttrs (moduleEnv != {} || cfg.extraEnv != {}) {
    extraEnv = lib.sort builtins.lessThan (lib.unique (lib.attrNames moduleEnv ++ lib.attrNames cfg.extraEnv));
  }
  // lib.optionalAttrs (cfg.atlasExecutionPolicy != null) {
    inherit atlasExecutionPolicy;
  });
in {
  options.services.paperclip = {
    enable = lib.mkEnableOption "an authenticated, persistent Paperclip user service";
    package = lib.mkOption {
      type = lib.types.package;
      default = config.programs.paperclip.package;
      description = "Package providing paperclip-deployment and the production UI.";
    };
    instance = lib.mkOption {
      type = lib.types.strMatching "[a-z][a-z0-9_-]{0,30}";
      default = "default";
      description = "Stable native instance identity.";
    };
    dataDir = lib.mkOption {
      type = runtimePath;
      default = "${config.xdg.dataHome}/paperclip";
      description = "Private persistent application home.";
    };
    port = lib.mkOption {
      type = lib.types.port;
      default = 3100;
      description = "Loopback API and UI port.";
    };
    databasePort = lib.mkOption {
      type = lib.types.port;
      default = 54329;
      description = "Dedicated embedded PostgreSQL loopback port.";
    };
    database = group {
      mode = option (types.enum ["embedded-postgres" "postgres"]) "embedded-postgres" "PostgreSQL deployment mode.";
      embeddedPostgresPort = lib.mkOption {
        type = types.port;
        default = cfg.databasePort;
        defaultText = lib.literalExpression "services.paperclip.databasePort";
        description = "Embedded PostgreSQL loopback port.";
      };
      connectionStringFile = optional runtimePath "Protected runtime file holding the external PostgreSQL connection URL.";
      migrationUrlFile = optional runtimePath "Protected runtime file holding a separate PostgreSQL migration URL.";
      backup = group {
        enabled = option types.bool true "Enable PostgreSQL backups.";
        intervalMinutes = option (types.ints.between 1 10080) 60 "Minutes between PostgreSQL backups (1-10080).";
        retention = optional (types.submodule {
          options = {
            dailyDays = option (types.enum [3 7 14]) 7 "Days of daily backups to retain.";
            weeklyWeeks = option (types.enum [1 2 4]) 4 "Weeks of weekly backups to retain.";
            monthlyMonths = option (types.enum [1 3 6]) 1 "Months of monthly backups to retain.";
          };
        }) "Backup retention policy. Null leaves the persisted policy unchanged.";
        dir = optional types.str "Backup directory. Null uses the instance's data/backups directory.";
      } "PostgreSQL backup settings.";
    } "PostgreSQL and backup settings.";
    storage = group {
      provider = option (types.enum ["local_disk" "s3"]) "local_disk" "Storage backend for attachments and artifacts.";
      localDisk.baseDir = optional types.str "Local storage directory. Null uses the instance's data/storage directory.";
      s3 = group {
        bucket = optional types.str "S3 bucket name, required with the S3 provider.";
        region = option types.str "us-east-1" "S3 region.";
        endpoint = optional types.str "Custom S3-compatible endpoint.";
        prefix = option types.str "" "Prefix for S3 object keys.";
        forcePathStyle = option types.bool false "Use path-style S3 addressing.";
      } "S3 storage settings.";
    } "Attachment and artifact storage settings.";
    secrets = group {
      provider = option (types.enum ["local_encrypted" "aws_secrets_manager"]) "local_encrypted" "Secret storage provider.";
      strictMode = optional types.bool "Override the server's default secret validation mode.";
      awsSecretsManager = group {
        deploymentId = optional types.str "AWS Secrets Manager deployment identifier.";
        kmsKeyId = optional types.str "AWS KMS key identifier for Secrets Manager.";
        region = optional types.str "AWS region for Secrets Manager.";
      } "AWS Secrets Manager settings.";
    } "Secret storage settings.";
    telemetry.enabled = optional types.bool "Override whether the instance sends telemetry.";
    serveUi = option types.bool true "Serve the Paperclip web UI.";
    disableSignUp = option types.bool true "Disable public account registration.";
    bind = option (types.enum ["loopback" "lan" "tailnet" "custom"]) "loopback" "Server bind mode. For tailnet, set localApiUrl to the reachable API URL for the readiness probe.";
    host = option types.str "127.0.0.1" "Server hostname or address, used as the listener address in custom bind mode.";
    managedConfig = lib.mkOption {
      type = types.nullOr json.type;
      default = null;
      apply = checkManagedConfig;
      description = "Nonsecret managed configuration document, written to the Nix store.";
    };
    signingSecrets = group {
      decisionSigningSecretFile = optional runtimePath "Protected runtime file holding the decision signing secret.";
      toolActionSigningSecretFile = optional runtimePath "Protected runtime file holding the tool-action signing secret.";
      agentJwtSecretFile = optional runtimePath "Protected runtime file holding the agent JWT signing secret.";
    } "Runtime signing credentials.";
    extraEnv = lib.mkOption {
      type = types.attrsOf types.str;
      default = {};
      apply = env:
        assert lib.assertMsg (lib.all isExplicitEnvName (lib.attrNames env))
        "Paperclip extraEnv names must be valid environment variable names and must not declare credentials or reserved runtime variables.";
        env;
      description = "Extra nonsecret systemd environment variables. These take precedence over generated variables with the same name.";
    };
    serviceConfig = option (types.attrsOf types.anything) {} "Overrides for the systemd Service section. Use extraEnv for Environment.";
    serverMetrics = optional types.bool "Override whether the server collects metrics.";
    gitRestorePoints = group {
      enabled = optional types.bool "Override whether Git restore points are created.";
      retentionDays = optional types.ints.positive "Days to retain Git restore points.";
      terminalDelayDays = optional types.ints.unsigned "Days to wait after a task reaches a terminal state before creating a restore point.";
      idleDays = optional types.ints.unsigned "Idle days before creating a restore point (0 disables idle-triggered restore points).";
    } "Git restore point settings.";
    workspaceMaintenance = group {
      reaperCooldownDays = optional types.ints.unsigned "Cooldown in days before reaping a workspace.";
      compactionEnabled = optional types.bool "Override whether workspace compaction is enabled.";
      compactionDelayHours = optional types.ints.unsigned "Delay in hours before workspace compaction.";
      gitCacheExpirationEnabled = optional types.bool "Override whether workspace Git caches expire.";
      gitBaseExpirationEnabled = optional types.bool "Override whether workspace Git bases expire.";
    } "Workspace maintenance overrides.";
    retention = group {
      skillVersionEnabled = optional types.bool "Override whether old skill versions expire.";
      skillVersionKeep = optional types.ints.unsigned "Number of newest skill versions to keep.";
      skillVersionGraceMinutes = optional types.ints.positive "Grace period in minutes before old skill versions can expire.";
      nativeHarnessBackupEnabled = optional types.bool "Override whether native harness backups expire.";
      nativeHarnessBackupDays = optional types.ints.positive "Days to retain native harness backups.";
      taskDirectoryEnabled = optional types.bool "Override whether orphaned task directories expire.";
      taskDirectoryOrphanGraceDays = optional types.ints.positive "Days to retain orphaned task directories.";
    } "Retention policy overrides.";
    heartbeatScheduler = group {
      enabled = optional types.bool "Override whether the heartbeat scheduler runs.";
      intervalMs = optional (types.ints.between 10000 86400000) "Heartbeat scheduler interval in milliseconds.";
    } "Heartbeat scheduler overrides.";
    authRateLimitEnabled = optional types.bool "Override whether authentication endpoints are rate limited.";
    enableCompanyDeletion = optional types.bool "Override whether operators can delete companies.";
    chatWebhookPublicUrl = optional types.str "Public base URL for chat webhooks.";
    hiddenSettings = optional (types.listOf types.str) "Setting keys to hide from operators.";
    settingDefaults = optional json.type "Nonsecret instance setting defaults, encoded as JSON.";
    publicBaseUrl = lib.mkOption {
      type = lib.types.str;
      default = "http://127.0.0.1:${toString cfg.port}";
      description = "Canonical browser and agent URL.";
    };
    allowedHostnames = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [];
      description = "Extra hostnames accepted in the Host header. Loopback names and the publicBaseUrl hostname are always allowed.";
    };
    localApiUrl = lib.mkOption {
      type = lib.types.str;
      default = defaultLocalApiUrl;
      description = "API URL that local agents and runners receive as PAPERCLIP_API_URL, independent of publicBaseUrl.";
    };
    executionProfile = lib.mkOption {
      type = lib.types.enum ["trusted-local" "remote-only" "atlas-ssh"];
      default = "trusted-local";
      description = "Controller execution profile. Atlas SSH requires an explicit admission policy.";
    };
    atlasExecutionPolicy = lib.mkOption {
      type = lib.types.nullOr json.type;
      default = null;
      example = {admissions = [];};
      description = "Controller-owned Atlas admission policy for qualified SSH workers and pinned local t3code_local agents. Use credential references, never credential contents. Empty admissions permit Board access but no agent runs.";
    };
    m3AdmissionPrivateKeyFile = lib.mkOption {
      type = lib.types.nullOr runtimePath;
      default = null;
      description = "Protected runtime file holding the Ed25519 PKCS#8 private key for signing pinned M3 launches. The matching public key is configured on the M3 server.";
    };
    canicodeAdmissionPrivateKeyFile = lib.mkOption {
      type = lib.types.nullOr runtimePath;
      default = null;
      description = "Protected runtime file holding the Ed25519 PKCS#8 private key for signing pinned Canicode launches. The matching public key is configured on the Canicode server.";
    };
    manifest = lib.mkOption {
      inherit (json) type;
      default =
        config.programs.paperclip.deployments.${
          cfg.instance
        } or {
          version = 1;
          owner = cfg.instance;
          companies = {};
        };
      apply = checkManifest;
      description = "Native resource declarations reconciled before the listener opens.";
    };
    credentialFiles = lib.mkOption {
      type = lib.types.attrsOf runtimePath;
      default = {};
      example = {gateway = "/run/user/1000/paperclip/gateway";};
      description = "Protected runtime files for credential aliases bound by the manifest's agents, instance-level environments (SSH keys are read from these files at use, never stored), and task bridges.";
    };
    oidc = lib.mkOption {
      default = null;
      description = "OpenID Connect board login. Only a user with the same email can sign in; the callback is `<publicBaseUrl>/api/auth/callback/<providerId>`.";
      type = lib.types.nullOr (lib.types.submodule {
        options = {
          providerId = lib.mkOption {
            type = lib.types.strMatching "[a-z][a-z0-9-]{0,31}";
            default = "kanidm";
            description = "Provider identifier used in the callback path.";
          };
          displayName = lib.mkOption {
            type = lib.types.str;
            default = "Kanidm";
            description = "Name shown on the sign-in button.";
          };
          discoveryUrl = lib.mkOption {
            type = lib.types.str;
            description = "OpenID Connect discovery document URL.";
          };
          authorizationUrl = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Explicit authorization endpoint, so sign-in works when the discovery document was unreachable at server start.";
          };
          tokenUrl = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Explicit token endpoint, paired with `authorizationUrl`.";
          };
          userInfoUrl = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Explicit userinfo endpoint, paired with `authorizationUrl`.";
          };
          clientId = lib.mkOption {
            type = lib.types.str;
            description = "OAuth client identifier.";
          };
          secretFile = lib.mkOption {
            type = runtimePath;
            default = "${credentials}/oidc";
            description = "Protected runtime file holding the OAuth client secret.";
          };
        };
      });
    };
    operatorKeys = lib.mkOption {
      type = lib.types.attrsOf runtimePath;
      default = {};
      example = {cli = "/run/user/1000/paperclip/operator-cli";};
      description = "Board API keys for the initial operator, by declaration key. Each runtime file holds a token of at least 32 characters; removing an entry revokes its key and rotation needs a new entry.";
    };
    authSecretFile = lib.mkOption {
      type = runtimePath;
      default = "${credentials}/auth";
      description = "Protected runtime signing credential, at least 32 characters.";
    };
    encryptionKeyFile = lib.mkOption {
      type = runtimePath;
      default = "${credentials}/encryption";
      description = "Protected persistent local-encryption key.";
    };
    databasePasswordFile = lib.mkOption {
      type = runtimePath;
      default = "${credentials}/database";
      description = "Protected embedded PostgreSQL password, at least 16 characters.";
    };
    operator = {
      email = lib.mkOption {
        type = lib.types.str;
        description = "Initial administrator email; native bootstrap preserves an existing administrator.";
      };
      name = lib.mkOption {
        type = lib.types.str;
        default = "Operator";
        description = "Initial administrator display name.";
      };
      passwordFile = lib.mkOption {
        type = runtimePath;
        default = "${credentials}/bootstrap";
        description = "Protected initial password file; reconciliation does not rotate an existing account.";
      };
    };
    extraPackages = lib.mkOption {
      type = lib.types.listOf lib.types.package;
      default = [];
      description = "Additional executables available to local adapters.";
    };
    afterUnits = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [];
      description = "User units requested and ordered before the controller.";
    };
    deploymentFile = lib.mkOption {
      type = lib.types.path;
      readOnly = true;
      default = descriptor;
      description = "Generated native deployment descriptor, without credential values.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = !lib.hasPrefix "/nix/store/" cfg.dataDir;
        message = "Paperclip persistent state must be outside the Nix store.";
      }
      {
        assertion = lib.all (file: file != builtins.storeDir && !lib.hasPrefix "${builtins.storeDir}/" file) (
          [cfg.authSecretFile cfg.encryptionKeyFile cfg.databasePasswordFile cfg.operator.passwordFile]
          ++ lib.attrValues cfg.credentialFiles
          ++ lib.attrValues cfg.operatorKeys
          ++ lib.optional (cfg.oidc != null) cfg.oidc.secretFile
          ++ lib.optional (cfg.m3AdmissionPrivateKeyFile != null) cfg.m3AdmissionPrivateKeyFile
          ++ lib.optional (cfg.canicodeAdmissionPrivateKeyFile != null) cfg.canicodeAdmissionPrivateKeyFile
          ++ lib.attrValues (nonNull {
            inherit (cfg.database) connectionStringFile migrationUrlFile;
          })
          ++ lib.attrValues signingCredentials
        );
        message = "Paperclip credentials must be runtime files outside the Nix store.";
      }
      {
        assertion = admissionKeysAreRuntimeFiles;
        message = admissionKeyError;
      }
      {
        assertion = (cfg.m3AdmissionPrivateKeyFile == null && cfg.canicodeAdmissionPrivateKeyFile == null)
          || (cfg.executionProfile == "atlas-ssh" && cfg.atlasExecutionPolicy != null);
        message = "Paperclip's M3 and Canicode admission private keys require an Atlas execution policy.";
      }
      {
        assertion = lib.all (key: builtins.match "[a-z][a-z0-9_-]{0,53}" key != null && !(cfg.credentialFiles ? "operator-${key}")) (lib.attrNames cfg.operatorKeys);
        message = "Paperclip operator key names must be 1-54 characters and must not collide with a credentialFiles alias named operator-<name>.";
      }
      {
        assertion = !embedded || cfg.port != cfg.database.embeddedPostgresPort;
        message = "Paperclip controller and embedded database need different ports.";
      }
      {
        assertion = cfg.bind != "custom" || trimmedHost != "";
        message = "Paperclip custom bind requires a nonempty host.";
      }
      {
        assertion = embedded || cfg.database.connectionStringFile != null;
        message = "Paperclip external PostgreSQL requires database.connectionStringFile.";
      }
      {
        assertion = !embedded || (cfg.database.connectionStringFile == null && cfg.database.migrationUrlFile == null);
        message = "Paperclip embedded PostgreSQL does not accept database.connectionStringFile or database.migrationUrlFile.";
      }
      {
        assertion = cfg.storage.provider != "s3" || (cfg.storage.s3.bucket != null && cfg.storage.s3.bucket != "");
        message = "Paperclip S3 storage requires a nonempty storage.s3.bucket.";
      }
    ];
    xdg.configFile."paperclip/${cfg.instance}/deployment.json".source = descriptor;
    systemd.user.tmpfiles.rules = ["d ${cfg.dataDir} 0700 - - -" "d ${credentials} 0700 - - -"];
    systemd.user.services."paperclip-${cfg.instance}" = {
      Unit = {
        Description = "Paperclip (${cfg.instance})";
        After = ["network.target"] ++ cfg.afterUnits;
        Wants = cfg.afterUnits;
      };
      Service = {
        Type = "exec";
        ExecStartPre = "${pkgs.coreutils}/bin/install -d -m 0700 ${lib.escapeShellArg cfg.dataDir}";
        ExecStart = "${cfg.package}/bin/paperclip-deployment ${descriptor}";
        ExecStartPost = "${pkgs.curl}/bin/curl --fail --silent --output /dev/null --retry 1000 --retry-delay 1 --retry-max-time 110 --retry-connrefused --max-time 2 ${lib.escapeShellArg "${lib.removeSuffix "/" healthBaseUrl}/api/health"}";
        WorkingDirectory = config.home.homeDirectory;
        Environment = lib.mapAttrsToList envAssignment ({
          HOME = config.home.homeDirectory;
          USER = config.home.username;
          LOGNAME = config.home.username;
          XDG_CONFIG_HOME = config.xdg.configHome;
          XDG_DATA_HOME = config.xdg.dataHome;
          XDG_STATE_HOME = config.xdg.stateHome;
          XDG_CACHE_HOME = config.xdg.cacheHome;
          XDG_RUNTIME_DIR = "%t";
          PATH = lib.makeBinPath ([cfg.package] ++ cfg.extraPackages) + ":${config.home.profileDirectory}/bin:/run/current-system/sw/bin";
        } // lib.mapAttrs (_: envValue) (moduleEnv // cfg.extraEnv));
        UMask = "0077";
        Restart = "on-failure";
        RestartSec = 5;
        KillMode = "mixed";
        TimeoutStartSec = 120;
        TimeoutStopSec = 120;
        NoNewPrivileges = true;
        MemoryAccounting = true;
        MemoryMax = "2G";
        TasksMax = 256;
      } // builtins.removeAttrs cfg.serviceConfig ["Environment"];
      Install.WantedBy = ["default.target"];
    };
  };
}
