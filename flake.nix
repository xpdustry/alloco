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
    in
    {
      packages = forLinux (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          hashes = builtins.fromJSON (builtins.readFile ./nix/hashes.json);
          package = builtins.fromJSON (builtins.readFile ./package.json);
          arch = if pkgs.stdenv.hostPlatform.isAarch64 then "aarch64" else "x64-baseline";
          bun = pkgs.bun.overrideAttrs (
            final: _: {
              version = pkgs.lib.removePrefix "bun@" package.packageManager;
              src = pkgs.fetchurl {
                url = "https://github.com/oven-sh/bun/releases/download/bun-v${final.version}/bun-linux-${arch}.zip";
                hash = hashes.bun.${system};
              };
            }
          );
          nodeModules = pkgs.callPackage ./nix/node_modules.nix {
            inherit bun;
            hash = hashes.nodeModules.${system};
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
                ./.agents/skills
              ];
            };

            nativeBuildInputs = [
              bun
              pkgs.makeWrapper
            ];

            buildPhase = ''
              runHook preBuild
              substituteInPlace packages/contract/src/Version.ts \
                --replace-fail 'VERSION = "0.0.0"' 'VERSION = "${finalAttrs.version}"'
              cp -R ${nodeModules}/. .
              bun scripts/Bundle.ts --cli alloco.mjs
              runHook postBuild
            '';

            installPhase = ''
              runHook preInstall
              install -Dm644 alloco.mjs "$out/lib/alloco.mjs"
              makeWrapper ${bun}/bin/bun "$out/bin/alloco" \
                --add-flags "--no-install --no-env-file --config=/dev/null $out/lib/alloco.mjs"
              runHook postInstall
            '';

            doInstallCheck = true;
            installCheckPhase = ''
              "$out/bin/alloco" --help >/dev/null
              test "$("$out/bin/alloco" --version)" = "alloco v${finalAttrs.version}"
            '';

            meta = {
              description = "Command-line client and MCP server for Alloco";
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
