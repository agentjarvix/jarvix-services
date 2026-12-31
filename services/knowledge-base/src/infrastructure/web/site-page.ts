import type { SitePageToSave } from "../../domain/repositories/i-knowledge-repository.ts";
import { hashOf } from "./html-page-reader.ts";
import { normalizeText } from "./html-tree.ts";
import { passagesOf } from "./page-passages.ts";

/** What the platform read on a page of a site. */
export interface SitePageRead
{
  /** Kept as it is: behind a sign-in, what comes after `?` or `#` may be what tells one page from another. */
  readonly url: string;
  readonly title: string;
  /** What a person reads on the page, a paragraph to a line. */
  readonly text: string;
}

/** A page of a site as a version of its document: its text has no headings, so its passages are named by place. */
export function sitePage(page: SitePageRead): SitePageToSave
{
  const paragraphs = page.text.split("\n").map(normalizeText).filter((line) => line !== "");
  const passages = passagesOf([{ level: 0, heading: null, paragraphs }]);
  return {
    address: page.url,
    title: page.title,
    textHash: hashOf(passages),
    scanned: false,
    passages,
  };
}
