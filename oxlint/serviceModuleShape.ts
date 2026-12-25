import { defineRule, type ESTree } from "@oxlint/plugins";

import { posixFilename } from "./utils.ts";

const PACKAGE_SOURCE = /(?:^|\/)packages\/(?<name>\w+)\/src\/(?:(?<folders>.+)\/)?[^/]+$/u;

/** Packages whose folders each own services. The other packages are one zone. */
const ZONED_PACKAGES = new Set(["core", "runtime", "server"]);

const zoneOf = (filename: string): string | undefined => {
  const groups = PACKAGE_SOURCE.exec(posixFilename(filename))?.groups;
  const name = groups?.["name"];
  if (name === undefined || !ZONED_PACKAGES.has(name)) return name;
  return groups?.["folders"]?.split("/")[0] ?? name;
};

interface Service {
  readonly node: ESTree.Class;
  readonly name: string;
  readonly id: ESTree.Node | undefined;
  readonly shape: ESTree.TSType | undefined;
  readonly exported: boolean;
}

/** `class X extends Context.Service<X, Shape>()("alloco/zone/X") {}` */
const serviceOf = (statement: ESTree.Node): Service | undefined => {
  const exported = statement.type === "ExportNamedDeclaration";
  const declaration = exported ? statement.declaration : statement;
  if (declaration?.type !== "ClassDeclaration" || declaration.id === null) return undefined;
  const superClass = declaration.superClass;
  if (superClass?.type !== "CallExpression" || superClass.callee.type !== "CallExpression") {
    return undefined;
  }
  const factory = superClass.callee;
  const callee = factory.callee;
  if (
    callee.type !== "MemberExpression" ||
    callee.computed ||
    callee.object.type !== "Identifier" ||
    callee.object.name !== "Context" ||
    callee.property.type !== "Identifier" ||
    callee.property.name !== "Service"
  ) {
    return undefined;
  }
  return {
    node: declaration,
    name: declaration.id.name,
    id: superClass.arguments[0],
    shape: factory.typeArguments?.params[1],
    exported,
  };
};

const declaredNames = (statement: ESTree.Node): ReadonlyArray<string> => {
  const declaration =
    statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
  if (declaration === null) return [];
  if (
    declaration.type === "TSInterfaceDeclaration" ||
    declaration.type === "TSTypeAliasDeclaration"
  ) {
    return [declaration.id.name];
  }
  if (declaration.type === "VariableDeclaration") {
    return declaration.declarations.flatMap((declarator) =>
      declarator.id.type === "Identifier" ? [declarator.id.name] : [],
    );
  }
  return [];
};

const isExportedConst = (statement: ESTree.Node, name: string) =>
  statement.type === "ExportNamedDeclaration" && declaredNames(statement).includes(name);

const localNamespaceImports = (body: ReadonlyArray<ESTree.Node>): ReadonlySet<string> =>
  new Set(
    body.flatMap((statement) =>
      statement.type === "ImportDeclaration" &&
      statement.importKind !== "type" &&
      (statement.source.value.startsWith(".") ||
        statement.source.value.startsWith("#") ||
        statement.source.value.startsWith("@alloco/"))
        ? statement.specifiers.flatMap((specifier) =>
            specifier.type === "ImportNamespaceSpecifier" ? [specifier.local.name] : [],
          )
        : [],
    ),
  );

const isImportedMake = (node: ESTree.Node | null | undefined, namespaces: ReadonlySet<string>) => {
  if (node === null || node === undefined) return false;
  const target = node.type === "CallExpression" ? node.callee : node;
  return (
    target.type === "MemberExpression" &&
    !target.computed &&
    target.object.type === "Identifier" &&
    namespaces.has(target.object.name) &&
    target.property.type === "Identifier" &&
    target.property.name === "make"
  );
};

const unwrapLayerExpr = (node: ESTree.Node | null | undefined): ESTree.Node | undefined => {
  let current = node ?? undefined;
  if (current?.type === "ArrowFunctionExpression" && current.body.type !== "BlockStatement") {
    current = current.body;
  }
  while (
    current?.type === "CallExpression" &&
    current.callee.type === "MemberExpression" &&
    !current.callee.computed &&
    current.callee.property.type === "Identifier" &&
    current.callee.property.name === "pipe"
  ) {
    current = current.callee.object;
  }
  return current;
};

const LAYER_CTORS = new Set(["effect", "scoped", "sync", "succeed"]);

/** Returns whether `export const layer` directly delegates to `Layer.effect(Service, LocalImpl.make(...))`. */
const delegatesLayerMake = (
  statement: ESTree.Node | undefined,
  serviceName: string,
  namespaces: ReadonlySet<string>,
): boolean => {
  if (
    statement?.type !== "ExportNamedDeclaration" ||
    statement.declaration?.type !== "VariableDeclaration"
  ) {
    return false;
  }
  const layer = statement.declaration.declarations.find(
    (declarator) => declarator.id.type === "Identifier" && declarator.id.name === "layer",
  );
  const expr = unwrapLayerExpr(layer?.init);
  if (
    expr?.type !== "CallExpression" ||
    expr.callee.type !== "MemberExpression" ||
    expr.callee.computed ||
    expr.callee.object.type !== "Identifier" ||
    expr.callee.object.name !== "Layer" ||
    expr.callee.property.type !== "Identifier" ||
    !LAYER_CTORS.has(expr.callee.property.name)
  ) {
    return false;
  }
  const [serviceArg, implArg] = expr.arguments;
  return (
    serviceArg?.type === "Identifier" &&
    serviceArg.name === serviceName &&
    isImportedMake(implArg, namespaces)
  );
};

export const serviceModuleShape = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        'A service module reads `Shape` → `class X extends Context.Service<X, Shape>()("alloco/<zone>/X")` → `make` → `export const layer`; `make` may stay in an imported module the layer calls directly.',
    },
  },
  create: (context) => ({
    Program(program) {
      const body = program.body;
      const services = body.flatMap((statement, index) => {
        const service = serviceOf(statement);
        return service === undefined ? [] : [{ ...service, index }];
      });
      const [service, ...extra] = services;
      if (service === undefined) return;
      for (const other of extra) {
        context.report({
          node: other.node,
          message: `One service per module: move ${other.name} into its own file.`,
        });
      }

      const zone = zoneOf(context.physicalFilename);
      const expectedId = `alloco/${zone ?? "<zone>"}/${service.name}`;
      const id = service.id;
      const idValue = id?.type === "Literal" && typeof id.value === "string" ? id.value : undefined;
      const idMatches =
        idValue !== undefined &&
        (zone === undefined
          ? new RegExp(`^alloco/[a-z][\\w/-]*/${service.name}$`, "u").test(idValue)
          : idValue === expectedId);
      if (!idMatches) {
        context.report({
          node: id ?? service.node,
          message: `Name the service "${expectedId}": a literal id of zone and class, so logs and layer errors point at this file.`,
        });
      }

      const editingFiles = idValue === "alloco/storage/EditingFiles" && !service.exported;
      if (!service.exported && !editingFiles) {
        context.report({ node: service.node, message: `Export ${service.name}.` });
      }

      const indexOf = (name: string) =>
        body.findIndex((statement) => declaredNames(statement).includes(name));
      const shapeIndex = indexOf("Shape");
      const shapeIsReferenced =
        service.shape?.type === "TSTypeReference" &&
        service.shape.typeName.type === "Identifier" &&
        service.shape.typeName.name === "Shape";
      if (!shapeIsReferenced || shapeIndex === -1 || shapeIndex > service.index) {
        context.report({
          node: service.node,
          message: `Declare \`interface Shape\` above ${service.name} and pass it: \`Context.Service<${service.name}, Shape>()\`.`,
        });
      }

      if (editingFiles || idValue === "alloco/store/ReadSql" || idValue === "alloco/store/WriteSql")
        return;
      const makeIndex = indexOf("make");
      const layerIndex = body.findIndex((statement) => isExportedConst(statement, "layer"));
      const delegates =
        makeIndex === -1 &&
        layerIndex !== -1 &&
        delegatesLayerMake(body[layerIndex], service.name, localNamespaceImports(body));
      if (!delegates && (makeIndex === -1 || makeIndex < service.index)) {
        context.report({
          node: service.node,
          message: `Build the implementation in \`const make\` below ${service.name}, or call an imported \`Impl.make\` straight from \`layer\`.`,
        });
      }

      if (layerIndex === -1 || layerIndex < Math.max(makeIndex, service.index)) {
        context.report({
          node: service.node,
          message: `End with \`export const layer = Layer.effect(${service.name}, make)\` below make.`,
        });
      }
    },
  }),
});
