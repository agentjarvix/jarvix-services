/** The languages a source may be searched in: the search by words depends on the language. */
export const sourceLanguages = ["portuguese", "english", "simple"] as const;
export type SourceLanguage = typeof sourceLanguages[number];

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
  /** The text came from a scanned page and may need checking. */
  readonly scanned: boolean;
  /** For a note: who said it, as the application gave it; null once the person is erased, and for a page or a file. */
  readonly saidBy: string | null;
  /** For a note: when this version of it was written, so a correction moves it; null for a page or a file. */
  readonly saidAt: string | null;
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
  readonly heading: string | null;
  readonly text: string;
  readonly truncated: boolean;
}

/** A passage read by its key, with where it is in the document. */
export interface PassageRead extends PassageHit
{
  readonly parents: readonly PassageParent[];
  readonly previous: PassageNeighbour | null;
  readonly next: PassageNeighbour | null;
}
