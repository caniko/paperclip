{lib}: let
  # Materialize the module's JSON value without building the service or its package.
  pkgs = {
    formats.json = _: {
      type = lib.types.anything;
      generate = name: value:
        if lib.hasSuffix "-deployment.json" name
        then builtins.fromJSON (builtins.toJSON value)
        else "/fixture/" + name;
    };
    coreutils = "/fixture/coreutils";
    bash = "/fixture/bash";
    curl = "/fixture/curl";
    git = "/fixture/git";
    postgresql = "/fixture/postgresql";
    stdenv.hostPlatform.system = "x86_64-linux";
  };
  service = atlasExecutionPolicy: overrides:
    (lib.evalModules {
      specialArgs = {inherit pkgs;};
      modules = [
        ../modules/home-manager/service.nix
        {
          options = {
            assertions = lib.mkOption {type = lib.types.listOf lib.types.attrs; default = [];};
            xdg.dataHome = lib.mkOption {type = lib.types.str; default = "/fixture/data";};
            xdg.configFile = lib.mkOption {type = lib.types.attrs; default = {};};
            systemd.user.services = lib.mkOption {type = lib.types.attrs; default = {};};
            systemd.user.tmpfiles.rules = lib.mkOption {type = lib.types.listOf lib.types.str; default = [];};
            home.packages = lib.mkOption {type = lib.types.listOf lib.types.anything; default = [];};
            programs.paperclip.package = lib.mkOption {type = lib.types.anything; default = {type = "derivation"; outPath = "/fixture/paperclip";};};
          };
          config.services.paperclip =
            {
              inherit atlasExecutionPolicy;
              enable = true;
              package = {type = "derivation"; outPath = "/fixture/paperclip";};
              instance = "atlas";
              dataDir = "/fixture/paperclip";
              executionProfile = "atlas-ssh";
              localApiUrl = "http://127.0.0.1:3100";
              manifest = {};
              operatorKeys = {};
              credentialFiles = {};
              oidc = null;
              authSecretFile = "/run/paperclip/auth";
              encryptionKeyFile = "/run/paperclip/encryption";
              databasePasswordFile = "/run/paperclip/db";
              operator = {
                email = "operator@example.test";
                name = "Operator";
                passwordFile = "/run/paperclip/operator";
              };
              m3AdmissionPrivateKeyFile = null;
              canicodeAdmissionPrivateKeyFile = null;
            }
            // overrides;
        }
      ];
    }).options.services.paperclip.deploymentFile.default.atlasExecutionPolicy;
  policy = {admissions = [];};
  nullKeys =
    policy
    // {
      m3AdmissionPrivateKeyFile = null;
      canicodeAdmissionPrivateKeyFile = null;
    };
  canicodeKey = {canicodeAdmissionPrivateKeyFile = "/run/paperclip/canicode-admission";};
in
  service nullKeys {}
  == policy
  && service nullKeys canicodeKey == (policy // canicodeKey)
  && service (nullKeys // canicodeKey) {} == (policy // canicodeKey)
  && !(builtins.tryEval (service (nullKeys // {m3AdmissionPrivateKeyFile = "/nix/store/bad";}) {})).success
  && !(builtins.tryEval (service (nullKeys // {canicodeAdmissionPrivateKeyFile = false;}) {})).success
