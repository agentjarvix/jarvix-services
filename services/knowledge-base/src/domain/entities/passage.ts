/** The languages a source may be searched in: the search by words depends on the language. */
export const sourceLanguages = ["portuguese", "english", "simple"] as const;
export type SourceLanguage = typeof sourceLanguages[number];

/** Whether the passage that a note takes the place of still says what the owner read when they corrected it. */
export const replacedStates = ["SAME", "CHANGED", "GONE"] as const;
/** GONE is a passage that does not answer any more: its path, its document or its source is not there. */
export type ReplacedState = typeof replacedStates[number];

/** A passage in a version: the one that the owner read. */
export interface PassageInVersion
{
  readonly key: string;
  readonly version: number;
}

/** The passage that a note takes the place of, and how it is now. */
export interface ReplacedPassage extends PassageInVersion
{
  readonly state: ReplacedState;
}

/** A note that takes the place of what a passage says. */
export interface Correction
{
  readonly sourceId: string;
  readonly key: string;
}

/** A passage as a search gives it: what the agent needs to quote it, and nothing of how the search works. */
export interface PassageHit
{
  /** Opaque: the document and the structural path. It is the same in every version of the document. */
  readonly key: string;
  readonly address: string;
  readonly version: number;
  readonly heading: string | null;
  readonly text: string;
  /** The text was cut at the size a search gives; read the passage by its key for the rest. */
  readonly truncated: boolean;
  /** The text came from a scanned page, a photo or an audio, and may need checking. */
  readonly scanned: boolean;
  /** For a note: who said it, as the platform gave it; null once the person is erased, and for a page or a file. */
  readonly saidBy: string | null;
  /** For a note: when this version of it was written, so a correction moves it; null for a page or a file. */
  readonly saidAt: string | null;
  /** The page of the file where it starts; null for what has no pages, and for a file read before pages were kept. */
  readonly page: number | null;
  /** For a note of the owner that corrects a passage: which one. Null for anything else. */
  readonly replaces: ReplacedPassage | null;
  /** The notes that correct this passage. Each one holds for what it says, and the passage for the rest. */
  readonly correctedBy: readonly Correction[];
  /** True only for what a person or a group asked to keep: it is theirs, and not something that the business says. */
  readonly kept?: true;
}

/** A heading above a passage, in the order from the top of the document. */
export interface PassageParent
{
  readonly key: string;
  readonly heading: string | null;
}

/** The text of a passage next to the one read, as the document orders them. */
export interface PassageNeighbour
{
  readonly key: string;
  readonly version: number;
  readonly heading: string | null;
  readonly text: string;
  readonly truncated: boolean;
  readonly scanned: boolean;
  /** As in PassageHit. */
  readonly kept?: true;
}

/** A passage read by its key, with where it is in the document. */
export interface PassageRead extends PassageHit
{
  readonly parents: readonly PassageParent[];
  /** The notes that correct the passage, in full. */
  readonly corrections: readonly PassageHit[];
  readonly previous: PassageNeighbour | null;
  readonly next: PassageNeighbour | null;
}

/** A passage as a document is read page by page: the whole text, never cut. */
export interface DocumentPassage
{
  readonly key: string;
  readonly heading: string | null;
  readonly text: string;
  readonly scanned: boolean;
  readonly page: number | null;
  readonly correctedBy: readonly Correction[];
}

/** One page of a document read from its start, and where the next one begins. */
export interface DocumentPage
{
  readonly address: string;
  readonly title: string | null;
  /** The version the pages come from: a reading that goes on keeps the version it started with. */
  readonly version: number;
  /** False when a newer version has replaced the one being read since it started. */
  readonly current: boolean;
  /** As in PassageHit. */
  readonly kept?: true;
  readonly passages: readonly DocumentPassage[];
  /** Opaque: what to give to read the next page; null at the end of the document. */
  readonly nextCursor: string | null;
  readonly totalPassages: number;
}

/** A document of a source as a list shows it: enough to choose which to read. */
export interface DocumentSummary
{
  /** The key to give to read the document: d_ and its id. */
  readonly document: string;
  readonly address: string;
  readonly title: string | null;
  /** The version in force. */
  readonly version: number;
  /** The size of its text, in characters, so that a long one is chosen knowingly. */
  readonly characters: number;
}

/** A page of the documents of a source, ordered by address, and where the next page begins. */
export interface DocumentList
{
  readonly documents: readonly DocumentSummary[];
  readonly nextCursor: string | null;
}
