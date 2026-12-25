import { type Rule, RuleTester } from "eslint";
import typescript from "typescript-eslint";
import { describe, it } from "vitest";
import { jarvixPlugin } from "../jarvix-rules.js";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;
const ruleTester = new RuleTester({ languageOptions: { parser: typescript.parser } });

function rule(name: string): Rule.RuleModule
{
  const found = jarvixPlugin.rules?.[name];
  if (found === undefined || typeof found === "function") throw new Error(`Missing Jarvix rule ${name}`);
  return found;
}

const runtime = "/repository/services/cities-of-world/src";
const options = [{ entities: ["Conversation", "ChannelAccount"] }];

ruleTester.run("runtime-architecture", rule("runtime-architecture"), {
  valid: [
    {
      filename: `${runtime}/application/conversation/execution-state.ts`,
      code:
        "import { z as validator } from \"zod\"; const ExecutionStateSchema = validator.strictObject({ elapsedMilliseconds: validator.number().nonnegative(), attempt: validator.int().nonnegative() });",
    },
    {
      filename: `${runtime}/main.ts`,
      code: "import { start } from \"./application/configurations/runtime-bootstrap.ts\";",
    },
    {
      filename: `${runtime}/domain/services/conversation/admission.ts`,
      code: "import type { Conversation } from \"../../entities/conversation/conversation.ts\";",
    },
    {
      filename: `${runtime}/application/conversation/intake.ts`,
      code: "import { decide } from \"../../domain/services/conversation/decide.ts\";",
    },
    {
      filename: `${runtime}/application/configurations/runtime-application.ts`,
      code:
        "import { z } from \"zod\"; import { PostgresStore } from \"@mastra/pg\"; import { PostgreSqlConversations } from \"../../infrastructure/postgresql/postgresql-conversations.ts\";",
    },
    {
      filename: `${runtime}/infrastructure/cloudflare/clef-model.ts`,
      code:
        "import { Classifier } from \"@mastra/core/classifier\"; export const request = () => fetch(\"https://example.invalid\");",
    },
    {
      filename: `${runtime}/infrastructure/inference/transcription.ts`,
      code:
        "import type { ITranscription } from \"../../application/conversation/transcription-contract.ts\"; export class Transcription implements ITranscription {}",
    },
    {
      filename: `${runtime}/application/conversation/execution-options.ts`,
      code: "export interface ExecutionOptions { readonly timeoutMs: number; }",
    },
    {
      filename: `${runtime}/domain/exceptions/transition-rejected.ts`,
      code: "export class TransitionRejected extends Error {}",
    },
    ...[
      "domain/entities/conversation/conversation-status.ts",
      "domain/entities/conversation/index.ts",
      "domain/repositories/conversation/i-conversation-repository.ts",
      "infrastructure/postgresql/conversation/postgresql-conversations.ts",
      "infrastructure/postgresql/index.ts",
    ].map((file) => ({ filename: `${runtime}/${file}`, code: "export {};" })),
    {
      filename: `${runtime}/domain/entities/conversation/conversation-key.ts`,
      code: "import { z } from \"zod\"; import { createHash } from \"node:crypto\";",
    },
    {
      filename: `${runtime}/domain/entities/channel/channel-account.ts`,
      code:
        "import { z } from \"zod\"; export const ChannelAccountStatusSchema = z.enum([\"ACTIVE\", \"CLOSED\"]); export type ChannelAccountStatus = z.infer<typeof ChannelAccountStatusSchema>; export class ChannelAccount { static readonly schema = z.strictObject({ id: z.uuid() }); constructor(readonly id: string) {} }",
    },
    {
      filename: `${runtime}/domain/entities/conversation/conversation-facts.ts`,
      code:
        "import { z } from \"zod\"; export const ConversationAddressSchema = z.strictObject({ channel: z.string(), value: z.string() }); export type ConversationAddress = z.infer<typeof ConversationAddressSchema>;",
    },
    {
      filename: `${runtime}/domain/repositories/conversation/i-conversation-repository.ts`,
      code:
        "import type { Conversation } from \"../../entities/conversation/conversation.ts\"; export interface IConversationRepository { read(): Promise<Conversation>; }",
    },
    {
      filename: `${runtime}/infrastructure/postgresql/conversation/postgresql-conversations.ts`,
      code:
        "import type { IConversationRepository } from \"../../../domain/repositories/conversation/i-conversation-repository.ts\"; export class PostgreSqlConversations implements IConversationRepository {}",
    },
  ].map((test) => ({ ...test, options })),
  invalid: [
    ...["number", "int"].map((constructor) => ({
      filename: `${runtime}/application/conversation/recovery-state.ts`,
      code:
        `import { z as validator } from "zod"; function schema() { return validator.strictObject({ attempt: validator.${constructor}() }); }`,
      errors: [{ messageId: "schema" }, { messageId: "schema" }],
    })),
    {
      filename: `${runtime}/infrastructure/http/source-value.ts`,
      code: "import { z } from \"zod\"; export function parse() { return z.number(); }",
      errors: [{ messageId: "schema" }],
    },
    ...[
      "helpers.ts",
      "conversation/index.ts",
      "domain/decide.ts",
      "domain/entities/conversation.ts",
      "domain/repositories/i-conversation-repository.ts",
      "domain/values/conversation/conversation-facts.ts",
      "infrastructure/postgresql-conversations.ts",
    ].map((file) => ({
      filename: `${runtime}/${file}`,
      code: "export {};",
      errors: [{ messageId: "placement" }],
    })),
    ...["application/conversation/Intake.ts", "domain/entities/conversation/ConversationStatus.ts"].map((
      file,
    ) => ({
      filename: `${runtime}/${file}`,
      code: "export {};",
      errors: [{ messageId: "fileName" }],
    })),
    {
      filename: `${runtime}/main.ts`,
      code: "import { decide } from \"./domain/services/conversation/decide.ts\";",
      errors: [{ messageId: "dependency" }],
    },
    ...[
      "domain/services/conversation/decide.ts",
      "domain/entities/conversation/conversation-status.ts",
    ].flatMap((file) =>
      [
        "../../../application/conversation/intake.ts",
        "../../../infrastructure/postgresql/client.ts",
        "pg",
        "node:fs/promises",
        "@mastra/core/agent",
      ].map((source) => ({
        filename: `${runtime}/${file}`,
        code: `import { value } from "${source}";`,
        errors: [{ messageId: "dependency" }],
      }))
    ),
    {
      filename: `${runtime}/application/conversation/intake.ts`,
      code: "import { value } from \"../../infrastructure/postgresql/client.ts\";",
      errors: [{ messageId: "dependency" }],
    },
    {
      filename: `${runtime}/infrastructure/http/client.ts`,
      code: "import { value } from \"../../application/conversation/intake.ts\";",
      errors: [{ messageId: "dependency" }],
    },
    {
      filename: `${runtime}/application/conversation/intake.ts`,
      code: "import { value } from \"../../../../persistence/postgresql/support/database-environment.ts\";",
      errors: [{ messageId: "dependency" }],
    },
    ...["zod/v4", "zod/mini"].map((source) => ({
      filename: `${runtime}/application/conversation/intake.ts`,
      code: `import { z } from "${source}";`,
      errors: [{ messageId: "schema" }],
    })),
    ...["uuidv7()", "custom(() => true)", "string()"].map((definition) => ({
      filename: `${runtime}/application/conversation/intake.ts`,
      code:
        `import { z as validator } from "zod"; export const ConversationSchema = validator.strictObject({ field: validator.${definition} });`,
      errors: [{ messageId: "contract" }],
    })),
    {
      filename: `${runtime}/application/conversation/intake.ts`,
      code: "import { string } from \"zod\"; export const CopiedContractSchema = string();",
      errors: [{ messageId: "schema" }],
    },
    ...["@dbos-inc/dbos-sdk", "@langchain/core/messages", "@langchain/langgraph", "@langchain/openai"].map((
      source,
    ) => ({
      filename: `${runtime}/infrastructure/model/client.ts`,
      code: `import { value } from "${source}";`,
      errors: [{ messageId: "retired" }],
    })),
    {
      filename: `${runtime}/domain/services/conversation/decide.ts`,
      code: "export const request = () => fetch(\"https://example.invalid\");",
      errors: [{ messageId: "transport" }],
    },
    {
      filename: `${runtime}/application/conversation/intake.ts`,
      code: "export const request = () => new WebSocket(\"wss://example.invalid\");",
      errors: [{ messageId: "transport" }],
    },
    {
      filename: `${runtime}/domain/entities/conversation/conversation.ts`,
      code: "export const request = () => fetch(\"https://example.invalid\");",
      errors: [{ messageId: "entityContent" }, { messageId: "transport" }],
    },
    ...[
      "export interface SearchRequest { readonly text: string; }",
      "import { z } from \"zod\"; export const SearchRequestSchema = z.strictObject({ text: z.string() });",
      "export * from \"./conversation-facts.ts\";",
      "export class SearchRequest {}",
    ].map((code) => ({
      filename: `${runtime}/domain/entities/conversation/conversation.ts`,
      code,
      errors: [{ messageId: "entityContent" }],
    })),
    {
      filename: `${runtime}/domain/entities/conversation/conversation-facts.ts`,
      code: "export class SourceRecord { constructor(readonly sourceId: string) {} }",
      errors: [{ messageId: "entityContent" }],
    },
    ...[
      "export class Conversation { constructor(readonly id: string) {} }",
      "export interface Conversation { readonly id: string; }",
      "export type ChannelAccount = Pick<Other, 'id'>;",
      "export interface IConversationRepository { read(): Promise<unknown>; }",
      "export class Conversations implements IConversationRepository {}",
    ].map((code) => ({
      filename: `${runtime}/application/conversation/intake.ts`,
      code,
      errors: [{ messageId: "contract" }],
    })),
    {
      filename: `${runtime}/domain/repositories/conversation/conversations.ts`,
      code: "export class Conversations implements IConversationRepository {}",
      errors: [{ messageId: "contract" }],
    },
    {
      filename: `${runtime}/infrastructure/postgresql/store.ts`,
      code: "export type IConversationRepository = Pick<Other, 'read'>;",
      errors: [{ messageId: "contract" }],
    },
  ].map((test) => ({ ...test, options })),
});
