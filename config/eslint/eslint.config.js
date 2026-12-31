import javascript from "@eslint/js";
import { createTypeScriptImportResolver } from "eslint-import-resolver-typescript";
import importPlugin from "eslint-plugin-import-x";
import globals from "globals";
import { fileURLToPath } from "node:url";
import typescript from "typescript-eslint";
import { jarvixPlugin } from "./jarvix-rules.js";

const typescriptFiles = [
  "services/**/*.ts",
  "config/eslint/test/**/*.ts",
];

const schemaConstructors =
  "object|strictObject|looseObject|array|union|discriminatedUnion|record|tuple|enum|literal|string|number|int|boolean|url|iso";

/** Every domain entity of each module; its class lives in domain/entities/<subdomain>/<entity>.ts. */
const entitiesByModule = {
  "cities-of-world": ["Region"],
  providers: ["Provider"],
  reminders: ["Reminder", "ReminderList", "Routine"],
  finances: [],
  coding: [],
  "coding-computer": [],
};

/** Named static definitions: no anonymous object types at use sites, no schemas built at run time. */
const namedDefinitionRules = [
  {
    selector: "TSTypeLiteral:not(TSTypeAliasDeclaration > TSTypeLiteral)",
    message: "Declare a named interface or type alias instead of an anonymous inline object type.",
  },
  {
    selector:
      `:function CallExpression[callee.object.name='z'][callee.property.name=/^(${schemaConstructors})$/]`,
    message: "Declare schemas as named module-level definitions; do not construct them at run time.",
  },
  {
    selector: "CallExpression[callee.property.name='fromJSONSchema']",
    message: "Contract types and schemas cannot be created from runtime JSON Schema or model output.",
  },
];

export default typescript.config(
  {
    ignores: [
      "**/node_services/**",
      "**/dist/**",
      "services/*/src/infrastructure/postgresql/generated/**",
    ],
  },
  {
    files: typescriptFiles,
    extends: [javascript.configs.recommended, ...typescript.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: {
        // Virtual probes let the rejection tests lint forbidden code at real package locations.
        projectService: {
          allowDefaultProject: [
            "services/*/src/rejection-probe.ts",
            "services/*/src/*/*/rejection-probe.ts",
            "services/*/src/*/*/*/rejection-probe.ts",
          ],
          defaultProject: "config/typescript/tsconfig.rejection-probe.json",
          maximumDefaultProjectFileMatchCount_THIS_WILL_SLOW_DOWN_LINTING: 16,
        },
        tsconfigRootDir: fileURLToPath(new URL("../../", import.meta.url)),
      },
      globals: globals.node,
    },
    plugins: { "import-x": importPlugin, jarvix: jarvixPlugin },
    settings: {
      "import-x/resolver-next": [
        createTypeScriptImportResolver({
          project: [
            "services/cities-of-world/tsconfig.json",
            "services/cities-of-world/persistence/postgresql/tsconfig.json",
            "services/providers/tsconfig.json",
            "services/providers/persistence/postgresql/tsconfig.json",
            "services/reminders/tsconfig.json",
            "services/reminders/persistence/postgresql/tsconfig.json",
            "services/finances/tsconfig.json",
            "services/finances/persistence/postgresql/tsconfig.json",
            "services/coding/tsconfig.json",
            "services/coding-computer/tsconfig.json",
            "services/coding/persistence/postgresql/tsconfig.json",
          ],
          noWarnOnMultipleProjects: true,
        }),
      ],
    },
    rules: {
      "@typescript-eslint/consistent-type-assertions": ["error", { assertionStyle: "never" }],
      "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports" }],
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: false }],
      "@typescript-eslint/switch-exhaustiveness-check": ["error", {
        considerDefaultExhaustiveForUnions: true,
      }],
      "@typescript-eslint/no-confusing-void-expression": ["error", { ignoreArrowShorthand: true }],
      "@typescript-eslint/no-unused-vars": ["error", { ignoreRestSiblings: true }],
      "no-restricted-syntax": ["error", ...namedDefinitionRules],
      "import-x/no-cycle": "error",
    },
  },
  ...Object.entries(entitiesByModule).map(([name, entities]) => ({
    files: [`services/${name}/src/**/*.ts`],
    rules: { "jarvix/runtime-architecture": ["error", { entities }] },
  })),
);
