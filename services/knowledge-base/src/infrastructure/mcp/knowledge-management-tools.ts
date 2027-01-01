import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { sourceLanguages } from "../../domain/entities/passage.ts";
import {
  type IKnowledgeRepository,
  type KnowledgeScope,
  pageDecisions,
  pageStates,
  unansweredKinds,
  type UnansweredToRecord,
} from "../../domain/repositories/i-knowledge-repository.ts";
import { ExternalIdSchema } from "../../domain/services/external-id.ts";
import { problemCodeOf, problemCodes } from "../../domain/services/problem-reasons.ts";
import { pageAddress } from "../../domain/services/site-addresses.ts";
import { spreadsheetContentType, wordContentType } from "../office/office-file.ts";
import { sitePage } from "../web/site-page.ts";
import { isFromUploadHost } from "../web/upload-fetch.ts";
import { ReplacedPassageSchema } from "./knowledge-tools.ts";
import { type ResultLog, sized } from "./tool-result-size.ts";

/** What the management tools need besides the caller: the store and where results are logged. */
export interface KnowledgeManagementDependencies
{
  readonly knowledge: IKnowledgeRepository;
  readonly log: ResultLog;
  /** The one host a file the person sent may be downloaded from; null when no uploads are set up. */
  readonly uploadHost: string | null;
}

const LanguageSchema = z.enum(sourceLanguages).describe(
  "The language the source is written in: the search by words depends on it. simple for any other.",
);

/** The agents a source answers for. Without it, every agent of the tenant, now and later; a list names only those. */
const AgentIdsSchema = z.array(ExternalIdSchema).min(1).describe(
  "The agents of the tenant the source answers for, by their ids. Leave it out for every agent, which includes the ones created later.",
);

/** The same for a site, which may be left with no agent and turned on again. */
const SiteAgentIdsSchema = z.array(ExternalIdSchema).nullable();
const ExceptAgentIdsSchema = z.array(ExternalIdSchema).describe(
  "With agentIds null, and only then: the agents that do not find the source. An agent created later finds it.",
);
const exceptWithoutAll =
  "exceptAgentIds is only for agentIds null: a list already leaves out whoever is not in it";

/** What a person may send: a PDF, a Word file, a spreadsheet, a photo of a page, or an audio, which arrives as the text of what was said in it. */
export const uploadContentTypes = [
  "application/pdf",
  wordContentType,
  spreadsheetContentType,
  "image/jpeg",
  "image/png",
  "text/plain",
] as const;

/** A source is read from its address, so only an address of a site or file on the web is taken. */
const WebAddressSchema = z.url({ protocol: /^https?$/u, hostname: z.regexes.domain }).max(2000);
/** What the platform says of a file the person sent: where to download it, and what it is called and is. */
const AddUploadInputSchema = z.strictObject({
  url: z.url({ protocol: /^https?$/u, hostname: z.regexes.domain }).max(2000).describe(
    "The link the file is downloaded from, once. It is valid for a day.",
  ),
  name: z.string().trim().min(1).max(200).describe(
    "The file's name, as the person knows it: it is how the file is shown.",
  ),
  contentType: z.enum(uploadContentTypes).describe(
    "text/plain is what was said in an audio, written down by the platform: the storage has to give it as text/plain too.",
  ),
  language: LanguageSchema,
  replacesSourceId: z.uuid().optional().describe(
    "The file sent before whose place this one takes. It keeps its name and the agents it answers for, answers until the new one is read, and goes on answering when the new one cannot be read.",
  ),
  agentIds: AgentIdsSchema.optional(),
});
const NoteTextSchema = z.string().trim().min(1).max(8000);
const IntervalSecondsSchema = z.int().min(60).max(31_536_000);

const NoInputSchema = z.strictObject({});
const EraseGroupInputSchema = z.strictObject({
  groupId: z.string().min(1).max(200).describe("The group that was erased."),
});
const SourceIdInputSchema = z.strictObject({ sourceId: z.uuid() });
const EraseSourceInputSchema = z.strictObject({
  sourceId: z.uuid(),
  keepCorrections: z.boolean().optional().describe(
    "True keeps the notes that correct the source. Absent or false erases them with it.",
  ),
});
const DoneOutputSchema = z.strictObject({ done: z.boolean() });
const SourceIdOutputSchema = z.strictObject({ sourceId: z.string() });
const AddUploadOutputSchema = z.strictObject({
  sourceId: z.string(),
  added: z.boolean().describe(
    "False when the file was not taken: sourceId is a file of that name that is there already, or, with replacesSourceId, there is no such file.",
  ),
});
const ErasedOutputSchema = z.strictObject({ erased: z.int() });

const ReplacesInputSchema = z.strictObject({
  key: z.string().min(1).max(600),
  version: z.int().min(1),
}).describe(
  "The passage that the note corrects, by its key and the version the owner read, which may not be the one in force any more. The note then comes with that passage and holds for what it says.",
);

const AddNoteInputSchema = z.strictObject({
  text: NoteTextSchema,
  language: LanguageSchema,
  saidById: z.string().min(1).max(200).optional().describe(
    "The person who said it, as the platform knows them. Erasing the person keeps the note as a fact of the business, with no author.",
  ),
  replaces: ReplacesInputSchema.optional(),
  agentIds: AgentIdsSchema.optional().describe(
    "The agents the note answers for. Not given with replaces: a note that corrects a passage answers for the agents of the source it corrects.",
  ),
}).check((context) =>
{
  if (context.value.replaces === undefined || context.value.agentIds === undefined) return;
  context.issues.push({
    code: "custom",
    message:
      "A note that corrects a passage answers for the agents of the source it corrects, so it takes none of its own",
    input: context.value,
    path: ["agentIds"],
  });
});

const AddSourceInputSchema = z.strictObject({
  kind: z.enum(["SITE", "FILE"]),
  address: WebAddressSchema,
  language: LanguageSchema,
  checkIntervalSeconds: IntervalSecondsSchema.optional().describe("One day when not given."),
  agentIds: SiteAgentIdsSchema.optional().describe(
    "The agents of the tenant the source answers for, by their ids. Null, or left out, for every agent, which includes the ones created later. An empty list is only for a siteId: no agent finds the site until it is given one.",
  ),
  exceptAgentIds: ExceptAgentIdsSchema.optional(),
  teamOnly: z.boolean().optional().describe(
    "Only for a siteId: whether only the team finds the site, with the notes that correct it. Left out, a new site is for everybody and one that is there keeps its own.",
  ),
  siteId: z.uuid().optional().describe(
    "For a site that the platform reads itself: the platform's id of it, which the source takes. Its pages come only by keep_site_page, and it is never checked here.",
  ),
  hasSignIn: z.boolean().optional().describe(
    "With siteId, and only then: whether the site is behind a sign-in, so that its pages wait for a person to confirm them.",
  ),
}).check((context) =>
{
  const { siteId, hasSignIn, kind, checkIntervalSeconds, agentIds, exceptAgentIds, teamOnly } = context.value;
  if (siteId === undefined && teamOnly !== undefined)
  {
    context.issues.push({
      code: "custom",
      message: "teamOnly is only for a site with a siteId",
      input: context.value,
      path: ["teamOnly"],
    });
  }
  if (siteId === undefined && (agentIds?.length === 0 || exceptAgentIds !== undefined))
  {
    context.issues.push({
      code: "custom",
      message: "An empty agentIds and exceptAgentIds are only for a site with a siteId",
      input: context.value,
      path: [exceptAgentIds === undefined ? "agentIds" : "exceptAgentIds"],
    });
  }
  if (exceptAgentIds !== undefined && exceptAgentIds.length > 0 && agentIds !== null)
  {
    context.issues.push({
      code: "custom",
      message: exceptWithoutAll,
      input: context.value,
      path: ["exceptAgentIds"],
    });
  }
  if (siteId === undefined && hasSignIn === undefined) return;
  if (
    siteId !== undefined && hasSignIn !== undefined && kind === "SITE" && checkIntervalSeconds === undefined
  ) return;
  context.issues.push({
    code: "custom",
    message: "siteId and hasSignIn come together, for a SITE, and with no checkIntervalSeconds",
    input: context.value,
    path: ["siteId"],
  });
});

const KeepSitePageInputSchema = z.strictObject({
  siteId: z.uuid(),
  url: WebAddressSchema.describe(
    "The page's own address: the same one is the same page, read again. Nothing of it that is a session or a secret is kept.",
  ),
  html: z.string().min(1).describe(
    "The page as the browser drew it. Only the text that a person reads is taken out of it and kept.",
  ),
  useNow: z.boolean().describe(
    "The owner's guidance says that the page may be used right away. Changes nothing for a site with no sign-in, whose pages always are.",
  ),
  guidanceDigest: z.string().regex(/^[0-9a-f]{64}$/u).optional().describe(
    "With useNow: the SHA-256 of that guidance, in lower-case hexadecimal.",
  ),
}).check((context) =>
{
  if (context.value.useNow === (context.value.guidanceDigest !== undefined)) return;
  context.issues.push({
    code: "custom",
    message: "useNow comes with the digest of the guidance that allows it, and the digest only with useNow",
    input: context.value,
    path: ["guidanceDigest"],
  });
});
const KeepSitePageOutputSchema = z.strictObject({
  versionId: z.string().optional().describe("Left out when the state is EMPTY."),
  state: z.enum([...pageStates, "EMPTY"]).describe(
    "ANSWERS: it is used from now on. WAITS: a person has to confirm it. REFUSED: a person refused this same text before, so it is not used and nobody is asked again. EMPTY: nothing could be read on it, so nothing changed, and it is in list_source_problems until it is read well.",
  ),
  changed: z.boolean().describe("False when the same text was kept already."),
});

const ForgetSitePageInputSchema = z.strictObject({ siteId: z.uuid(), url: WebAddressSchema });

const ListWaitingPagesInputSchema = z.strictObject({ siteId: z.uuid() });
const ListWaitingPagesOutputSchema = z.strictObject({
  pages: z.array(z.strictObject({
    versionId: z.string(),
    address: z.string(),
    title: z.string().nullable(),
    text: z.string().describe("All that the page says now."),
    readAt: z.string(),
    confirmedText: z.string().nullable().describe(
      "All that is used meanwhile, from the reading confirmed before; null when there is none.",
    ),
  })),
});

const DecidePagesInputSchema = z.strictObject({
  versionIds: z.array(z.uuid()).min(1).max(500),
  decision: z.enum(pageDecisions),
  decidedBy: z.string().min(1).max(200).describe("The person who decided, as the platform knows them."),
});
const DecidePagesOutputSchema = z.strictObject({
  pages: z.array(z.strictObject({
    versionId: z.string(),
    superseded: z.boolean().describe(
      "True when the page no longer waited, as when it was read again with another text: nothing changed.",
    ),
  })),
});
const SetSourceAgentsInputSchema = z.strictObject({
  sourceId: z.uuid(),
  agentIds: SiteAgentIdsSchema.describe(
    "The agents the source answers for, or null for every agent, which includes the ones created later. An empty list is only for a site: no agent finds it until it is given one.",
  ),
  exceptAgentIds: ExceptAgentIdsSchema.default([]),
  teamOnly: z.boolean().optional().describe(
    "Whether only the team finds the source, with the notes that correct it. Left out, it stays as it is.",
  ),
}).check((context) =>
{
  if (context.value.exceptAgentIds.length === 0 || context.value.agentIds === null) return;
  context.issues.push({
    code: "custom",
    message: exceptWithoutAll,
    input: context.value,
    path: ["exceptAgentIds"],
  });
});

const CorrectNoteInputSchema = z.strictObject({
  sourceId: z.uuid(),
  text: NoteTextSchema,
  replaces: ReplacesInputSchema.optional(),
});
const SetIntervalInputSchema = z.strictObject({ sourceId: z.uuid(), seconds: IntervalSecondsSchema });

const RoundProgressSchema = z.strictObject({
  read: z.int().describe("The addresses of the site read so far in this round."),
  found: z.int().describe("The addresses found so far in this round: it grows while the site is read."),
});

const LeftOutSchema = z.strictObject({
  code: z.enum(["GROUP_LEFT", "ROUND_FULL"]).describe(
    "GROUP_LEFT: a kind of page the site was read without any more. ROUND_FULL: the site has more addresses than one round holds.",
  ),
  address: z.string().nullable().describe(
    "For GROUP_LEFT, the kind of page (its origin and path, an all-digit part as *, and the names of its query); null for ROUND_FULL.",
  ),
});

const SourceSummarySchema = z.strictObject({
  id: z.string(),
  kind: z.enum(["SITE", "FILE", "NOTE"]),
  address: z.string(),
  language: z.enum(sourceLanguages),
  contentType: z.string().nullable().describe(
    "What the file that answers now is; text/plain is what was said in an audio. Null until it is read, and for a site or a note.",
  ),
  createdAt: z.string().describe("When it was added, in UTC."),
  checkIntervalSeconds: z.int(),
  nextCheckAt: z.string().nullable(),
  lastCheckedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  removed: z.boolean(),
  waits: z.boolean().describe(
    "A file that was sent, or the one that takes its place, is still to be read. With hasText, the old one answers meanwhile.",
  ),
  hasText: z.boolean().describe("Something of it answers now."),
  scanned: z.boolean().describe(
    "Some of what it says now was read from a photo, a scanned page or an audio, and may have mistakes.",
  ),
  text: z.string().nullable().describe("What a note in force says; null for anything else."),
  replaces: ReplacedPassageSchema.nullable().describe(
    "For a note of the owner that corrects a passage: which one, and how it is now. Null for anything else.",
  ),
  agentIds: z.array(z.string()).nullable().describe(
    "The agents the source answers for; null says every agent, and an empty list none for now.",
  ),
  exceptAgentIds: z.array(z.string()).describe("With agentIds null, the agents that do not find the source."),
  teamOnly: z.boolean().describe("Only the team finds the source: a customer does not."),
  round: RoundProgressSchema.nullable().describe(
    "A site that is being read over several checks: how far it has come. Null when no reading of it is half done.",
  ),
  leftOut: z.array(LeftOutSchema).describe(
    "What the reading of a site left out, though the site was read: empty for anything that is not a site, and for a site read whole.",
  ),
});
const ListSourcesOutputSchema = z.strictObject({ sources: z.array(SourceSummarySchema) });

const ProblemSchema = z.strictObject({
  id: z.string(),
  sourceId: z.string(),
  address: z.string(),
  reason: z.string(),
  code: z.enum(problemCodes).describe(
    "The reason in a word, for a text of the platform's own: it was not reached or is not something that is read, no text came out of it, it is larger than what is read, or anything else.",
  ),
  createdAt: z.string(),
});
const ListProblemsOutputSchema = z.strictObject({ problems: z.array(ProblemSchema) });

const SeenPassageSchema = z.strictObject({ key: z.string().min(1).max(600), version: z.int().min(1) });

const UnansweredSchema = z.strictObject({
  id: z.string(),
  question: z.string(),
  sourceHint: z.string().nullable(),
  kind: z.enum(unansweredKinds),
  disagreeing: z.array(SeenPassageSchema).describe("The two passages that disagreed, for a disagreement."),
  createdAt: z.string(),
});
const ListUnansweredInputSchema = z.strictObject({ limit: z.int().min(1).max(200).optional() });
const ListUnansweredOutputSchema = z.strictObject({ questions: z.array(UnansweredSchema) });
const RecordUnansweredInputSchema = z.strictObject({
  question: z.string().trim().min(1).max(2000),
  sourceHint: z.string().max(500).optional(),
  askedById: z.string().min(1).max(200).optional().describe(
    "Who asked, as the platform knows them, so erasing the person erases the question. Runtime gives it, never the model; it is not shown to the customer.",
  ),
  messageId: z.string().min(1).max(200).optional().describe(
    "The person's message that asked it: telling the same message again changes nothing.",
  ),
  kind: z.enum(unansweredKinds).optional().describe("NOT_FOUND when not given."),
  passages: z.array(SeenPassageSchema).max(2).optional().describe(
    "For a DISAGREEMENT, exactly the two passages that disagree, by key and version; for nothing else.",
  ),
}).check((context) =>
{
  const { kind = "NOT_FOUND", passages = [] } = context.value;
  if ((kind === "DISAGREEMENT") === (passages.length === 2)) return;
  context.issues.push({
    code: "custom",
    message: "A DISAGREEMENT names exactly two passages, and any other kind none",
    input: context.value,
    path: ["passages"],
  });
});

const UsedPassageSchema = z.strictObject({ key: z.string().min(1).max(600), version: z.int().min(1) });
const RecordUseInputSchema = z.strictObject({
  turnRef: z.string().min(1).max(200),
  passages: z.array(UsedPassageSchema).max(50),
});
const RecordUseOutputSchema = z.strictObject({ recorded: z.int() });

const ErasePersonInputSchema = z.strictObject({ personId: z.string().min(1).max(200) });

/** What a turn told about a question no document answered, as the store takes it. */
function unansweredOf(input: z.infer<typeof RecordUnansweredInputSchema>): UnansweredToRecord
{
  const [first, second] = input.passages ?? [];
  return {
    question: input.question,
    kind: input.kind ?? "NOT_FOUND",
    ...(input.sourceHint === undefined ? {} : { sourceHint: input.sourceHint }),
    ...(input.askedById === undefined ? {} : { askedById: input.askedById }),
    ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
    ...(first === undefined || second === undefined ? {} : { disagreeing: [first, second] }),
  };
}

/**
 * The tools of the platform's own path, for the Console and for Runtime and never for the model: they change what the
 * customer gave, and they say what happened in a turn. All of them act for the tenant the call names.
 */
export function registerKnowledgeManagementTools(
  server: McpServer,
  scope: KnowledgeScope,
  { knowledge, log, uploadHost }: KnowledgeManagementDependencies,
  erasedAgentId?: string,
): void
{
  server.registerTool("add_source", {
    description:
      "Add a site or a file, by its address, for the Knowledge Base to read and keep up to date. It is read at its next check, which is now. One that is there already is given back as it is, with the agents it has, and one that was removed comes back with the agents given now and answers once it is read again. Without agentIds it answers for every agent. With siteId and hasSignIn, it is a site that the platform reads: it is not read here, and calling again for the same siteId changes the address, the language, hasSignIn and, when agentIds or teamOnly is given, its agents or its team-only choice; with an address of another origin, the pages of the old one stop answering. With the id of a site that is read here as siteId, the platform takes it over: it is not read here any more, and what it says, its corrections and its agents stay. It is refused when another source in use has the address.",
    inputSchema: AddSourceInputSchema,
    outputSchema: SourceIdOutputSchema,
  }, (input) =>
    sized(log, "add_source", async () =>
    {
      const { address, language, siteId, hasSignIn } = input;
      if (siteId !== undefined && hasSignIn !== undefined)
      {
        await knowledge.keepSite(scope, {
          siteId,
          address,
          language,
          hasSignIn,
          ...(input.agentIds === undefined ? {} : { agentIds: input.agentIds }),
          ...(input.exceptAgentIds === undefined ? {} : { exceptAgentIds: input.exceptAgentIds }),
          ...(input.teamOnly === undefined ? {} : { teamOnly: input.teamOnly }),
        });
        return { sourceId: siteId };
      }
      return {
        sourceId: await knowledge.addSource(scope, {
          kind: input.kind,
          address,
          language,
          ...(input.checkIntervalSeconds === undefined
            ? {}
            : { checkIntervalSeconds: input.checkIntervalSeconds }),
          ...(input.agentIds === undefined || input.agentIds === null ? {} : { agentIds: input.agentIds }),
        }),
      };
    }));

  server.registerTool("keep_site_page", {
    description:
      "Keep what the platform read on a page of a site that add_source got with a siteId. It answers at once when the site has no sign-in or with useNow, and otherwise waits for a person, while the reading confirmed before goes on answering. A newer reading takes the place of the one that waits. Refused for a site that is not there or was removed.",
    inputSchema: KeepSitePageInputSchema,
    outputSchema: KeepSitePageOutputSchema,
  }, (input) =>
    sized(log, "keep_site_page", async () =>
    {
      const { siteId } = input;
      const digest = input.guidanceDigest ?? null;
      const { address, footer, page, problem } = sitePage(input, {
        siteId,
        ...await knowledge.readSite(scope, siteId),
      });
      if (footer !== null) await knowledge.keepSitePage(scope, siteId, footer, digest);
      if (page !== null) return { ...await knowledge.keepSitePage(scope, siteId, page, digest) };
      await knowledge.recordSiteProblem(scope, siteId, address, problem);
      return { state: "EMPTY", changed: false };
    }));

  server.registerTool("forget_site_page", {
    description:
      "Say that a page is not on the site any more, by the address it was kept with: it stops answering, and nobody is asked about it. For a page that answers 404 or 410, and for no other failure. done is false when no such page was there.",
    inputSchema: ForgetSitePageInputSchema,
    outputSchema: DoneOutputSchema,
  }, (input) =>
    sized(log, "forget_site_page", async () => ({
      done: await knowledge.forgetSitePage(scope, input.siteId, pageAddress(input.url) ?? input.url),
    })));

  server.registerTool("list_waiting_pages", {
    description: "The pages of a site that wait for a person to confirm or refuse them, the oldest first.",
    inputSchema: ListWaitingPagesInputSchema,
    outputSchema: ListWaitingPagesOutputSchema,
    annotations: { readOnlyHint: true },
  }, (input) =>
    sized(log, "list_waiting_pages", async () => ({
      pages: [...await knowledge.listWaiting(scope, input.siteId)],
    })));

  server.registerTool("decide_pages", {
    description:
      "Say what a person decided about pages that wait. CONFIRMED: each one is used from now on, in place of the reading before. REFUSED: it is never used, the reading before goes on, and the person is asked again only when the page changes. Asking the same again changes nothing.",
    inputSchema: DecidePagesInputSchema,
    outputSchema: DecidePagesOutputSchema,
  }, (input) =>
    sized(log, "decide_pages", async () => ({
      pages: [...await knowledge.decideVersions(scope, input.versionIds, input.decision, input.decidedBy)],
    })));

  server.registerTool("add_upload", {
    description:
      "Keep a file the person sent, a PDF, a Word file, a spreadsheet, a photo of a page or what was said in an audio, as a source. The platform gives a link to download it from, once, and the file is read from there as soon as a check can take it. The link is not kept after that. A name that is in use is not taken again: replacesSourceId puts the file in the place of the one there.",
    inputSchema: AddUploadInputSchema,
    outputSchema: AddUploadOutputSchema,
  }, (input) =>
    sized(log, "add_upload", async () =>
    {
      if (uploadHost === null) throw new Error("Uploads are not set up in this service");
      if (!isFromUploadHost(input.url, uploadHost))
      {
        throw new Error("The link is not from the place files are sent to");
      }
      const { added, sourceId } = await knowledge.addUpload(scope, {
        name: input.name,
        link: input.url,
        language: input.language,
        ...(input.replacesSourceId === undefined ? {} : { replacesSourceId: input.replacesSourceId }),
        ...(input.agentIds === undefined ? {} : { agentIds: input.agentIds }),
      });
      return { sourceId, added };
    }));

  server.registerTool("add_note", {
    description:
      "Keep a short note the team taught, a fact and not a rule, as a source of its own. It answers at once. A note is corrected or removed like any other source. With replaces, it corrects what a passage says and answers for the agents of the source that passage is in: refused when the passage was never in that version.",
    inputSchema: AddNoteInputSchema,
    outputSchema: SourceIdOutputSchema,
  }, (input) =>
    sized(log, "add_note", async () => ({
      sourceId: await knowledge.addNote(scope, {
        text: input.text,
        language: input.language,
        ...(input.saidById === undefined ? {} : { saidById: input.saidById }),
        ...(input.replaces === undefined ? {} : { replaces: input.replaces }),
        ...(input.agentIds === undefined ? {} : { agentIds: input.agentIds }),
      }),
    })));

  server.registerTool(
    "correct_note",
    {
      description:
        "Replace the text of a note with a new version. The old one is kept and no longer answers. With replaces, the note corrects that passage from now on, and the same text makes no new version; without it, what the note corrects stays.",
      inputSchema: CorrectNoteInputSchema,
      outputSchema: DoneOutputSchema,
    },
    (input) =>
      sized(log, "correct_note", async () => ({
        done: await knowledge.correctNote(scope, input.sourceId, input.text, input.replaces),
      })),
  );

  server.registerTool("list_sources", {
    description: "The sources of the tenant, with when each was last checked and the error it gave, if any.",
    inputSchema: NoInputSchema,
    outputSchema: ListSourcesOutputSchema,
    annotations: { readOnlyHint: true },
  }, () => sized(log, "list_sources", async () => ({ sources: [...await knowledge.listSources(scope)] })));

  server.registerTool("set_source_agents", {
    description:
      "Change the agents a source answers for: a list names only those, null says every agent but exceptAgentIds. An agent left out no longer finds the source nor the notes that correct it, at once, and finds them again when it is given back. With teamOnly, only the team finds the source and those notes, and a customer does not; left out, that stays as it is. The source is not read again and nothing is lost.",
    inputSchema: SetSourceAgentsInputSchema,
    outputSchema: DoneOutputSchema,
  }, (input) =>
    sized(log, "set_source_agents", async () => ({
      done: await knowledge.setSourceAgents(
        scope,
        input.sourceId,
        input.agentIds,
        input.exceptAgentIds,
        input.teamOnly,
      ),
    })));

  server.registerTool("set_source_interval", {
    description: "Change how often a source is checked again, in seconds, at least one minute.",
    inputSchema: SetIntervalInputSchema,
    outputSchema: DoneOutputSchema,
  }, (input) =>
    sized(log, "set_source_interval", async () => ({
      done: await knowledge.setCheckInterval(scope, input.sourceId, input.seconds),
    })));

  server.registerTool(
    "check_source_now",
    {
      description: "Ask for a source to be checked again at once.",
      inputSchema: SourceIdInputSchema,
      outputSchema: DoneOutputSchema,
    },
    (input) =>
      sized(log, "check_source_now", async () => ({ done: await knowledge.checkNow(scope, input.sourceId) })),
  );

  server.registerTool(
    "remove_source",
    {
      description:
        "Remove a source: it stops answering at once. What it said is kept until the tenant is erased.",
      inputSchema: SourceIdInputSchema,
      outputSchema: DoneOutputSchema,
    },
    (input) =>
      sized(log, "remove_source", async () => ({
        done: await knowledge.removeSource(scope, input.sourceId),
      })),
  );

  server.registerTool(
    "list_source_problems",
    {
      description: "The files and pages that could not be read, for the customer to see.",
      inputSchema: NoInputSchema,
      outputSchema: ListProblemsOutputSchema,
      annotations: { readOnlyHint: true },
    },
    () =>
      sized(log, "list_source_problems", async () => ({
        problems: (await knowledge.listProblems(scope)).map((problem) => ({
          ...problem,
          code: problemCodeOf(problem.reason),
        })),
      })),
  );

  server.registerTool("list_unanswered", {
    description: "The questions no document answered, newest first, so the customer sees what is missing.",
    inputSchema: ListUnansweredInputSchema,
    outputSchema: ListUnansweredOutputSchema,
    annotations: { readOnlyHint: true },
  }, (input) =>
    sized(log, "list_unanswered", async () => ({
      questions: [...await knowledge.listUnanswered(scope, input.limit ?? 50)],
    })));

  server.registerTool("record_unanswered", {
    description:
      "Say that a turn ended with no answer in the documents, or with two passages that disagree, so the question goes to the list. The same message told again changes nothing.",
    inputSchema: RecordUnansweredInputSchema,
    outputSchema: DoneOutputSchema,
  }, (input) =>
    sized(log, "record_unanswered", async () =>
    {
      await knowledge.recordUnanswered(scope, unansweredOf(input));
      return { done: true };
    }));

  server.registerTool("record_use", {
    description:
      "Say which passages an answer quoted, with the version of each, for a turn. A key or a version that is not kept is left out and not counted.",
    inputSchema: RecordUseInputSchema,
    outputSchema: RecordUseOutputSchema,
  }, (input) =>
    sized(log, "record_use", async () => ({
      recorded: await knowledge.recordUse(scope, input.turnRef, input.passages),
    })));

  server.registerTool(
    "erase_person",
    {
      description:
        "Erase a person: the questions they asked leave, and the notes they said stay as facts of the business with no author, and the pages they confirmed or refused stay so with no name. Asking again changes nothing. The platform repeats it until it is done.",
      inputSchema: ErasePersonInputSchema,
      outputSchema: ErasedOutputSchema,
    },
    (input) =>
      sized(log, "erase_person", async () => ({
        erased: await knowledge.erasePerson(scope, input.personId),
      })),
  );

  server.registerTool("erase_group", {
    description:
      "A group was erased. The knowledge base keeps nothing per group, so there is nothing to erase and it answers erased: 0. Asking again changes nothing.",
    inputSchema: EraseGroupInputSchema,
    outputSchema: ErasedOutputSchema,
  }, () => sized(log, "erase_group", () => Promise.resolve({ erased: 0 })));

  server.registerTool("erase_agent", {
    description:
      "Erase an agent, the one the call names: it leaves every source that names it. A source that was for that agent alone is erased with its versions, originals and passages. Sources for every agent, and for other agents too, stay. Asking again changes nothing. The platform repeats it until it is done.",
    inputSchema: NoInputSchema,
    outputSchema: ErasedOutputSchema,
  }, () =>
    sized(log, "erase_agent", async () =>
    {
      if (erasedAgentId === undefined) throw new Error("The call must name the agent to erase");
      return { erased: await knowledge.eraseAgent(scope, erasedAgentId) };
    }));

  server.registerTool("erase_source", {
    description:
      "Erase a source for good: its versions, originals, passages and addresses, and the notes that correct it. It is for the erasure of an agent, when no agent is left for a site that the platform kept; a person who removes a source uses remove_source, which keeps what it said until the tenant is erased. With keepCorrections, the notes that correct it stay, for the same agents. Asking again, or for a source that is not there, answers done.",
    inputSchema: EraseSourceInputSchema,
    outputSchema: DoneOutputSchema,
  }, (input) =>
    sized(log, "erase_source", async () =>
    {
      await knowledge.eraseSource(scope, input.sourceId, input.keepCorrections);
      return { done: true };
    }));

  server.registerTool("erase_tenant", {
    description:
      "Erase everything of the tenant: sources, every version, originals, passages and lists. Asking again changes nothing, so it can be repeated until it is done.",
    inputSchema: NoInputSchema,
    outputSchema: ErasedOutputSchema,
  }, () => sized(log, "erase_tenant", async () => ({ erased: await knowledge.eraseTenant(scope) })));
}
