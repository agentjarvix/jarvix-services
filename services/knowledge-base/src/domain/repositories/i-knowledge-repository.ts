import type {
  DocumentList,
  DocumentPage,
  PassageHit,
  PassageInVersion,
  PassageRead,
  ReplacedPassage,
  SourceLanguage,
} from "../entities/passage.ts";

/**
 * Whom every call acts for: the platform that asked and the tenant it names. Nothing outside it is visible. With an
 * agent, a call sees only the sources that answer for that agent: the ones limited to other agents are left out. The
 * model's tools always have one; the owner's tools and the background work have none and see every source.
 * With an agent, a source for the team only is left out as well, unless the asker is the team: a call that does not say
 * who asks is a customer's.
 * What a person or a group keeps is there only for a call that names them in `owners`, whatever else the call says.
 */
export interface KnowledgeScope
{
  readonly platformId: string;
  readonly tenantId: string;
  readonly agentId?: string;
  readonly asker?: Asker;
  /**
   * The people and groups, by the Runtime's own ids, whose kept documents the call may see; absent says nobody's. EVERY
   * is only for what this service does by itself, and never comes from a call.
   */
  readonly owners?: readonly string[] | "EVERY";
}

/** Who reads the reply: the team of the customer, or anybody else. */
export type Asker = "TEAM" | "CUSTOMER";

/** A passage to keep: where it is in the document, and its text. */
export interface PassageToSave
{
  readonly path: string;
  readonly parentPath: string | null;
  readonly heading: string | null;
  readonly text: string;
  readonly scanned: boolean;
  /** The page of the file where it starts, counted from 1; left out for what has no pages. */
  readonly page?: number;
}

/** A source to start from. */
export interface SourceToAdd
{
  readonly kind: "SITE" | "FILE" | "NOTE";
  readonly address: string;
  readonly language: SourceLanguage;
  readonly checkIntervalSeconds?: number;
  readonly saidById?: string;
  /** The agents the source answers for; absent says every agent. Not used when the source is there already. */
  readonly agentIds?: readonly string[];
}

/** A document or a link that a person, or a group, asked to keep. */
export interface ThingToKeep extends Pick<SourceToAdd, "address" | "language">
{
  /** The Runtime's own id of the person or of the group. */
  readonly ownerId: string;
  /** A person is of one agent, and what they keep answers in that one alone. */
  readonly agentId: string;
  readonly kind: "SITE" | "FILE";
  /** Where a file that was sent is downloaded from, once. */
  readonly uploadLink?: string;
  /** The most that the owner keeps at a time. */
  readonly most: number;
}

/** The limit was reached, and nothing was kept. */
export interface NothingKept
{
  readonly status: "FULL";
}

/** KEPT: it is read as soon as a check can take it. THERE: the owner keeps one at that address already. */
export interface ThingKept
{
  readonly status: "KEPT" | "THERE";
  readonly sourceId: string;
}

export type KeepResult = NothingKept | ThingKept;

/** READING: it does not answer yet. NOT_READ: it never will, and `reason` says why. */
export type KeptState = "ANSWERS" | "NOT_READ" | "READING";

/** What an owner keeps, as they are shown it. */
export interface KeptThing
{
  readonly id: string;
  readonly kind: "SITE" | "FILE";
  /** The name of a file that was sent, or where it is on the web. */
  readonly address: string;
  /** What it calls itself, once it was read. */
  readonly title: string | null;
  readonly keptAt: string;
  readonly state: KeptState;
  readonly reason: string | null;
}

/** Something kept that does not answer: what it is called, whether it still may, and why not. */
export interface KeptUnread
{
  readonly name: string;
  readonly state: Exclude<KeptState, "ANSWERS">;
  readonly reason: string | null;
}

/** A site that the platform reads and this service never does: its pages come one by one. */
export interface SiteToKeep
{
  /** The platform's own id of the site, which the source takes. */
  readonly siteId: string;
  readonly address: string;
  readonly language: SourceLanguage;
  /** What is read behind a sign-in waits for a person to confirm it. */
  readonly hasSignIn: boolean;
  /**
   * The agents the site answers for: null says every agent, and an empty list none for now. Left out, a new site answers
   * for every agent and one that is there keeps its own.
   */
  readonly agentIds?: readonly string[] | null;
  /** With `agentIds` null, the agents that the site leaves out. */
  readonly exceptAgentIds?: readonly string[];
  /** Whether only the team finds the site, with its corrections. Left out, a new site is for everybody and one that is there keeps its own. */
  readonly teamOnly?: boolean;
}

/** A file the person sent: it is read once from a link the platform gave, and kept under its name. */
export interface UploadToAdd
{
  readonly name: string;
  readonly link: string;
  readonly language: SourceLanguage;
  /**
   * The file sent before whose place it takes, keeping that one's name. The old one answers until the new one is read,
   * and goes on answering when the new one cannot be.
   */
  readonly replacesSourceId?: string;
  /** The agents the file answers for; absent says every agent. Not used with `replacesSourceId`: the file keeps its own. */
  readonly agentIds?: readonly string[];
}

/** Where a file that was sent ended. */
export interface AddedUpload
{
  readonly sourceId: string;
  /**
   * False when it was not taken: a file of that name is there already, and `sourceId` is that one; or there is no file
   * to replace.
   */
  readonly added: boolean;
}

/** The bytes a version was read from, kept so that the reading can be done again when it improves. */
export interface Original
{
  readonly contentType: string;
  readonly content: Uint8Array;
  /** The document's own file name, when the Knowledge Base kept one: who prepares a document from the file names it by this. */
  readonly name?: string;
}

/** What was read behind a sign-in: it answers only after somebody of the customer confirms it. */
export interface WaitsForConfirmation
{
  readonly kind: "WAITS";
}

/** What was read behind a sign-in, when the owner's guidance says that it may be used right away. */
export interface AllowedByGuidance
{
  readonly kind: "GUIDANCE";
  /** The SHA-256 of the guidance, in lower-case hexadecimal: a guidance written later is another one. */
  readonly digest: string;
}

/** One reading of a document, divided into passages. */
export interface VersionToSave
{
  readonly sourceId: string;
  readonly address: string;
  readonly title: string | null;
  /** The hash of the normalized text: the same text never makes a new version. */
  readonly textHash: string;
  readonly scanned: boolean;
  readonly passages: readonly PassageToSave[];
  /** Kept with a new version, for a file; nothing is written when the text is the same as the version in force. */
  readonly original?: Original;
  /** Left out for what needs nobody's word, such as a public page. */
  readonly confirmation?: WaitsForConfirmation | AllowedByGuidance;
}

export interface SavedVersion
{
  readonly documentId: string;
  readonly versionId: string;
  readonly version: number;
  /** False when the text was the same as the version in force, or as the one that waits, so nothing was written. */
  readonly changed: boolean;
}

/** A page of a site that the platform read. */
export type SitePageToSave = Omit<VersionToSave, "confirmation" | "original" | "sourceId">;

/** What became of a page that was read: it answers, it waits for a person, or a person refused that same text before. */
export const pageStates = ["ANSWERS", "WAITS", "REFUSED"] as const;
export type PageState = typeof pageStates[number];

export interface SavedSitePage
{
  readonly versionId: string;
  readonly state: PageState;
  /** False when the same text was kept already, so nothing was written. */
  readonly changed: boolean;
}

/** A reading that waits for somebody to confirm it. */
export interface WaitingVersion
{
  readonly versionId: string;
  readonly address: string;
  readonly title: string | null;
  /** All that it says. */
  readonly text: string;
  readonly readAt: string;
  /** All that the version that answers meanwhile says; null when none does. */
  readonly confirmedText: string | null;
}

/** What a person says about a reading that waits. */
export const pageDecisions = ["CONFIRMED", "REFUSED"] as const;
export type PageDecision = typeof pageDecisions[number];

export interface DecidedVersion
{
  readonly versionId: string;
  /** True when it no longer waited, as when a newer reading took its place, so nothing changed. */
  readonly superseded: boolean;
}

/** A source as the customer sees it. */
/** How far a round of reading a site has come, for the customer to see: addresses read, of the addresses found so far. */
export interface RoundProgress
{
  readonly read: number;
  readonly found: number;
}

/** A part of a site that was read but left out: a kind of page no longer followed, or the addresses past what one round holds. */
export interface LeftOut
{
  readonly code: "GROUP_LEFT" | "ROUND_FULL";
  /** The kind of page (its group key) for `GROUP_LEFT`; null for `ROUND_FULL`. */
  readonly address: string | null;
}

export interface SourceSummary
{
  /** For a site in the middle of reading: how far it has come, for the customer to see. Null when no round is going. */
  readonly round: RoundProgress | null;
  /** What the site's reading left out, from its open problems. Empty for anything that is not a site. */
  readonly leftOut: readonly LeftOut[];
  readonly id: string;
  readonly kind: "SITE" | "FILE" | "NOTE";
  readonly address: string;
  readonly language: SourceLanguage;
  /**
   * What the file that answers now is: `text/plain` is what was said in an audio. Null until it is read, and for a site
   * or a note.
   */
  readonly contentType: string | null;
  readonly createdAt: string;
  readonly checkIntervalSeconds: number;
  /** Null for a file sent by the person once it has been read: it is never checked again. */
  readonly nextCheckAt: string | null;
  readonly lastCheckedAt: string | null;
  readonly lastError: string | null;
  readonly removed: boolean;
  /** A file that was sent, or the one that takes its place, is still to be read. */
  readonly waits: boolean;
  /** Something of it answers now. */
  readonly hasText: boolean;
  /** Some of what it says now was read from a photo, a scanned page or an audio, and may have mistakes. */
  readonly scanned: boolean;
  /** For a note in force: what it says. */
  readonly text: string | null;
  /** For a note that corrects a passage: which one, and how it is now. */
  readonly replaces: ReplacedPassage | null;
  /** The agents the source answers for; null says every agent, and an empty list, of a site, none for now. */
  readonly agentIds: readonly string[] | null;
  /** The agents that a source for every agent leaves out. */
  readonly exceptAgentIds: readonly string[];
  /** Only the team finds it, and a customer does not. */
  readonly teamOnly: boolean;
}

/** A file or a page that could not be read, for the customer to see. */
export interface SourceProblemSummary
{
  readonly id: string;
  readonly sourceId: string;
  readonly address: string;
  readonly reason: string;
  readonly createdAt: string;
}

/** A question no document answered. */
export interface UnansweredQuestionSummary
{
  readonly id: string;
  readonly question: string;
  readonly sourceHint: string | null;
  readonly kind: UnansweredKind;
  /** The two passages that disagreed, for a disagreement. */
  readonly disagreeing: readonly SeenPassage[];
  readonly createdAt: string;
}

/** A passage an answer quoted, and the version of it that was in force. */
export interface UsedPassage
{
  readonly key: string;
  readonly version: number;
}

/** The kinds of question no document answered: nothing was found, or two passages disagreed. */
export const unansweredKinds = ["NOT_FOUND", "DISAGREEMENT"] as const;
export type UnansweredKind = typeof unansweredKinds[number];

/** A passage as a turn saw it: its key and its version, kept as given. */
export interface SeenPassage
{
  readonly key: string;
  readonly version: number;
}

/** What Runtime says about a question the documents did not answer. */
export interface UnansweredToRecord
{
  readonly question: string;
  readonly sourceHint?: string;
  /** Who asked, as the platform knows them: erasing the person erases the question. */
  readonly askedById?: string;
  /** The person's message: a repeat of it changes nothing. */
  readonly messageId?: string;
  readonly kind: UnansweredKind;
  /** The two passages that disagree, for a disagreement and for nothing else. */
  readonly disagreeing?: readonly [SeenPassage, SeenPassage];
}

/** A short note the team taught: a fact, with who said it. */
export interface NoteToAdd
{
  readonly text: string;
  readonly language: SourceLanguage;
  /** The person who said it, as the platform knows them: erasing the person keeps the note, with no author. */
  readonly saidById?: string;
  /** The passage it corrects, as the owner read it. A version that is closed by now is as good. */
  readonly replaces?: PassageInVersion;
  /**
   * The agents the note answers for; absent says every agent. A note that corrects a passage takes the agents of the
   * source that passage is in, and is refused with agents of its own (CorrectionHasItsOwnAgentsError).
   */
  readonly agentIds?: readonly string[];
}

/** What the agent's tools read, and what a reading of a source writes. */
export interface IKnowledgeRepository
{
  /**
   * The passages of the versions in force that match the question, best first, at most `limit`. A question is words:
   * a passage matches when it has some of them, accents ignored, and the more of them it has the better it ranks.
   * The notes that correct a passage come right before it, whatever their words, and beyond `limit`.
   */
  search(scope: KnowledgeScope, question: string, limit: number): Promise<readonly PassageHit[]>;
  /** The passage a key names in the version in force, with its headings and one neighbour on each side; null when it is not in force. */
  read(scope: KnowledgeScope, key: string): Promise<PassageRead | null>;
  /**
   * A page of a document, passage by passage in the document's order, with no gap and no repeat from one page to the
   * next. The first page (no cursor) reads the version in force; the cursor keeps that version, so a new reading that
   * closes it meanwhile does not mix two. Null for a document of another tenant, a removed document, a removed
   * source, and a cursor that is not valid for it.
   */
  readDocument(scope: KnowledgeScope, document: string, cursor: string | null): Promise<DocumentPage | null>;
  /**
   * The file that the version in force of a document was read from, by the document's key or a passage's. Null for what
   * was not read from a file, a document of another tenant, a removed document and a removed source.
   */
  readOriginal(scope: KnowledgeScope, document: string): Promise<Original | null>;
  /**
   * The documents of a source that answer, ordered by address, a page at a time. Empty for a source of another tenant,
   * a removed source, a source that does not exist and a cursor that is not valid; removed documents are left out.
   */
  listDocuments(scope: KnowledgeScope, sourceId: string, cursor: string | null): Promise<DocumentList>;
  /**
   * Returns the id of the source. One that is there already stays as it is. One that was removed comes back, and answers
   * only with what is read from now on.
   */
  addSource(scope: KnowledgeScope, source: SourceToAdd): Promise<string>;
  /**
   * Keeps a site that the platform reads, under the platform's id. Again for the same id, it changes the address, the
   * language and whether there is a sign-in, and brings back a site that was removed with nothing of what it said. With
   * an address of another origin, the pages of the old one stop answering.
   * With the id of a site that is read here, the platform takes it over: it is not read here any more, and what it says,
   * its corrections and, unless they are given, its agents stay.
   * Throws SiteTakenError when another source in use has the address, or when the id is of a file, a note, or a site that
   * was read here and removed.
   */
  keepSite(scope: KnowledgeScope, site: SiteToKeep): Promise<void>;
  /**
   * Keeps a page of a site that `keepSite` added. It answers at once when the site has no sign-in, or by the digest of
   * the guidance that allows it, and otherwise waits. A text that a person refused before stays refused. A page that
   * says exactly what another one at the same path says is that one, by whatever query it was reached. A problem that
   * its address had is over. Throws SiteNotKeptError when there is no such site.
   */
  keepSitePage(
    scope: KnowledgeScope,
    siteId: string,
    page: SitePageToSave,
    guidanceDigest: string | null,
  ): Promise<SavedSitePage>;
  /** The address and the language of a site that `keepSite` added. Throws SiteNotKeptError when there is no such site. */
  readSite(scope: KnowledgeScope, siteId: string): Promise<Pick<SiteToKeep, "address" | "language">>;
  /**
   * A page of the site could not be read, for the customer to see, until it is kept or forgotten; what it said before
   * goes on answering. Told again, it says it once. Throws SiteNotKeptError as `keepSitePage` does.
   */
  recordSiteProblem(scope: KnowledgeScope, siteId: string, address: string, reason: string): Promise<void>;
  /**
   * A page is not on the site any more: it stops answering, and nobody is asked about it. False when there was no such
   * page. Throws SiteNotKeptError as `keepSitePage` does.
   */
  forgetSitePage(scope: KnowledgeScope, siteId: string, address: string): Promise<boolean>;
  /**
   * Keeps a file the person sent as a source named by its name, to be downloaded once from its link. The name of a
   * removed file may be used again, and nothing of the removed one answers.
   */
  addUpload(scope: KnowledgeScope, upload: UploadToAdd): Promise<AddedUpload>;
  /**
   * Keeps a note as a source of its own, answering at once; returns the id of the source. Throws
   * PassageNotInVersionError when the passage it corrects was never in that version.
   */
  addNote(scope: KnowledgeScope, note: NoteToAdd): Promise<string>;
  /**
   * Replaces the text of a note with a new version; the same text makes none. With `replaces`, the note corrects that
   * passage from now on; without it, what it corrects stays. False when there is no such note in force. Throws as
   * `addNote` does.
   */
  correctNote(
    scope: KnowledgeScope,
    sourceId: string,
    text: string,
    replaces?: PassageInVersion,
  ): Promise<boolean>;
  listSources(scope: KnowledgeScope): Promise<readonly SourceSummary[]>;
  /**
   * Changes the agents a source answers for, with the notes that correct it: a list names only those, and null says every
   * agent but `exceptAgentIds`, which is only for null. False when the source does not exist or was removed. Throws
   * SourceNeedsAgentsError for an empty list of anything but a site. `teamOnly`, when given, is set on the source and on
   * those notes at once; left out, it stays as it is.
   */
  setSourceAgents(
    scope: KnowledgeScope,
    sourceId: string,
    agentIds: readonly string[] | null,
    exceptAgentIds?: readonly string[],
    teamOnly?: boolean,
  ): Promise<boolean>;
  /** The three below say false when the source does not exist. */
  setCheckInterval(scope: KnowledgeScope, sourceId: string, seconds: number): Promise<boolean>;
  checkNow(scope: KnowledgeScope, sourceId: string): Promise<boolean>;
  /** A removed source stops answering at once; what it said is kept until an erasure. */
  removeSource(scope: KnowledgeScope, sourceId: string): Promise<boolean>;
  /**
   * Erases a source for good, with its versions, originals, passages, addresses and problems, and the notes that
   * correct it and the notes that correct those. It is for the erasure of an agent, which leaves no text behind;
   * a person removing a source uses removeSource. Asking again, or for a source that is not there, changes nothing.
   * With keepCorrections, for a person who removes a site, every note stays as it is, with its agents, and it never
   * erases a note.
   */
  eraseSource(scope: KnowledgeScope, sourceId: string, keepCorrections?: boolean): Promise<void>;
  listProblems(scope: KnowledgeScope): Promise<readonly SourceProblemSummary[]>;
  listUnanswered(scope: KnowledgeScope, limit: number): Promise<readonly UnansweredQuestionSummary[]>;
  /**
   * Keeps a document or a link for its owner alone. Two owners may keep the same one, each as a source of its own. The
   * scope names the owner, as in the two below.
   */
  keep(scope: KnowledgeScope, thing: ThingToKeep): Promise<KeepResult>;
  /** What this owner keeps, the oldest first. */
  listKept(scope: KnowledgeScope, ownerId: string): Promise<readonly KeptThing[]>;
  /**
   * What the scope's owners keep with its agent and that does not answer, the newest first, at most this many; nothing
   * without owners.
   */
  listKeptUnread(scope: KnowledgeScope, limit: number): Promise<readonly KeptUnread[]>;
  /** Erases what the owner kept, with all that it said. False when this owner keeps no such thing. */
  forgetKept(scope: KnowledgeScope, ownerId: string, sourceId: string): Promise<boolean>;
  /**
   * Runtime says a turn ended with no answer in the documents; the same message told twice is kept once. Two passages
   * that disagree are not kept when one is of what a person or a group keeps: the customer reads this list.
   */
  recordUnanswered(scope: KnowledgeScope, entry: UnansweredToRecord): Promise<void>;
  /** Runtime says which passages a turn quoted; a key or a version that is not kept is left out, and so is what a person or a group keeps. The same use told twice is kept once. */
  recordUse(scope: KnowledgeScope, turnRef: string, passages: readonly UsedPassage[]): Promise<number>;
  /** The readings of a source that wait for somebody, the oldest first; none for a source that was removed. */
  listWaiting(scope: KnowledgeScope, sourceId: string): Promise<readonly WaitingVersion[]>;
  /**
   * The person decides about these readings. One that is confirmed answers from now on, in place of the one that did;
   * one that is refused never answers, and the one that did goes on. The same decision again changes nothing, nor who
   * took it. Says of each one, in the order given, whether it no longer waited.
   */
  decideVersions(
    scope: KnowledgeScope,
    versionIds: readonly string[],
    decision: PageDecision,
    personId: string,
  ): Promise<readonly DecidedVersion[]>;
  /**
   * Erases a person: their unanswered questions go, the notes they said stay as facts of the business with no author,
   * and what they confirmed or refused stays so with no name. What they kept goes, when the id is the Runtime's. Asking
   * again changes nothing. Returns how many questions and kept things went, and notes and decisions lost their name.
   */
  erasePerson(scope: KnowledgeScope, personId: string): Promise<number>;
  /** Erases what a group kept, by the Runtime's id of it. Asking again changes nothing. Returns how many went. */
  eraseGroup(scope: KnowledgeScope, groupId: string): Promise<number>;
  /**
   * Erases an agent: it leaves the list of every source that names it. A source that answered for that agent alone, as
   * all that its people and groups kept, is erased, with its versions, originals and passages: kept, no agent could ever read it, except a site that the
   * platform keeps, with the notes that correct it, which keeps an empty list: the platform decides whether it lives
   * and erases it with eraseSource. A list is never set to null,
   * because null means every agent. The lists are read at the moment of the erasure, so an agent added to a source
   * before it keeps that source. Asking again changes nothing. Returns how many sources were erased or lost the agent.
   */
  eraseAgent(scope: KnowledgeScope, agentId: string): Promise<number>;
  /** Erases everything of the tenant, whoever kept it: sources, versions, originals, passages and lists. Asking again changes nothing. */
  eraseTenant(scope: KnowledgeScope): Promise<number>;
  /**
   * Keeps a reading as the version in force, closing the one it replaces. One that waits leaves the version in force as
   * it is. Either way it takes the place of the one that waited before, which never answered. A text of the document that
   * a person refused is not kept again. Throws SourceNotReadHereError for a source that was removed or that the platform
   * reads.
   */
  saveVersion(scope: KnowledgeScope, version: VersionToSave): Promise<SavedVersion>;
}
