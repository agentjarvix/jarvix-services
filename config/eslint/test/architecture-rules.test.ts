import { ESLint } from "eslint";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
const eslint = new ESLint({
  cwd: repositoryRoot,
  overrideConfigFile: `${repositoryRoot}config/eslint/eslint.config.js`,
});

interface RejectionCase
{
  readonly description: string;
  readonly filePath: string;
  readonly code: string;
  readonly ruleId: string;
}

const applicationProbe = "services/cities-of-world/src/application/messages/rejection-probe.ts";
const entityProbe = "services/cities-of-world/src/domain/entities/conversation/rejection-probe.ts";
const serviceProbe = "services/cities-of-world/src/domain/services/conversation/rejection-probe.ts";
const rejections: readonly RejectionCase[] = [
  {
    description: "a numeric execution schema constructed inside a function through an aliased import",
    filePath: applicationProbe,
    code:
      "import { z as validator } from \"zod\"; export function make() { return validator.strictObject({ attempt: validator.int() }); }",
    ruleId: "jarvix/runtime-architecture",
  },
  {
    description: "an inline object type",
    filePath: entityProbe,
    code: "export function probe(value: { name: string }): string { return value.name; }",
    ruleId: "no-restricted-syntax",
  },
  {
    description: "a type assertion",
    filePath: entityProbe,
    code: "export const probe = (value: unknown): string => value as string;",
    ruleId: "@typescript-eslint/consistent-type-assertions",
  },
  {
    description: "domain depending on persistence",
    filePath: serviceProbe,
    code: "export { Client } from \"pg\";",
    ruleId: "jarvix/runtime-architecture",
  },
  {
    description: "an entity without a subdomain",
    filePath: "services/cities-of-world/src/domain/entities/rejection-probe.ts",
    code: "export const probe = 1;",
    ruleId: "jarvix/runtime-architecture",
  },
  {
    description: "a repository without a subdomain",
    filePath: "services/cities-of-world/src/domain/repositories/rejection-probe.ts",
    code: "export const probe = 1;",
    ruleId: "jarvix/runtime-architecture",
  },
  {
    description: "a repository contract hidden in application",
    filePath: applicationProbe,
    code: "export interface IConversationRepository { read(): Promise<unknown>; }",
    ruleId: "jarvix/runtime-architecture",
  },
  {
    description: "an entity importing persistence",
    filePath: entityProbe,
    code: "export { conversations } from \"../../../infrastructure/postgresql/index.ts\";",
    ruleId: "jarvix/runtime-architecture",
  },
  {
    description: "a domain network call",
    filePath: entityProbe,
    code: "export const probe = () => fetch(\"https://example.invalid\");",
    ruleId: "jarvix/runtime-architecture",
  },
  {
    description: "a class that is not an approved entity in an entity directory",
    filePath: entityProbe,
    code: "export class SourceRecord { constructor(readonly sourceId: string) {} }",
    ruleId: "jarvix/runtime-architecture",
  },
  {
    description: "a retired framework in runtime infrastructure",
    filePath: "services/cities-of-world/src/infrastructure/langgraph/rejection-probe.ts",
    code: "export { StateGraph } from \"@langchain/langgraph\";",
    ruleId: "jarvix/runtime-architecture",
  },
];

describe("configured architecture and TypeScript enforcement", () =>
{
  it.each(rejections)("rejects $description through its actual rule", async ({ filePath, code, ruleId }) =>
  {
    const [result] = await eslint.lintText(code, { filePath: `${repositoryRoot}${filePath}` });
    expect(result).toBeDefined();
    expect(result?.fatalErrorCount).toBe(0);
    expect(result?.messages.map((message) => message.ruleId)).toContain(ruleId);
  });

  it.each([
    [
      entityProbe,
      "import { z } from \"zod\"; export const ConversationStatusSchema = z.enum([\"OPEN\", \"CLOSED\"]); export type ConversationStatus = z.infer<typeof ConversationStatusSchema>;",
    ],
    [
      "services/cities-of-world/src/domain/repositories/conversation/rejection-probe.ts",
      "export interface IConversationRepository { read(): Promise<unknown>; }",
    ],
    [
      "services/cities-of-world/src/infrastructure/postgresql/rejection-probe.ts",
      "export class ConversationRepository { read(): number { return 1; } }",
    ],
    [
      "services/cities-of-world/src/application/configurations/rejection-probe.ts",
      "export { z } from \"zod\";",
    ],
    [
      "services/cities-of-world/src/infrastructure/http/rejection-probe.ts",
      "export const probe = () => fetch(\"https://example.invalid\");",
    ],
  ])("accepts an approved boundary at %s", async (filePath, code) =>
  {
    const [result] = await eslint.lintText(code, { filePath: `${repositoryRoot}${filePath}` });
    expect(result?.messages).toEqual([]);
  });

  it.each(["zod/v4", "zod/mini"])("rejects the alternate schema import %s", async (source) =>
  {
    const [result] = await eslint.lintText(`export * from "${source}";`, {
      filePath: `${repositoryRoot}${applicationProbe}`,
    });
    expect(result?.fatalErrorCount).toBe(0);
    expect(result?.messages.map((message) => message.ruleId)).toContain("jarvix/runtime-architecture");
  });
});
