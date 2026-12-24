/**
 * Jarvix architectural rules: a layer-first module or library that owns its domain entities and repository contracts.
 */
import path from "node:path";

/** A module or library keeps its code under src, whatever its name. */
const runtimeSource = /\/services\/[^/]+\/src\/(.+)$/u;
const kebabCaseFile = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.d)?\.ts$/u;
const domainRoles = new Set(["entities", "repositories", "services", "exceptions"]);
/** Domain roles grouped by subdomain. */
const subdomainRoles = new Set(["entities", "repositories"]);
/** Pure packages the domain may use: schemas, hashes and the writer of a spreadsheet, which works in memory. */
const domainPackages = new Set(["zod", "node:crypto", "libphonenumber-js", "write-excel-file/node"]);
/** Where a schema is a static definition: the module, and a class field such as an entity's schema. */
const staticScopes = new Set(["module", "class-field-initializer"]);
const transportCalls = new Set(["fetch"]);
const transportConstructors = new Set(["WebSocket", "EventSource", "XMLHttpRequest"]);
const retiredRuntimePackages = [
  "@dbos-inc/dbos-sdk",
  "@langchain/core",
  "@langchain/openai",
  "@langchain/langgraph",
  "@langchain/langgraph-checkpoint-postgres",
];

function normalized(filename)
{
  return filename.replaceAll("\\", "/");
}

function entityFileName(entity)
{
  return entity.replace(/([a-z])([A-Z])/gu, "$1-$2").toLowerCase() + ".ts";
}

function importSources(check)
{
  return {
    ImportDeclaration: (node) => check(node, node.source.value),
    ExportNamedDeclaration: (node) =>
    {
      if (node.source !== null) check(node, node.source.value);
    },
    ExportAllDeclaration: (node) => check(node, node.source.value),
    ImportExpression: (node) =>
    {
      if (node.source.type === "Literal") check(node, node.source.value);
    },
  };
}

/** Runtime layout, import direction, contract ownership, and transport placement. */
const runtimeArchitecture = {
  meta: {
    type: "problem",
    schema: [{
      type: "object",
      properties: { entities: { type: "array", items: { type: "string" }, uniqueItems: true } },
      required: ["entities"],
      additionalProperties: false,
    }],
    messages: {
      placement:
        "Place runtime code in application/<concern>/, domain/{entities,repositories}/<subdomain>/, domain/{services,exceptions}/, or infrastructure/<technology>/. Related domain values share their entity's subdomain folder. Only main.ts belongs at src root.",
      fileName: "Runtime file names are kebab-case.",
      dependency:
        "Forbidden runtime dependency: {{source}}. Domain imports only domain code and pure schema or hash facilities. Application imports infrastructure only from application/configurations. Infrastructure may consume domain and application integration contracts, never orchestration or bootstrap. main.ts imports only application/configurations.",
      schema:
        "Use named module-level technical schemas and canonical domain contracts. Execution data stays with its integration; application/configurations owns configuration.",
      contract:
        "Entities belong to domain/entities/<subdomain>, repository contracts to domain/repositories/<subdomain> and repository implementations to infrastructure.",
      entityContent:
        "Entity files export only approved domain entities and their enums. Keep canonical state validation on Entity.schema; query/operation contracts and other models belong to their actual owner.",
      retired:
        "Use the approved native Mastra integration instead of the retired DBOS/LangChain/LangGraph stack.",
      transport: "Network calls belong to infrastructure adapters.",
    },
  },
  create(context)
  {
    const filename = normalized(context.filename);
    const match = runtimeSource.exec(filename);
    if (match === null) return {};
    const [{ entities }] = context.options;
    const canonicalDomainNames = new Set(entities);
    const entityFileNames = new Set(entities.map(entityFileName));
    const [, relative] = match;
    const segments = relative.split("/");
    const layer = segments.length === 1 ? "root" : segments[0];
    const isConfiguration = layer === "application" && segments[1] === "configurations";
    const isEntityDirectory = layer === "domain" && segments[1] === "entities";
    const isRepositoryDirectory = layer === "domain" && segments[1] === "repositories";
    const isEntityFile = isEntityDirectory && entityFileNames.has(path.basename(filename));
    const directory = path.dirname(filename);
    const enumSchemas = new Set();
    const schemaNamespaces = new Set();
    const allowedLocation = layer === "root"
      ? relative === "main.ts"
      : layer === "application"
      ? segments.length >= 3
      : layer === "domain"
      ? domainRoles.has(segments[1]) && segments.length >= (subdomainRoles.has(segments[1]) ? 4 : 3)
      : layer === "infrastructure" && segments.length >= 3;

    function check(node, source)
    {
      if (typeof source !== "string") return;
      if (retiredRuntimePackages.some((name) => source === name || source.startsWith(`${name}/`)))
      {
        context.report({ node, messageId: "retired" });
        return;
      }
      if (source.startsWith("."))
      {
        const target = runtimeSource.exec(normalized(path.resolve(directory, source)));
        if (target === null)
        {
          context.report({ node, messageId: "dependency", data: { source } });
          return;
        }
        const targetSegments = target[1].split("/");
        const targetLayer = targetSegments.length === 1 ? "root" : targetSegments[0];
        const targetIsConfiguration = targetLayer === "application" && targetSegments[1] === "configurations";
        const targetIsIntegrationContract = /(?:-configuration|-contract)\.ts$/u.test(target[1]);
        const forbidden = targetLayer === "root"
          || (targetLayer === "domain" && !domainRoles.has(targetSegments[1]))
          || (layer === "root" && !targetIsConfiguration)
          || (layer === "domain" && targetLayer !== "domain")
          || (layer === "application" && targetLayer === "infrastructure" && !isConfiguration)
          || (layer === "infrastructure" && targetLayer === "application" && !targetIsIntegrationContract);
        if (forbidden) context.report({ node, messageId: "dependency", data: { source } });
        return;
      }
      if (layer === "domain" && !domainPackages.has(source))
      {
        context.report({ node, messageId: "dependency", data: { source } });
        return;
      }
      if (source.startsWith("zod/") && !isConfiguration)
      {
        context.report({ node, messageId: "schema" });
      }
    }

    /** Entity names belong to the entity directories and repository contracts to the repository directories. */
    function checkContract(node)
    {
      if (
        (/Repository$/u.test(node.id.name) && !isRepositoryDirectory)
        || (canonicalDomainNames.has(node.id.name) && !isEntityDirectory)
      ) context.report({ node, messageId: "contract" });
    }

    const sources = importSources(check);
    return {
      Program(node)
      {
        if (!allowedLocation) context.report({ node, messageId: "placement" });
        if (!kebabCaseFile.test(path.basename(filename))) context.report({ node, messageId: "fileName" });
        if (!isEntityFile) return;
        for (const statement of node.body)
        {
          const declaration = statement.type === "ExportNamedDeclaration"
            ? statement.declaration
            : statement;
          if (declaration?.type !== "VariableDeclaration") continue;
          for (const variable of declaration.declarations)
          {
            if (
              variable.id.type === "Identifier" && variable.init?.type === "CallExpression"
              && variable.init.callee.type === "MemberExpression"
              && variable.init.callee.property.type === "Identifier"
              && variable.init.callee.property.name === "enum"
            ) enumSchemas.add(variable.id.name);
          }
        }
      },
      ...sources,
      ImportDeclaration(node)
      {
        check(node, node.source.value);
        if (node.source.value !== "zod") return;
        for (const specifier of node.specifiers)
        {
          if (
            specifier.type === "ImportNamespaceSpecifier"
            || (specifier.type === "ImportSpecifier" && specifier.imported.name === "z")
          )
          {
            schemaNamespaces.add(specifier.local.name);
          }
          else if (!isConfiguration && node.importKind !== "type" && specifier.importKind !== "type")
          {
            context.report({ node: specifier, messageId: "schema" });
          }
        }
      },
      ExportNamedDeclaration(node)
      {
        sources.ExportNamedDeclaration(node);
        if (!isEntityFile) return;
        const declaration = node.declaration;
        if (!declaration && node.source === null && node.specifiers.length === 0) return;
        if (declaration?.type === "ClassDeclaration" || declaration?.type === "TSEnumDeclaration") return;
        if (
          declaration?.type === "VariableDeclaration"
          && declaration.declarations.every((variable) =>
            variable.id.type === "Identifier" && enumSchemas.has(variable.id.name)
          )
        ) return;
        if (declaration?.type === "TSTypeAliasDeclaration")
        {
          const annotation = declaration.typeAnnotation;
          const argument = annotation.typeArguments?.params[0];
          if (
            annotation.type === "TSTypeReference" && annotation.typeName.type === "TSQualifiedName"
            && annotation.typeName.right.name === "infer" && argument?.type === "TSTypeQuery"
            && argument.exprName.type === "Identifier" && enumSchemas.has(argument.exprName.name)
          ) return;
        }
        context.report({ node, messageId: "entityContent" });
      },
      ExportAllDeclaration(node)
      {
        sources.ExportAllDeclaration(node);
        if (isEntityFile) context.report({ node, messageId: "entityContent" });
      },
      ExportDefaultDeclaration(node)
      {
        if (isEntityFile && node.declaration.type !== "ClassDeclaration")
        {
          context.report({ node, messageId: "entityContent" });
        }
      },
      TSInterfaceDeclaration: checkContract,
      TSTypeAliasDeclaration: checkContract,
      ClassDeclaration(node)
      {
        const isRepository = /Repository$/u.test(node.id?.name ?? "")
          || node.implements.some((entry) =>
            entry.expression.type === "Identifier"
            && /Repository$/u.test(entry.expression.name)
          );
        if (
          (isRepository && layer !== "infrastructure")
          || (canonicalDomainNames.has(node.id?.name) && !isEntityDirectory)
        )
        {
          context.report({ node, messageId: "contract" });
        }
        if (isEntityDirectory && !canonicalDomainNames.has(node.id?.name))
        {
          context.report({ node, messageId: "entityContent" });
        }
      },
      VariableDeclarator(node)
      {
        if (
          node.id.type === "Identifier" && node.id.name.endsWith("Schema")
          && canonicalDomainNames.has(node.id.name.slice(0, -6)) && !isEntityDirectory
        ) context.report({ node, messageId: "contract" });
      },
      CallExpression(node)
      {
        if (
          !isConfiguration && node.callee.type === "MemberExpression"
          && node.callee.object.type === "Identifier" && schemaNamespaces.has(node.callee.object.name)
          && node.callee.property.type === "Identifier"
          && !staticScopes.has(context.sourceCode.getScope(node).variableScope.type)
        )
        {
          context.report({ node, messageId: "schema" });
        }
        if (
          layer !== "infrastructure" && node.callee.type === "Identifier"
          && transportCalls.has(node.callee.name)
        )
        {
          context.report({ node, messageId: "transport" });
        }
      },
      NewExpression(node)
      {
        if (
          layer !== "infrastructure" && node.callee.type === "Identifier"
          && transportConstructors.has(node.callee.name)
        )
        {
          context.report({ node, messageId: "transport" });
        }
      },
    };
  },
};

export const jarvixPlugin = {
  meta: { name: "jarvix" },
  rules: {
    "runtime-architecture": runtimeArchitecture,
  },
};
