import type { PassageHit, PassageRead, SourceLanguage } from "../entities/passage.ts";

/** Whom every call acts for: the application that asked and the tenant it names. Nothing outside it is visible. */
export interface KnowledgeScope
{
  readonly applicationId: string;
  readonly tenantId: string;
}

/** A passage to keep: where it is in the document, and its text. */
export interface PassageToSave
{
  readonly path: string;
  readonly parentPath: string | null;
  readonly heading: string | null;
  readonly text: string;
  readonly scanned: boolean;
}

/** A source to start from. */
export interface SourceToAdd
{
  readonly kind: "SITE" | "FILE" | "NOTE";
  readonly address: string;
  readonly language: SourceLanguage;
  readonly checkIntervalSeconds?: number;
  readonly saidById?: string;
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
}

export interface SavedVersion
{
  readonly documentId: string;
  readonly versionId: string;
  readonly version: number;
  /** False when the text was the same as the version in force, so nothing was written. */
  readonly changed: boolean;
}

/** What the agent's tools read, and what a reading of a source writes. */
export interface IKnowledgeRepository
{
  /**
   * The passages of the versions in force that match the question, best first, at most `limit`. A question is words:
   * a passage matches when it has some of them, accents ignored, and the more of them it has the better it ranks.
   */
  search(scope: KnowledgeScope, question: string, limit: number): Promise<readonly PassageHit[]>;
  /** The passage a key names in the version in force, with its headings and one neighbour on each side; null when it is not in force. */
  read(scope: KnowledgeScope, key: string): Promise<PassageRead | null>;
  addSource(scope: KnowledgeScope, source: SourceToAdd): Promise<string>;
  /** Keeps a reading as the version in force, closing the one it replaces. */
  saveVersion(scope: KnowledgeScope, version: VersionToSave): Promise<SavedVersion>;
}
