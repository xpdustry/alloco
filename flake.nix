{
  description = "Alloco CLI";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { self, nixpkgs }:
    let
      forLinux = nixpkgs.lib.genAttrs [
        "x86_64-linux"
        "aarch64-linux"
      ];
      # The binary built from here embeds this Bun. Baseline runs on x64 processors without AVX2.
      # Renovate moves a version and its checksum together, so keep them adjacent.
      bunReleases = {
        x86_64-linux = {
          asset = "bun-linux-x64-baseline";
          tag = "bun-v1.5.0";
          sha256 = "95e57eecbe15d4570b0353bad0e9eee33656c8a4e533aee867781adbe2da701d";
        };
        aarch64-linux = {
          asset = "bun-linux-aarch64";
          tag = "bun-v1.5.0";
          sha256 = "24f0230bcb70747cf48920197a22ba4e057d67636381a3a764b6a77f7062f159";
        };
      };
    in
    {
      packages = forLinux (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          bunRelease = bunReleases.${system};
          bun = pkgs.bun.overrideAttrs {
            version = pkgs.lib.removePrefix "bun-v" bunRelease.tag;
            src = pkgs.fetchurl {
              url = "https://github.com/oven-sh/bun/releases/download/${bunRelease.tag}/${bunRelease.asset}.zip";
              inherit (bunRelease) sha256;
            };
          };
          nodeModules = pkgs.callPackage ./nix/node_modules.nix {
            inherit bun;
          };
          alloco = pkgs.stdenvNoCC.mkDerivation (finalAttrs: {
            pname = "alloco";
            version = "0.0.0-dev-${self.shortRev or "dirty"}";
            src = pkgs.lib.fileset.toSource {
              root = ./.;
              fileset = pkgs.lib.fileset.unions [
                ./package.json
                ./bunfig.toml
                ./packages/cli/package.json
                ./packages/cli/src
                ./packages/contract/package.json
                ./packages/contract/src
                ./packages/core/package.json
                ./packages/core/src
                ./packages/mcp/package.json
                ./packages/mcp/src
                ./packages/runtime/package.json
                ./packages/runtime/src
                ./packages/server/package.json
                ./packages/server/src
                ./packages/worker/package.json
                ./packages/worker/src
                ./scripts
              ];
            };

            nativeBuildInputs = [
              bun
            ];

            buildPhase = ''
              runHook preBuild
              cp -R ${nodeModules}/. .
              ALLOCO_VERSION=${finalAttrs.version} bun scripts/Build.ts
              runHook postBuild
            '';

            installPhase = ''
              runHook preInstall
              install -Dm755 "dist/alloco-linux-$(bun -p process.arch)" "$out/bin/alloco"
              runHook postInstall
            '';

            # A stripped binary loses the program compiled into it and runs as plain Bun.
            dontStrip = true;

            doInstallCheck = true;
            installCheckPhase = ''
              "$out/bin/alloco" --help >/dev/null
              test "$("$out/bin/alloco" --version)" = "alloco v${finalAttrs.version}"
            '';

            meta = {
              description = "Command-line client, MCP server and node server for Alloco";
              mainProgram = "alloco";
            };
          });
        in
        {
          inherit alloco;
          default = alloco;
        }
      );
    };
}
