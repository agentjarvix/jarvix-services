import type { PassageToSave } from "../../domain/repositories/i-knowledge-repository.ts";
import { passageTextLimit, piecesOf } from "../web/page-passages.ts";

const betweenSentences = /(?<=[.!?…])\s+/u;

/**
 * The passages of what was said in an audio, which has no headings: as many whole sentences as fit in each, so that a
 * quote is not cut in two. Every one is marked as a photo's text is, because a word may have been misheard.
 */
export function transcriptPassages(transcript: string): readonly PassageToSave[]
{
  const texts: string[] = [];
  for (const sentence of transcript.trim().split(betweenSentences))
  {
    for (const piece of piecesOf([sentence], passageTextLimit))
    {
      const last = texts.at(-1);
      if (last === undefined || last.length + 1 + piece.length > passageTextLimit) texts.push(piece);
      else texts[texts.length - 1] = `${last} ${piece}`;
    }
  }
  return texts.map((text, index): PassageToSave => ({
    path: `p-${String(index + 1)}`,
    parentPath: null,
    heading: null,
    text,
    scanned: true,
  }));
}
