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
          node = pkgs.nodejs-slim_26;
          pnpm = pkgs.pnpm_12.override { nodejs-slim = node; };
          alloco = pkgs.stdenvNoCC.mkDerivation (finalAttrs: {
            pname = "alloco";
            version = "0.0.0-dev-${self.shortRev or "dirty"}";
            src = pkgs.lib.fileset.toSource {
              root = ./.;
              fileset = pkgs.lib.fileset.unions [
                ./package.json
                ./pnpm-lock.yaml
                ./pnpm-workspace.yaml
                ./packages/contract/package.json
                ./packages/contract/src
                ./packages/server/package.json
                ./packages/server/src
                ./.agents/skills
              ];
            };

            # Use Nix's esbuild so the fixed-output fetch skips cross-platform dev tools.
            pnpmWorkspaces = [ "@alloco/server..." ];
            pnpmInstallFlags = [ "--prod" ];
            pnpmDeps = pkgs.fetchPnpmDeps {
              inherit (finalAttrs)
                pname
                src
                pnpmWorkspaces
                pnpmInstallFlags
                ;
              inherit pnpm;
              fetcherVersion = 5;
              hash = "sha256-47tWR788Ls2DCSKSk8BYWLENOOfhqb6WfBACZ/jRnjU=";
            };

            nativeBuildInputs = [
              node
              pnpm
              pkgs.pnpmConfigHook
              pkgs.esbuild
              pkgs.makeWrapper
            ];

            buildPhase = ''
              runHook preBuild
              substituteInPlace packages/contract/src/Version.ts \
                --replace-fail 'VERSION = "0.0.0"' 'VERSION = "${finalAttrs.version}"'
              node --input-type=module -e '
                import * as fs from "node:fs";
                import { SHIPPED_SKILLS } from "./packages/server/src/mcp/SkillFiles.ts";
                fs.writeFileSync("packages/server/src/mcp/SkillFiles.ts", `export const SHIPPED_SKILLS = ''${JSON.stringify(SHIPPED_SKILLS)};\n`);
              '
              esbuild packages/server/src/app/Cli.ts --outfile=alloco.mjs \
                --bundle --platform=node --format=esm --target=node26 --keep-names \
                --main-fields=module,main --external:undici --legal-comments=none \
                --banner:js='import { createRequire as __allocoRequire } from "node:module"; const require = __allocoRequire(import.meta.url);'
              runHook postBuild
            '';

            installPhase = ''
              runHook preInstall
              install -Dm644 alloco.mjs "$out/lib/alloco.mjs"
              makeWrapper ${node}/bin/node "$out/bin/alloco" --add-flags "$out/lib/alloco.mjs"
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
