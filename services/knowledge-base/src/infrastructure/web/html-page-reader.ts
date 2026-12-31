import { createHash } from "node:crypto";
import { parse } from "parse5";
import type { SourceLanguage } from "../../domain/entities/passage.ts";
import type { PassageToSave, VersionToSave } from "../../domain/repositories/i-knowledge-repository.ts";
import { type RawSection, sectionsOf } from "./html-sections.ts";
import {
  childrenOf,
  elementOf,
  firstNamed,
  hrefsOf,
  type HtmlParent,
  isHidden,
  normalizeText,
  outermost,
  plainText,
  tagOf,
} from "./html-tree.ts";
import { factsPath, footerPath, passagesOf, passageTextLimit, piecesOf } from "./page-passages.ts";
import { factsOf } from "./structured-facts.ts";

/** What a page says: its title, the passages under its headings, and the footer it shares with the rest of the site. */
export interface ReadPage
{
  readonly title: string | null;
  /** The facts of the structured data first, then the passages by heading. Without the footer. */
  readonly passages: readonly PassageToSave[];
  /** The text of the page's footer, which most pages of a site repeat; null when it has none. */
  readonly footer: string | null;
  /** The address of every link of the page as written, for the reading of a site to follow. */
  readonly hrefs: readonly string[];
}

const longestTitle = 500;
const contentTags: ReadonlySet<string> = new Set(["main"]);
const articleTags: ReadonlySet<string> = new Set(["article"]);

/** The footers of the page that are not part of a main or an article: they are the page's own, and the site's. */
function pageFooters(parent: HtmlParent, found: HtmlParent[]): void
{
  for (const child of childrenOf(parent))
  {
    const element = elementOf(child);
    if (element === null || isHidden(element)) continue;
    const tag = tagOf(element);
    if (tag === "main" || tag === "article") continue;
    if (tag === "footer") found.push(element);
    else pageFooters(element, found);
  }
}

const pageInFormTags: ReadonlySet<string> = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "main", "article"]);
/** How much of what a page says is inside a form, for the form to be the page and not a part to act on. */
const pageInFormShare = 0.8;

/**
 * Some systems write the whole page inside a form. One that holds a heading, a main or an article, or nearly all that
 * the page says, is read as any other part of it; a search box or a sign-up stays out.
 */
function openPageForms(body: HtmlParent): void
{
  const forms = outermost(body, new Set(["form"])).filter((form) => !isHidden(form)).map((form) => ({
    form,
    length: plainText(form).length,
  }));
  const total = plainText(body).length + forms.reduce((sum, { length }) => sum + length, 0);
  for (const { form, length } of forms)
  {
    if (length === 0) continue;
    if (length < total * pageInFormShare && outermost(form, pageInFormTags).length === 0) continue;
    form.tagName = "div";
    form.nodeName = "div";
  }
}

function textOfSections(sections: readonly RawSection[]): string
{
  return sections.flatMap((
    section,
  ) => [...(section.heading === null ? [] : [section.heading]), ...section.paragraphs])
    .join("\n");
}

/** The text of a page as passages, by what it says under each heading. The HTML is parsed and never run. */
export function readPage(html: string, language: SourceLanguage): ReadPage
{
  const document = parse(html);
  const titleElement = firstNamed(document, "title");
  const title = titleElement === null ? "" : plainText(titleElement).slice(0, longestTitle);
  const body = firstNamed(document, "body");
  const passages: PassageToSave[] = [];
  const facts = factsOf(document, language);
  if (facts !== null)
  {
    passages.push({ path: factsPath, parentPath: null, heading: null, text: facts, scanned: false });
  }
  let footer: string | null = null;
  if (body !== null)
  {
    openPageForms(body);
    const mains = outermost(body, contentTags);
    const articles = mains.length > 0 ? [] : outermost(body, articleTags);
    const roots = mains.length > 0 ? mains : articles.length > 0 ? articles : [body];
    const sections = roots.flatMap((root) => sectionsOf(root, root !== body));
    passages.push(...passagesOf(sections));
    const footers: HtmlParent[] = [];
    pageFooters(body, footers);
    const footerText = footers.map((element) => textOfSections(sectionsOf(element, true))).filter((text) =>
      text !== ""
    ).join("\n");
    footer = footerText === "" ? null : footerText;
  }
  return { title: title === "" ? null : title, passages, footer, hrefs: hrefsOf(document) };
}

/** What tells one text from another: the same passages always give the same hash. */
export function hashOf(passages: readonly PassageToSave[]): string
{
  const hash = createHash("sha256");
  for (const passage of passages) hash.update(`${passage.path}\u0000${passage.text}\u0001`);
  return hash.digest("hex");
}

/** A read page as a version of its document; null when the page says nothing, which is a problem and not a version. */
export function pageVersion(sourceId: string, address: string, page: ReadPage): VersionToSave | null
{
  if (page.passages.length === 0) return null;
  return {
    sourceId,
    address,
    title: page.title,
    textHash: hashOf(page.passages),
    scanned: false,
    passages: page.passages,
  };
}

/**
 * The footer of a site as a document of its own, at the address of the site: every page that repeats it saves the same
 * text, which is not a new version, so it answers once and not once for each page.
 */
export function footerVersion(sourceId: string, origin: string, footer: string): VersionToSave
{
  const passages = piecesOf(
    footer.split("\n").map(normalizeText).filter((line) => line !== ""),
    passageTextLimit,
  )
    .map((text, index): PassageToSave => ({
      path: index === 0 ? footerPath : `${footerPath}/p-${String(index + 1)}`,
      parentPath: null,
      heading: null,
      text,
      scanned: false,
    }));
  return {
    sourceId,
    address: `${origin}#${footerPath}`,
    title: null,
    textHash: hashOf(passages),
    scanned: false,
    passages,
  };
}
