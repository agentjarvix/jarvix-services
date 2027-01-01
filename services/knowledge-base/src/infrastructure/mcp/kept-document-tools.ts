import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type {
  IKnowledgeRepository,
  KeepResult,
  KnowledgeScope,
} from "../../domain/repositories/i-knowledge-repository.ts";
import { problemCodeOf, problemCodes } from "../../domain/services/problem-reasons.ts";
import { isFileAddress } from "../../domain/services/site-addresses.ts";
import { isFromUploadHost } from "../web/upload-fetch.ts";
import type { KeptOwners } from "./kept-owners.ts";
import { LanguageSchema, UploadedFileShape, WebAddressSchema } from "./source-schemas.ts";
import { type ResultLog, sized } from "./tool-result-size.ts";

export interface KeptDocumentDependencies
{
  readonly knowledge: IKnowledgeRepository;
  readonly log: ResultLog;
  /** The one host a file that was sent may be downloaded from; null when no uploads are set up. */
  readonly uploadHost: string | null;
}

/** For whom the tools act, as the call's headers say: never as its input does. */
export interface KeptDocumentCaller
{
  readonly owners: KeptOwners | null;
  readonly agentId?: string;
}

const MostSchema = z.int().min(1).max(10_000).describe(
  "The most that one person, or one group, keeps at a time.",
);
const KeepDocumentInputSchema = z.strictObject({ ...UploadedFileShape, most: MostSchema });
const KeepLinkInputSchema = z.strictObject({
  address: WebAddressSchema.describe("The one page, or file, that is read. Nothing that it links to is."),
  language: LanguageSchema,
  most: MostSchema,
});
const KeepOutputSchema = z.strictObject({
  status: z.enum(["KEPT", "THERE", "FULL"]).describe(
    "KEPT: it is read as soon as it can be, and answers then. THERE: one with that name or address is kept already, and nothing changed. FULL: the limit was reached, and nothing was kept.",
  ),
  sourceId: z.string().optional().describe("Left out when the status is FULL."),
});
const NoInputSchema = z.strictObject({});
const ListKeptOutputSchema = z.strictObject({
  kept: z.array(z.strictObject({
    sourceId: z.string(),
    kind: z.enum(["SITE", "FILE"]),
    address: z.string().describe("The name of a file that was sent, or where it is on the web."),
    title: z.string().nullable(),
    keptAt: z.string(),
    state: z.enum(["READING", "ANSWERS", "NOT_READ"]),
    problem: z.enum(problemCodes).nullable(),
    reason: z.string().nullable(),
  })),
});
const ForgetKeptInputSchema = z.strictObject({ sourceId: z.uuid() });
const ForgetKeptOutputSchema = z.strictObject({
  done: z.boolean().describe("False when this person, or this group, keeps no such thing."),
});

function answerOf(result: KeepResult): z.infer<typeof KeepOutputSchema>
{
  return result.status === "FULL" ? { status: "FULL" } : { status: result.status, sourceId: result.sourceId };
}

/**
 * What a person, or a group, asked an agent to keep: a document or a link that answers them alone. They are on the
 * platform's path because the Runtime calls them, for whoever the conversation is with, and never the model itself.
 */
export function registerKeptDocumentTools(
  server: McpServer,
  customer: KnowledgeScope,
  { agentId, owners }: KeptDocumentCaller,
  { knowledge, log, uploadHost }: KeptDocumentDependencies,
): void
{
  const named = (): KeptOwners =>
  {
    if (owners === null) throw new Error("The call must name the person or the group");
    return owners;
  };
  // Only whoever keeps: in a person's conversation, what their groups keep is not theirs to change.
  const scopeOf = (keeper: string): KnowledgeScope => ({ ...customer, owners: [keeper] });
  const ofAgent = (): string =>
  {
    if (agentId === undefined) throw new Error("The call must name the agent");
    return agentId;
  };

  server.registerTool("keep_document", {
    description:
      "Keep a file that was sent in a conversation, for the person or the group that the call names and for nobody else. The link is for one download, and is not kept after it.",
    inputSchema: KeepDocumentInputSchema,
    outputSchema: KeepOutputSchema,
  }, (input) =>
    sized(log, "keep_document", async () =>
    {
      const { keeper } = named();
      if (uploadHost === null) throw new Error("Uploads are not set up in this service");
      if (!isFromUploadHost(input.url, uploadHost))
      {
        throw new Error("The link is not from the place files are sent to");
      }
      return answerOf(
        await knowledge.keep(scopeOf(keeper), {
          ownerId: keeper,
          agentId: ofAgent(),
          kind: "FILE",
          address: input.name,
          language: input.language,
          uploadLink: input.url,
          most: input.most,
        }),
      );
    }));

  server.registerTool("keep_link", {
    description:
      "Keep one page, or one file, of the web for the person or the group that the call names and for nobody else. It is read once: no other page that it links to, and not again later.",
    inputSchema: KeepLinkInputSchema,
    outputSchema: KeepOutputSchema,
  }, (input) =>
    sized(log, "keep_link", async () =>
    {
      const { keeper } = named();
      return answerOf(
        await knowledge.keep(scopeOf(keeper), {
          ownerId: keeper,
          agentId: ofAgent(),
          kind: isFileAddress(input.address) ? "FILE" : "SITE",
          address: input.address,
          language: input.language,
          most: input.most,
        }),
      );
    }));

  server.registerTool("list_kept", {
    description:
      "What the person or the group that the call names keeps, the oldest first, and whether each one answers yet.",
    inputSchema: NoInputSchema,
    outputSchema: ListKeptOutputSchema,
    annotations: { readOnlyHint: true },
  }, () =>
    sized(log, "list_kept", async () =>
    {
      const { keeper } = named();
      const kept = await knowledge.listKept(scopeOf(keeper), keeper);
      return {
        kept: kept.map(({ id, ...thing }) => ({
          sourceId: id,
          ...thing,
          problem: thing.reason === null ? null : problemCodeOf(thing.reason),
        })),
      };
    }));

  server.registerTool("forget_kept", {
    description:
      "Erase for good something that the person or the group that the call names keeps, with all that it said. Nobody else's is touched.",
    inputSchema: ForgetKeptInputSchema,
    outputSchema: ForgetKeptOutputSchema,
  }, (input) =>
    sized(log, "forget_kept", async () =>
    {
      const { keeper } = named();
      return { done: await knowledge.forgetKept(scopeOf(keeper), keeper, input.sourceId) };
    }));
}
