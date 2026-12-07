{
  nixpkgsPath,
  homeManagerPath,
  system ? builtins.currentSystem,
}: let
  pkgs = import nixpkgsPath {inherit system;};
  inherit (pkgs) lib;
  hm = import (homeManagerPath + "/lib") {inherit lib;};
  probe = pkgs.writeShellScript "paperclip-cli-env-probe" ''
    printf '%s\n' "''${PAPERCLIP_PROFILE-unset}" "''${PAPERCLIP_CONTEXT-unset}" "''${PAPERCLIP_AUTH_STORE-unset}"
  '';
  legacyPackage = pkgs.writeShellScriptBin "paperclip" ''exec ${probe} "$@"'';
  aliasPackage = pkgs.runCommand "paperclip-cli-with-alias" {} ''
    mkdir -p "$out/bin"
    ln -s ${probe} "$out/bin/paperclipai"
    ln -s ${probe} "$out/bin/pc"
  '';
  home = extra:
    hm.homeManagerConfiguration {
      inherit pkgs;
      modules = [
        ../modules/home-manager/paperclip.nix
        {
          home = {
            username = "operator";
            homeDirectory = "/home/operator";
            stateVersion = "26.05";
          };
          programs.paperclip = {
            enable = true;
            package = lib.mkDefault legacyPackage;
          };
          services.paperclip = {
            enable = true;
            operator.email = "operator@example.test";
          };
        }
        extra
      ];
    };
  stock = (home {}).config;
  managedConfig = {
    v = 1;
    mode = "cloud";
    catalogVersion = "test";
    features.enableStatusCards = true;
    plugins.autoInstall = ["sandbox-provider" "plugin-driver"];
    environments = [
      {name = "sbx"; provider = "sandbox-provider"; config = {region = "test";};}
      {name = "plug"; driver = "plugin"; pluginKey = "p"; driverKey = "d"; driverConfig = {nested = [{region = "test";}];}; runnerLifecycleMode = "warm"; instanceDefault = true;}
    ];
  };
  settingDefaults = {"issues.displayMode" = "list with spaces";};
  tuned = (home {
    programs.paperclip = {
      package = aliasPackage;
      profile = "on-call operator";
      context = "/home/operator/custom context.json";
      authStore = "/run/paperclip/cli-auth.json";
    };
    services.paperclip = {
      databasePort = 3100;
      database = {
        mode = "postgres";
        connectionStringFile = "/run/paperclip/db";
        migrationUrlFile = "/run/paperclip/migrate";
        backup = {
          enabled = false;
          intervalMinutes = 72;
          retention = {dailyDays = 14; weeklyWeeks = 2; monthlyMonths = 6;};
          dir = "/var/backups/paperclip";
        };
      };
      storage = {
        provider = "s3";
        localDisk.baseDir = "/var/lib/paperclip/objects";
        s3 = {
          bucket = "paperclip-objects";
          region = "eu-central-1";
          endpoint = "https://objects.example.test";
          prefix = "operator/";
          forcePathStyle = true;
        };
      };
      secrets = {
        provider = "aws_secrets_manager";
        strictMode = false;
        awsSecretsManager = {
          deploymentId = "paperclip-test";
          kmsKeyId = "alias/paperclip-test";
          region = "eu-west-1";
        };
      };
      telemetry.enabled = false;
      serveUi = false;
      disableSignUp = false;
      bind = "custom";
      host = "192.0.2.1";
      inherit managedConfig settingDefaults;
      signingSecrets = {
        decisionSigningSecretFile = "/run/paperclip/decision";
        toolActionSigningSecretFile = "/run/paperclip/tool";
        agentJwtSecretFile = "/run/paperclip/jwt";
      };
      extraEnv = {
        LOGNAME = "override";
        EXTRA = "100% 'ready'";
        PAPERCLIP_SERVER_METRICS = "false";
        TRUST_PROXY = "true";
        GNUPGHOME = "/home/operator/.gnupg";
        GIT_CONFIG_COUNT = "1";
        GIT_CONFIG_KEY_0 = "user.signingkey";
        GIT_CONFIG_VALUE_0 = "operator@example.test";
        PGMAX = "10";
      };
      serviceConfig = {
        Environment = ["SHOULD_NOT_APPEAR=true"];
        MemoryMax = "3G";
        MemoryLow = "512M";
        TasksMax = 512;
        ManagedOOMPreference = "avoid";
        OOMScoreAdjust = -500;
        ExecStartPost = "/bin/check-readiness";
      };
      serverMetrics = true;
      gitRestorePoints = {
        enabled = true;
        retentionDays = 28;
        terminalDelayDays = 0;
        idleDays = 11;
      };
      workspaceMaintenance = {
        reaperCooldownDays = 6;
        compactionEnabled = false;
        compactionDelayHours = 13;
        gitCacheExpirationEnabled = true;
        gitBaseExpirationEnabled = false;
      };
      retention = {
        skillVersionEnabled = false;
        skillVersionKeep = 5;
        skillVersionGraceMinutes = 41;
        nativeHarnessBackupEnabled = false;
        nativeHarnessBackupDays = 12;
        taskDirectoryEnabled = true;
        taskDirectoryOrphanGraceDays = 17;
      };
      heartbeatScheduler = {
        enabled = false;
        intervalMs = 18000;
      };
      authRateLimitEnabled = false;
      enableCompanyDeletion = true;
      chatWebhookPublicUrl = "https://hooks.example.test/";
      hiddenSettings = ["issues" "agents"];
    };
  }).config;
  moduleOnly = (home {
    services.paperclip = {
      bind = "custom";
      database.backup.retention = {};
      heartbeatScheduler.intervalMs = 10000;
    };
  }).config;
  extraOnly = (home {services.paperclip.extraEnv.EXTRA = "ready";}).config;
  unit = c: c.systemd.user.services.paperclip-default.Service;
  stockEnv = [
    "HOME=/home/operator"
    "LOGNAME=operator"
    "PATH=${legacyPackage}/bin:${stock.home.profileDirectory}/bin:/run/current-system/sw/bin"
    "USER=operator"
    "XDG_CACHE_HOME=/home/operator/.cache"
    "XDG_CONFIG_HOME=/home/operator/.config"
    "XDG_DATA_HOME=/home/operator/.local/share"
    "XDG_RUNTIME_DIR=%t"
    "XDG_STATE_HOME=/home/operator/.local/state"
  ];
  tunedOverrides = [
    "AWS_REGION=eu-west-1"
    (builtins.toJSON "EXTRA=100%% 'ready'")
    "GIT_CONFIG_COUNT=1"
    "GIT_CONFIG_KEY_0=user.signingkey"
    "GIT_CONFIG_VALUE_0=operator@example.test"
    "GNUPGHOME=/home/operator/.gnupg"
    "LOGNAME=override"
    "HEARTBEAT_SCHEDULER_ENABLED=false"
    "HEARTBEAT_SCHEDULER_INTERVAL_MS=18000"
    "PAPERCLIP_AUTH_RATE_LIMIT_ENABLED=false"
    "PAPERCLIP_CHAT_WEBHOOK_PUBLIC_URL=https://hooks.example.test/"
    "PAPERCLIP_ENABLE_COMPANY_DELETION=true"
    "PAPERCLIP_GIT_BASE_EXPIRATION_ENABLED=false"
    "PAPERCLIP_GIT_CACHE_EXPIRATION_ENABLED=true"
    "PAPERCLIP_GIT_RESTORE_POINTS_ENABLED=true"
    "PAPERCLIP_GIT_RESTORE_POINT_IDLE_DAYS=11"
    "PAPERCLIP_GIT_RESTORE_POINT_RETENTION_DAYS=28"
    "PAPERCLIP_GIT_RESTORE_POINT_TERMINAL_DELAY_DAYS=0"
    "PAPERCLIP_HIDDEN_SETTINGS=issues,agents"
    "PAPERCLIP_NATIVE_HARNESS_BACKUP_EXPIRATION_DAYS=12"
    "PAPERCLIP_NATIVE_HARNESS_BACKUP_EXPIRATION_ENABLED=false"
    "PAPERCLIP_SECRETS_AWS_DEPLOYMENT_ID=paperclip-test"
    "PAPERCLIP_SECRETS_AWS_KMS_KEY_ID=alias/paperclip-test"
    "PAPERCLIP_SERVER_METRICS=false"
    (builtins.toJSON ''PAPERCLIP_SETTING_DEFAULTS={"issues.displayMode":"list with spaces"}'')
    "PAPERCLIP_SKILL_VERSION_RETENTION_ENABLED=false"
    "PAPERCLIP_SKILL_VERSION_RETENTION_GRACE_MINUTES=41"
    "PAPERCLIP_SKILL_VERSION_RETENTION_KEEP=5"
    "PAPERCLIP_TASK_DIRECTORY_ORPHAN_GRACE_DAYS=17"
    "PAPERCLIP_TASK_DIRECTORY_RETENTION_ENABLED=true"
    "PAPERCLIP_WORKSPACE_COMPACTION_DELAY_HOURS=13"
    "PAPERCLIP_WORKSPACE_COMPACTION_ENABLED=false"
    "PAPERCLIP_WORKSPACE_REAPER_COOLDOWN_DAYS=6"
    "PGMAX=10"
    "TRUST_PROXY=true"
  ];
  tunedEnv = tunedOverrides
    ++ ["PATH=${aliasPackage}/bin:${tuned.home.profileDirectory}/bin:/run/current-system/sw/bin"]
    ++ lib.filter (v: !(lib.hasPrefix "LOGNAME=" v || lib.hasPrefix "PATH=" v)) stockEnv;
  tunedAllowlist = sorted (map (assignment: lib.head (lib.splitString "=" (
    if lib.hasPrefix "\"" assignment then builtins.fromJSON assignment else assignment
  ))) tunedOverrides);
  legacyPort = (home {services.paperclip.databasePort = 54330;}).config;
  explicitPort = (home {
    services.paperclip = {
      databasePort = 3100;
      database.embeddedPostgresPort = 54331;
      bind = "tailnet";
      localApiUrl = "http://100.64.0.1:3100/";
    };
  }).config;
  apiUrlCases = [
    {settings = {bind = "custom"; host = "  192.0.2.1  ";}; expected = "http://192.0.2.1:3100"; listener = "192.0.2.1";}
    {settings = {bind = "custom"; host = "2001:db8::1"; port = 3101;}; expected = "http://[2001:db8::1]:3101"; listener = "2001:db8::1";}
    {settings = {bind = "custom"; host = "  [2001:db8::1]  ";}; expected = "http://[2001:db8::1]:3100"; listener = "2001:db8::1";}
    {settings = {bind = "custom"; host = "  0.0.0.0  ";}; expected = "http://127.0.0.1:3100"; listener = "0.0.0.0";}
    {settings = {bind = "custom"; host = "::";}; expected = "http://[::1]:3100"; listener = "::";}
    {settings = {bind = "custom"; host = " [::] ";}; expected = "http://[::1]:3100"; listener = "::";}
    {settings = {bind = "lan"; host = "192.0.2.1";}; expected = "http://127.0.0.1:3100";}
    {settings = {bind = "custom"; host = "192.0.2.1"; localApiUrl = "http://localhost:3200/";}; expected = "http://localhost:3200/";}
  ];
  pluginManifest = config: {
    version = 1;
    owner = "fixture";
    companies = {};
    plugins.example = {pluginKey = "fixture.deployment-plugin"; inherit config;};
  };
  pluginHome = manifest: (home {
    services.paperclip.manifest = manifest;
    programs.paperclip.deployments.fixture = manifest;
  }).config;
  pluginConfig = {mode = "fixture-mode"; nested = [{label = "ready"; flags = [true null];}];};
  validPlugin = pluginHome (pluginManifest pluginConfig);
  personalManifest = c: c.xdg.configFile."paperclip/deployments/fixture.json".source;
  serializes = file: (builtins.tryEval (builtins.seq (toString file) true)).success;
  rejectsManifest = manifest: let
    c = pluginHome manifest;
  in !(serializes (descriptor c)) && !(serializes (personalManifest c));
  rejectsManagedEnvironments = environments:
    !(serializes (descriptor (home {services.paperclip.managedConfig = managedConfig // {inherit environments;};}).config));
  minimalS3 = (home {services.paperclip.storage = {provider = "s3"; s3.bucket = "minimal";};}).config;
  activates = h: (builtins.tryEval h.activationPackage.drvPath).success;
  rejectsService = services: !(activates (home {services.paperclip = services;}));
  serviceOptions = (home {}).options.services.paperclip;
  backupOptions = let
    databaseOptions = serviceOptions.database.type.getSubOptions ["services" "paperclip" "database"];
  in databaseOptions.backup.type.getSubOptions ["services" "paperclip" "database" "backup"];
  rejectsValue = path: value: let
    h = home {services.paperclip = lib.setAttrByPath path value;};
  in !(builtins.tryEval (lib.getAttrFromPath path h.config.services.paperclip)).success;
  storeFile = "${builtins.storeDir}/not-a-runtime-file";
  client = c: lib.findFirst (p: p.name == "paperclip-client") null c.home.packages;
  descriptor = c: c.services.paperclip.deploymentFile;
  sorted = lib.sort builtins.lessThan;
in
assert lib.assertMsg ((unit stock).Environment == stockEnv && (unit stock).MemoryMax == "2G" && (unit stock).TasksMax == 256 && lib.hasSuffix " http://127.0.0.1:3100/api/health" (unit stock).ExecStartPost) "Default Paperclip service changed";
assert lib.assertMsg (sorted (unit tuned).Environment == sorted tunedEnv) "Paperclip systemd environment differs from the declared overrides";
assert lib.assertMsg (lib.getAttrs ["MemoryMax" "MemoryLow" "TasksMax" "ManagedOOMPreference" "OOMScoreAdjust" "ExecStartPost"] (unit tuned) == builtins.removeAttrs tuned.services.paperclip.serviceConfig ["Environment"]) "Paperclip systemd service overrides did not take effect";
assert lib.assertMsg (lib.hasInfix "http://100.64.0.1:3100/api/health" (unit explicitPort).ExecStartPost) "Tailnet readiness must probe the localApiUrl, not loopback";
assert lib.assertMsg (rejectsService {database.mode = "postgres";}) "External PostgreSQL accepted a missing connection credential";
assert lib.assertMsg (rejectsService {storage.provider = "s3";}) "S3 storage accepted a missing bucket";
assert lib.assertMsg (rejectsService {database.embeddedPostgresPort = 3100;}) "Embedded PostgreSQL accepted the controller port";
assert lib.assertMsg (lib.all (host: rejectsService {bind = "custom"; inherit host;}) ["" "   "]) "Paperclip accepted a blank custom bind host";
assert lib.assertMsg (rejectsService {extraEnv."9BAD-NAME" = "invalid";}) "Paperclip accepted an invalid environment variable name";
assert lib.assertMsg (lib.all (name: rejectsService {extraEnv.${name} = "invalid";}) [
  "PORT"
  "PAPERCLIP_DECLARATIVE_MANAGED_CONFIG"
  "PAPERCLIP_MIGRATION_PROMPT"
  "DATABASE_MIGRATION_URL"
  "AWS_SECRET_ACCESS_KEY"
  "AWS_SESSION_TOKEN"
  "custom_private_key_file"
  "GIT_CONFIG_SECRET"
  "GIT_CONFIG_TOKEN"
  "GIT_CONFIG_KEY_FOO"
  "GIT_CONFIG_VALUE_FOO"
  "GIT_CONFIG_PARAMETERS"
  "MY_KEY_ID"
  "KEY_FILE"
  "SESSION_COOKIE"
  "COOKIE"
  "AUTH"
  "AUTH_PATH"
  "custom_jwt_issuer"
  "paperclip_server_metrics"
  "PAPERCLIP_WORKSPACE_TOKEN"
  "NODE_OPTIONS"
  "LD_PRELOAD"
]) "Paperclip accepted a reserved or credential-shaped extraEnv name";
assert lib.assertMsg (activates (home {services.paperclip.extraEnv.PAPERCLIP_LOG_LEVEL = "debug";})) "Paperclip rejected explicit operational extraEnv PAPERCLIP_LOG_LEVEL";
assert lib.assertMsg (lib.all (config: rejectsManifest (pluginManifest config)) [
  {nested = [{accessToken = "not-for-store";}];}
  {nested = [{login = {type = "secret_ref"; secretId = "00000000-0000-0000-0000-000000000001";};}];}
  {nested = [{login = "  gho_0123456789abcdef  ";}];}
  {nested = [{endpoint = "https://operator:fixture@example.test/";}];}
  {nested = [{fixturePath = ./home-manager-wiring.nix;}];}
]) "A Paperclip Home Manager manifest serialized plugin credentials";
assert lib.assertMsg (lib.all (plugins: rejectsManifest ((pluginManifest pluginConfig) // {inherit plugins;})) [
  null
  [{config.accessToken = "not-for-store";}]
  {example = "not-a-plugin-object";}
  {example = {pluginKey = "fixture.deployment-plugin"; apiKey = "not-for-store";};}
  {example = {pluginKey = ./home-manager-wiring.nix;};}
  {example = {pluginKey = "fixture.deployment-plugin"; enabled = {token = "not-for-store";};};}
  {example = {pluginKey = "";};}
  {example = {pluginKey = "   ";};}
  {example = {pluginKey = builtins.fromJSON ''"\ufeff\u00a0"'';};}
  {example = {pluginKey = builtins.fromJSON ''"\ufeffgho_0123456789abcdef"'';};}
  {example = {pluginKey = builtins.fromJSON ''"\ufeffhttps://operator:fixture@example.test/"'';};}
  {example = {pluginKey = "gho_0123456789abcdef";};}
  {"gho_0123456789abcdef" = {pluginKey = "fixture.deployment-plugin";};}
  {apiKey = {pluginKey = "fixture.deployment-plugin";};}
  {example = {pluginKey = "fixture.deployment-plugin"; config = "not-an-attrset";};}
]) "A Paperclip Home Manager manifest serialized malformed plugins";
assert lib.assertMsg (!(rejectsManifest ((pluginManifest pluginConfig) // {plugins.example.pluginKey = " fixture.deployment-plugin ";}))) "Paperclip rejected surrounding whitespace on manifest pluginKey";
assert lib.assertMsg (!(rejectsManifest ((pluginManifest pluginConfig) // {plugins.example.pluginKey = builtins.fromJSON ''"\ufefffixture.deployment-plugin"'';}))) "Paperclip rejected BOM-padded ordinary manifest pluginKey";
assert lib.assertMsg (lib.all rejectsManagedEnvironments [
  [{name = "sbx"; provider = "sandbox-provider"; config.apiKey = "not-for-store";}]
  [{name = "sbx"; provider = "sandbox-provider"; config.authorization = "opaque-value";}]
  [{name = "sbx"; provider = "sandbox-provider"; config.fixturePath = ./home-manager-wiring.nix;}]
  [{name = "sbx"; provider = "sandbox-provider"; description = "gho_0123456789abcdef";}]
  [{name = "sbx"; provider = "sandbox-provider"; description = "  https://operator:fixture@example.test/  ";}]
  [{name = "sbx";}]
  [{provider = "sandbox-provider";}]
  [{name = " sbx "; provider = "sandbox-provider";}]
  [{name = builtins.fromJSON ''"\u00a0sbx"''; provider = "sandbox-provider";}]
  [{name = "sbx"; provider = {secret = "not-for-store";};}]
  [{name = "sbx"; provider = "sandbox-provider"; apiKey = "not-for-store";}]
  [{name = "plug"; driver = "plugin"; pluginKey = "p"; driverKey = "d"; secret = "not-for-store";}]
  [{name = "plug"; driver = "plugin"; pluginKey = "p";}]
  [{name = "plug"; driver = "plugin"; driverKey = "d";}]
  [{name = "plug"; driver = "plugin"; pluginKey = "p"; driverKey = " d ";}]
  [{name = "plug"; driver = "plugin"; pluginKey = "p"; driverKey = "d"; instanceDefault = {token = "not-for-store";};}]
  [{name = "plug"; driver = "plugin"; pluginKey = "p"; driverKey = "d"; description = "https://operator:fixture@example.test/";}]
  [{name = "plug"; driver = "plugin"; pluginKey = "p"; driverKey = "d"; driverConfig.fixturePath = ./home-manager-wiring.nix;}]
  [{name = "sbx"; provider = "sandbox-provider"; driverConfig.region = "test";}]
  [{name = "plug"; driver = "plugin"; pluginKey = "p"; driverKey = "d"; config.region = "test";}]
  [{name = "sbx"; provider = "sandbox-provider"; driver = null;}]
  [{name = "plug"; driver = "plugin"; pluginKey = "p"; driverKey = "d"; driverConfig.accessToken = "not-for-store";}]
  [{name = "plug"; driver = "plugin"; pluginKey = "p"; driverKey = "d"; driverConfig.authorization = "opaque-value";}]
  [{name = "plug"; driver = "plugin"; pluginKey = "p"; driverKey = "d"; driverConfig.cookie = "opaque-value";}]
  [{config.nested = [[{refreshTokenLimit = 5;}]];}]
  [{config.nested = [[ "  gho_0123456789abcdef  " ]];}]
  [{driver = "plugin"; driverConfig.login.type = "secret_ref";}]
  [{config = [];}]
  [{driver = "plugin"; driverConfig = null;}]
  ["not-an-environment-object"]
  {example.config.apiKey = "not-for-store";}
  null
]) "Paperclip serialized malformed managed environments or credentials";
assert lib.assertMsg (rejectsService {managedConfig = managedConfig // {catalogVersion = ./home-manager-wiring.nix;};}) "Paperclip serialized a path leaf in managedConfig";
assert lib.assertMsg (lib.all (rejectsValue ["secrets" "provider"]) ["vault" "gcp_secret_manager"]) "Paperclip accepted an unsupported secret provider";
assert lib.assertMsg (!(serviceOptions ? logging) && !(serviceOptions ? updates)) "Paperclip exposes inert logging or updates options";
assert lib.assertMsg (!(backupOptions ? retentionDays)) "Paperclip exposes the legacy backup retentionDays option";
assert lib.assertMsg (lib.all (field: rejectsValue ["database" "backup" "retention" field] 5) ["dailyDays" "weeklyWeeks" "monthlyMonths"]) "Paperclip accepted an unsupported backup retention preset";
assert lib.assertMsg (lib.all (field: rejectsService {database.${field} = "/run/paperclip/db";}) ["connectionStringFile" "migrationUrlFile"]) "Paperclip accepted an external PostgreSQL credential in embedded mode";
assert lib.assertMsg (lib.all (path: rejectsValue path (-1)) [
  ["workspaceMaintenance" "reaperCooldownDays"]
  ["workspaceMaintenance" "compactionDelayHours"]
  ["retention" "skillVersionKeep"]
  ["gitRestorePoints" "terminalDelayDays"]
  ["gitRestorePoints" "idleDays"]
]) "Paperclip accepted a negative maintenance, retention, or restore point value";
assert lib.assertMsg (activates (home {services.paperclip.gitRestorePoints.idleDays = 0;})) "Paperclip rejected gitRestorePoints.idleDays = 0";
assert lib.assertMsg (rejectsValue ["database" "backup" "intervalMinutes"] 10081) "Paperclip accepted database.backup.intervalMinutes above 10080";
assert lib.assertMsg (lib.all (path: rejectsValue path 0) [
  ["database" "backup" "intervalMinutes"]
  ["gitRestorePoints" "retentionDays"]
  ["retention" "skillVersionGraceMinutes"]
  ["retention" "nativeHarnessBackupDays"]
  ["retention" "taskDirectoryOrphanGraceDays"]
]) "Paperclip accepted zero for a positive interval or retention setting";
assert lib.assertMsg (lib.all (rejectsValue ["heartbeatScheduler" "intervalMs"]) [9999 86400001]) "Paperclip accepted a heartbeat interval outside its bounds";
assert lib.assertMsg (lib.all rejectsService [
  {database = {mode = "postgres"; connectionStringFile = storeFile;};}
  {database = {mode = "postgres"; connectionStringFile = "/run/paperclip/db"; migrationUrlFile = storeFile;};}
  {signingSecrets.decisionSigningSecretFile = storeFile;}
  {signingSecrets.toolActionSigningSecretFile = storeFile;}
  {signingSecrets.agentJwtSecretFile = storeFile;}
]) "Paperclip accepted a database or signing credential in the Nix store";
assert lib.assertMsg (!(activates (home {programs.paperclip.authStore = storeFile;}))) "Paperclip accepted its CLI auth store in the Nix store";
pkgs.runCommand "paperclip-home-manager-wiring-test" {nativeBuildInputs = [pkgs.jq];} ''
  configFile() { jq -er .configFile "$1"; }
  jq -e '
    .database == {mode:"embedded-postgres", embeddedPostgresPort:54329,
      embeddedPostgresDataDir:"/home/operator/.local/share/paperclip/instances/default/db",
      backup:{enabled:true, intervalMinutes:60, retentionDays:30, dir:"/home/operator/.local/share/paperclip/instances/default/data/backups"}}
    and .storage == {provider:"local_disk", localDisk:{baseDir:"/home/operator/.local/share/paperclip/instances/default/data/storage"}}
    and .secrets == {provider:"local_encrypted", localEncrypted:{keyFilePath:"/home/operator/.local/share/paperclip/credentials/encryption"}}
    and .logging == {mode:"file", logDir:"/home/operator/.local/share/paperclip/instances/default/logs"}
    and .server == {deploymentMode:"authenticated", exposure:"private", bind:"loopback", host:"127.0.0.1", port:3100, allowedHostnames:["127.0.0.1","localhost"], serveUi:true}
    and .auth == {baseUrlMode:"explicit", publicBaseUrl:"http://127.0.0.1:3100", disableSignUp:true}
    and (has("telemetry") or has("updates") | not)
  ' "$(configFile ${descriptor stock})"
  jq -e '
    .embedded == {user:"paperclip", database:"paperclip", passwordFile:"/home/operator/.local/share/paperclip/credentials/database"}
    and .serverCredentials == {auth:"/home/operator/.local/share/paperclip/credentials/auth", encryption:"/home/operator/.local/share/paperclip/credentials/encryption"}
    and (has("managedConfigFile") | not)
    and (has("extraEnv") | not)
    and (has("backupRetention") | not)
  ' ${descriptor stock}
  jq -e '.database.embeddedPostgresPort == 54330' "$(configFile ${descriptor legacyPort})"
  jq -e '.database.embeddedPostgresPort == 54331 and .server.bind == "tailnet"' "$(configFile ${descriptor explicitPort})"
  ${lib.concatMapStringsSep "\n" ({settings, expected, listener ? null}: let
    file = descriptor (home {services.paperclip = settings;}).config;
  in ''
    jq -e --arg expected ${lib.escapeShellArg expected} '.apiUrl == $expected' ${file}
    ${lib.optionalString (listener != null) ''
      jq -e --arg host ${lib.escapeShellArg listener} '.server | .host == $host and .customBindHost == $host' "$(configFile ${file})"
    ''}
  '') apiUrlCases}
  jq -e '.storage.s3 == {bucket:"minimal", region:"us-east-1", prefix:"", forcePathStyle:false}' "$(configFile ${descriptor minimalS3})"
  jq -e '(.server | [.bind, .customBindHost]) == ["custom", "127.0.0.1"]' "$(configFile ${descriptor moduleOnly})"
  jq -e '.backupRetention == {dailyDays:7, weeklyWeeks:4, monthlyMonths:1} and .extraEnv == ["HEARTBEAT_SCHEDULER_INTERVAL_MS"]' ${descriptor moduleOnly}
  jq -e '.extraEnv == ["EXTRA"]' ${descriptor extraOnly}
  for manifest in "$(jq -er .manifestFile ${descriptor validPlugin})" ${personalManifest validPlugin}; do
    jq -e '.plugins.example.config == {mode:"fixture-mode", nested:[{label:"ready", flags:[true,null]}]}' "$manifest"
  done

  jq -e '
    .database == {mode:"postgres", backup:{enabled:false, intervalMinutes:72, retentionDays:30, dir:"/var/backups/paperclip"}}
    and .storage == {provider:"s3", localDisk:{baseDir:"/var/lib/paperclip/objects"},
      s3:{bucket:"paperclip-objects", region:"eu-central-1", endpoint:"https://objects.example.test", prefix:"operator/", forcePathStyle:true}}
    and .secrets == {provider:"aws_secrets_manager", strictMode:false, localEncrypted:{keyFilePath:"/home/operator/.local/share/paperclip/credentials/encryption"}}
    and .logging == {mode:"file", logDir:"/home/operator/.local/share/paperclip/instances/default/logs"}
    and (.server | [.bind, .host, .customBindHost, .serveUi]) == ["custom", "192.0.2.1", "192.0.2.1", false]
    and .auth.disableSignUp == false and .telemetry == {enabled:false} and (has("updates") | not)
  ' "$(configFile ${descriptor tuned})"
  jq -e '
    .apiUrl == "http://192.0.2.1:3100"
    and (has("embedded") | not) and .backupRetention == {dailyDays:14, weeklyWeeks:2, monthlyMonths:6} and .serverCredentials == {
      auth:"/home/operator/.local/share/paperclip/credentials/auth",
      encryption:"/home/operator/.local/share/paperclip/credentials/encryption",
      database:"/run/paperclip/db", migration:"/run/paperclip/migrate", decisionSigning:"/run/paperclip/decision",
      toolActionSigning:"/run/paperclip/tool", agentJwt:"/run/paperclip/jwt"}
  ' ${descriptor tuned}
  jq -e --argjson expected ${lib.escapeShellArg (builtins.toJSON tunedAllowlist)} '.extraEnv == $expected' ${descriptor tuned}
  managed=$(jq -er .managedConfigFile ${descriptor tuned})
  case "$managed" in ${builtins.storeDir}/*-paperclip-default-managed-config.json) ;; *) exit 1 ;; esac
  jq -e --argjson expected ${lib.escapeShellArg (builtins.toJSON managedConfig)} '. == $expected' "$managed"

  printf '%s\n' unset unset unset > expected
  ${client stock}/bin/paperclip > actual
  diff -u expected actual
  test ! -e ${client stock}/bin/pc
  printf '%s\n' 'on-call operator' '/home/operator/custom context.json' '/run/paperclip/cli-auth.json' > expected
  for name in paperclip paperclipai pc; do
    ${client tuned}/bin/"$name" > actual
    diff -u expected actual
  done
  printf '%s\n' 'caller profile' '/run/caller-context.json' '/run/caller-auth.json' > expected
  export PAPERCLIP_PROFILE='caller profile' PAPERCLIP_CONTEXT=/run/caller-context.json PAPERCLIP_AUTH_STORE=/run/caller-auth.json
  for name in paperclip paperclipai pc; do
    ${client tuned}/bin/"$name" > actual
    diff -u expected actual
  done
  touch "$out"
''
