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
  managedConfig = {features.enablePublicMcp = false;};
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
          retentionDays = 9;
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
        provider = "vault";
        strictMode = false;
      };
      logging = {
        mode = "cloud";
        logDir = "/var/log/paperclip";
      };
      telemetry.enabled = false;
      updates.checkEnabled = false;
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
      serverMetrics = false;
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
  tunedEnv = [
    (builtins.toJSON "EXTRA=100%% 'ready'")
    "LOGNAME=override"
    "PATH=${aliasPackage}/bin:${tuned.home.profileDirectory}/bin:/run/current-system/sw/bin"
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
  ] ++ lib.filter (v: !(lib.hasPrefix "LOGNAME=" v || lib.hasPrefix "PATH=" v)) stockEnv;
  legacyPort = (home {services.paperclip.databasePort = 54330;}).config;
  explicitPort = (home {
    services.paperclip = {
      databasePort = 3100;
      database.embeddedPostgresPort = 54331;
      bind = "tailnet";
      localApiUrl = "http://100.64.0.1:3100/";
    };
  }).config;
  minimalS3 = (home {services.paperclip.storage = {provider = "s3"; s3.bucket = "minimal";};}).config;
  activates = h: (builtins.tryEval h.activationPackage.drvPath).success;
  rejectsService = services: !(activates (home {services.paperclip = services;}));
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
assert lib.assertMsg (rejectsService {extraEnv."9BAD-NAME" = "invalid";}) "Paperclip accepted an invalid environment variable name";
assert lib.assertMsg (lib.all rejectsService [
  {database = {mode = "postgres"; connectionStringFile = storeFile;};}
  {database.migrationUrlFile = storeFile;}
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
  ' ${descriptor stock}
  jq -e '.database.embeddedPostgresPort == 54330' "$(configFile ${descriptor legacyPort})"
  jq -e '.database.embeddedPostgresPort == 54331 and .server.bind == "tailnet"' "$(configFile ${descriptor explicitPort})"
  jq -e '.storage.s3 == {bucket:"minimal", region:"us-east-1", prefix:"", forcePathStyle:false}' "$(configFile ${descriptor minimalS3})"

  jq -e '
    .database == {mode:"postgres", backup:{enabled:false, intervalMinutes:72, retentionDays:9, dir:"/var/backups/paperclip"}}
    and .storage == {provider:"s3", localDisk:{baseDir:"/var/lib/paperclip/objects"},
      s3:{bucket:"paperclip-objects", region:"eu-central-1", endpoint:"https://objects.example.test", prefix:"operator/", forcePathStyle:true}}
    and .secrets == {provider:"vault", strictMode:false, localEncrypted:{keyFilePath:"/home/operator/.local/share/paperclip/credentials/encryption"}}
    and .logging == {mode:"cloud", logDir:"/var/log/paperclip"}
    and (.server | [.bind, .host, .serveUi]) == ["custom", "192.0.2.1", false]
    and .auth.disableSignUp == false and .telemetry == {enabled:false} and .updates == {checkEnabled:false}
  ' "$(configFile ${descriptor tuned})"
  jq -e '
    (has("embedded") | not) and .extraEnv == ["EXTRA","LOGNAME"] and .serverCredentials == {
      auth:"/home/operator/.local/share/paperclip/credentials/auth",
      encryption:"/home/operator/.local/share/paperclip/credentials/encryption",
      database:"/run/paperclip/db", migration:"/run/paperclip/migrate", decisionSigning:"/run/paperclip/decision",
      toolActionSigning:"/run/paperclip/tool", agentJwt:"/run/paperclip/jwt"}
  ' ${descriptor tuned}
  managed=$(jq -er .managedConfigFile ${descriptor tuned})
  case "$managed" in ${builtins.storeDir}/*-paperclip-default-managed-config.json) ;; *) exit 1 ;; esac
  jq -e '. == {features:{enablePublicMcp:false}}' "$managed"

  printf '%s\n' unset unset unset > expected
  ${client stock}/bin/paperclip > actual
  diff -u expected actual
  test ! -e ${client stock}/bin/pc
  printf '%s\n' 'on-call operator' '/home/operator/custom context.json' '/run/paperclip/cli-auth.json' > expected
  for name in paperclip paperclipai pc; do
    ${client tuned}/bin/"$name" > actual
    diff -u expected actual
  done
  touch "$out"
''
