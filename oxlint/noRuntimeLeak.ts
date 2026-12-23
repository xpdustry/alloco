import { defineRule, type ESTree } from "@oxlint/plugins";

import { posixFilename } from "./utils.ts";

/** The engine is where Docker is spoken; everything else talks to it through its neutral objects. */
const ENGINE = /(?:^|\/)packages\/server\/src\/engine\//u;

/** Modules that only make sense against Docker's API. */
const DOCKER_MODULES = /(?:^#?|\/)engine\/(?:Live|Wire|SelfContainers)(?:\.ts)?$/u;

/** Any engine module, reached through `#engine/…` or a relative path. */
const ENGINE_MODULE = /(?:^#?|\/)engine\/[^/]+$/u;

/** Docker's request bodies, exported by `engine/Hardening.ts`. */
const DOCKER_TYPES: ReadonlySet<string> = new Set([
  "CreateBody",
  "HostConfigBody",
  "ResourcesBody",
]);

/** Docker Engine API field names that only Docker's translation should spell. */
const WIRE_FIELDS: ReadonlySet<string> = new Set([
  "HostConfig",
  "NetworkingConfig",
  "EndpointsConfig",
  "PortBindings",
  "ExposedPorts",
  "CapAdd",
  "CapDrop",
  "SecurityOpt",
  "Tmpfs",
  "ShmSize",
  "MemorySwap",
  "CpuQuota",
  "CpuPeriod",
  "PidsLimit",
  "RestartPolicy",
  "LogConfig",
  "OpenStdin",
  "AttachStdin",
  "Healthcheck",
  "ReadonlyRootfs",
]);

/**
 * Files under `packages/server/src/` that leaked Docker's API before this rule existed. The list only
 * shrinks: `noRuntimeLeak.test.ts` fails when a listed file no longer needs its place.
 */
export const ALLOWED: ReadonlyArray<string> = [
  "app/AddressRelease.test.ts",
  "app/AppRecipes.test.ts",
  "app/Assembly.ts",
  "app/Boot.ts",
  "app/BootProcess.test.ts",
  "app/DirectAtomic.test.ts",
  "app/DirectGaps.test.ts",
  "app/DirectUnits.test.ts",
  "app/FakeNode.ts",
  "app/FakeUpdates.ts",
  "app/ImageUsers.test.ts",
  "app/InstallCli.test.ts",
  "app/NodeSelfLive.ts",
  "app/RestartReasons.test.ts",
  "app/ShortenIdsCli.test.ts",
  "app/SystemCli.test.ts",
  "app/TestDirectAtomic.ts",
  "app/TestNode.ts",
  "app/UnitMounts.test.ts",
  "app/UnitRecipes.test.ts",
  "app/docker-labs/Catalogue.recipes.test.ts",
  "app/docker-labs/Gateway.docker.test.ts",
  "app/docker-labs/Hardening.docker.test.ts",
  "app/docker-labs/InstallDrill.docker.test.ts",
  "app/docker-labs/Lab.ts",
  "app/docker-labs/Memory.docker.test.ts",
  "app/docker-labs/Updater.docker.test.ts",
  "builds/BuildKit.test.ts",
  "builds/Builds.test.ts",
  "builds/FakeBuildKit.ts",
  "builds/TestBuilds.ts",
  "cli/system/InstallCommand.ts",
  "cli/system/RecoverCommand.ts",
  "cli/system/UpdateCommand.ts",
  "lifecycle/BackupRestores.test.ts",
  "lifecycle/FakeHelpers.ts",
  "lifecycle/Lifecycle.test.ts",
  "lifecycle/TestBackupCrash.ts",
  "lifecycle/TestBackups.ts",
  "lifecycle/TestLifecycle.ts",
  "lifecycle/Uploads.test.ts",
  "storage/Files.test.ts",
  "storage/Storage.test.ts",
  "storage/VolumeWriters.test.ts",
  "system/DoctorNode.test.ts",
  "system/DoctorNode.ts",
  "system/Installer.ts",
  "system/Recovery.test.ts",
  "system/SelfUpdate.test.ts",
  "system/SelfUpdate.ts",
  "system/ShortenIds.ts",
  "system/System.test.ts",
  "system/TestSystem.ts",
  "system/TestUpdater.ts",
  "system/UpdateParts.ts",
  "system/UpdateRecord.ts",
  "system/Updater.test.ts",
  "system/Updater.ts",
  "system/UpdaterRules.test.ts",
  "worker/TestWorker.ts",
  "worker/Worker.test.ts",
];

/** A path under `packages/server/src/`, as the allow-list spells it. */
export const sourcePathOf = (filename: string) =>
  /(?:^|\/)packages\/server\/src\/(?<path>.+)$/u.exec(posixFilename(filename))?.groups?.["path"];

const nameOf = (node: ESTree.Node): string | undefined => {
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  return undefined;
};

const moduleMessage = (source: string) =>
  `${source} speaks Docker's API: only the engine imports it. Use the Engine service and its neutral objects (engine/Objects.ts).`;

const typeMessage = (name: string) =>
  `${name} is Docker's request body: only the engine names it. Assert on the neutral spec instead.`;

const fieldMessage = (name: string) =>
  `${name} is a Docker Engine API field: only the engine's Docker translation spells it.`;

/** The rule with a given allow-list, so the test can check each listed file without it. */
export const noRuntimeLeakAllowing = (allowed: ReadonlySet<string>) =>
  defineRule({
    meta: {
      type: "problem",
      docs: {
        description:
          "Docker's modules, request bodies and wire field names stay inside packages/server/src/engine/.",
      },
    },
    create: (context) => {
      const filename = posixFilename(context.physicalFilename);
      const path = sourcePathOf(filename);
      if (ENGINE.test(filename) || (path !== undefined && allowed.has(path))) return {};
      /** Local names of `import * as X from "<engine module>"`, whose `X.CreateBody` is banned. */
      const engineNamespaces = new Set<string>();

      const checkSource = (node: ESTree.Node, source: string) => {
        if (DOCKER_MODULES.test(source)) context.report({ node, message: moduleMessage(source) });
      };
      const checkField = (node: ESTree.Node, key: ESTree.Node, computed: boolean) => {
        const name = computed && key.type === "Identifier" ? undefined : nameOf(key);
        if (name !== undefined && WIRE_FIELDS.has(name)) {
          context.report({ node, message: fieldMessage(name) });
        }
      };

      return {
        ImportDeclaration(node) {
          const source = node.source.value;
          checkSource(node, source);
          if (!ENGINE_MODULE.test(source)) return;
          for (const specifier of node.specifiers) {
            if (specifier.type === "ImportNamespaceSpecifier") {
              engineNamespaces.add(specifier.local.name);
            } else if (specifier.type === "ImportSpecifier") {
              const imported = nameOf(specifier.imported);
              if (imported !== undefined && DOCKER_TYPES.has(imported)) {
                context.report({ node: specifier, message: typeMessage(imported) });
              }
            }
          }
        },
        ExportNamedDeclaration(node) {
          if (node.source === null) return;
          checkSource(node, node.source.value);
          if (!ENGINE_MODULE.test(node.source.value)) return;
          // `export type { CreateBody as Body } from "#engine/Hardening.ts"` hands the type on.
          for (const specifier of node.specifiers) {
            const exported = nameOf(specifier.local);
            if (exported !== undefined && DOCKER_TYPES.has(exported)) {
              context.report({ node: specifier, message: typeMessage(exported) });
            }
          }
        },
        ExportAllDeclaration(node) {
          checkSource(node, node.source.value);
        },
        ImportExpression(node) {
          const source = node.source;
          if (source.type === "Literal" && typeof source.value === "string") {
            checkSource(node, source.value);
          }
        },
        TSImportType(node) {
          checkSource(node, node.source.value);
          // `import("#engine/Hardening.ts").CreateBody`
          const name =
            node.qualifier?.type === "Identifier"
              ? node.qualifier.name
              : node.qualifier?.type === "TSQualifiedName"
                ? node.qualifier.right.name
                : undefined;
          if (
            ENGINE_MODULE.test(node.source.value) &&
            name !== undefined &&
            DOCKER_TYPES.has(name)
          ) {
            context.report({ node, message: typeMessage(name) });
          }
        },
        TSQualifiedName(node) {
          if (
            node.left.type === "Identifier" &&
            engineNamespaces.has(node.left.name) &&
            DOCKER_TYPES.has(node.right.name)
          ) {
            context.report({ node, message: typeMessage(node.right.name) });
          }
        },
        MemberExpression(node) {
          checkField(node.property, node.property, node.computed);
        },
        Property(node) {
          checkField(node.key, node.key, node.computed);
        },
        TSPropertySignature(node) {
          checkField(node.key, node.key, node.computed);
        },
      };
    },
  });

export const noRuntimeLeak = noRuntimeLeakAllowing(new Set(ALLOWED));
