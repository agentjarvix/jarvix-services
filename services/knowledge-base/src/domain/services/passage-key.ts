import { z } from "zod";

const keyPattern = /^d_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(.{1,500})$/u;

/** The structural path of a passage inside its document, such as art-5/par-2. */
export const PassagePathSchema = z.string().min(1).max(500);

/** The key of a passage: the document and its structural path, with no tenant and no version in it. */
export function passageKey(documentId: string, path: string): string
{
  return `d_${documentId}/${path}`;
}

/** The document and the structural path a key names. */
export interface ParsedPassageKey
{
  readonly documentId: string;
  readonly path: string;
}

/** The document and the path a key names, or null for text that is not a key. */
export function parsePassageKey(key: string): ParsedPassageKey | null
{
  const match = keyPattern.exec(key);
  const documentId = match?.[1];
  const path = match?.[2];
  return documentId === undefined || path === undefined ? null : { documentId, path };
}

const documentKeyPattern = /^d_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u;

/** The document a key names: a document's own key, or a passage's, which names the document it is in. Null for other text. */
export function parseDocumentKey(key: string): string | null
{
  return documentKeyPattern.exec(key)?.[1] ?? parsePassageKey(key)?.documentId ?? null;
}
