import type { HtmlElement, HtmlParent } from "./html-tree.ts";
import {
  childrenOf,
  elementOf,
  isHidden,
  isSilent,
  normalizeText,
  plainText,
  tagOf,
  textOfChild,
} from "./html-tree.ts";

/** A heading and what was said under it, until the next heading. */
export interface RawSection
{
  /** 1 to 6 for a heading; 0 for what comes before the first. */
  readonly level: number;
  readonly heading: string | null;
  readonly paragraphs: string[];
}

const blockTags: ReadonlySet<string> = new Set([
  "address",
  "article",
  "blockquote",
  "details",
  "dialog",
  "dd",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "header",
  "hgroup",
  "hr",
  "li",
  "main",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "tr",
  "ul",
  "footer",
]);

const headingLevels: Readonly<Record<string, number>> = { h1: 1, h2: 2, h3: 3, h4: 4, h5: 5, h6: 6 };

/** Gathers what the walk of a page says, as headings with the paragraphs under them. */
class SectionCollector
{
  private readonly sections: RawSection[] = [{ level: 0, heading: null, paragraphs: [] }];
  private inline: string[] = [];

  public text(text: string): void
  {
    this.inline.push(text);
  }

  public flush(): void
  {
    const paragraph = normalizeText(this.inline.join(""));
    this.inline = [];
    if (paragraph !== "") this.paragraph(paragraph);
  }

  public paragraph(paragraph: string): void
  {
    const text = normalizeText(paragraph);
    if (text === "") return;
    const current = this.sections[this.sections.length - 1];
    current?.paragraphs.push(text);
  }

  public heading(level: number, text: string): void
  {
    this.flush();
    if (text === "") return;
    this.sections.push({ level, heading: text, paragraphs: [] });
  }

  public finish(): readonly RawSection[]
  {
    this.flush();
    return this.sections;
  }
}

/** The cells of a table row, as the text each holds, and whether each is a header cell. */
interface Cell
{
  readonly header: boolean;
  readonly text: string;
}

function rowsOf(parent: HtmlParent, rows: Cell[][]): void
{
  for (const child of childrenOf(parent))
  {
    const element = elementOf(child);
    if (element === null || isHidden(element)) continue;
    const tag = tagOf(element);
    if (tag === "tr")
    {
      const cells: Cell[] = [];
      for (const inRow of childrenOf(element))
      {
        const cell = elementOf(inRow);
        if (cell === null || isHidden(cell)) continue;
        const cellTag = tagOf(cell);
        if (cellTag === "th" || cellTag === "td")
        {
          cells.push({ header: cellTag === "th", text: plainText(cell) });
        }
      }
      if (cells.some((cell) => cell.text !== "")) rows.push(cells);
    }
    else if (tag === "thead" || tag === "tbody" || tag === "tfoot") rowsOf(element, rows);
  }
}

/** A table as paragraphs, one a row, each cell named by its column: "Plano: Básico; Preço: R$ 99". */
function tableParagraphs(table: HtmlElement): readonly string[]
{
  const rows: Cell[][] = [];
  rowsOf(table, rows);
  const paragraphs: string[] = [];
  const caption = [...childrenOf(table)].map(elementOf).find((element) =>
    element !== null && tagOf(element) === "caption"
  );
  if (caption !== undefined && caption !== null) paragraphs.push(plainText(caption));
  const first = rows[0];
  const titles = first !== undefined && first.every((cell) => cell.header)
    ? first.map((cell) => cell.text)
    : null;
  for (const row of titles === null ? rows : rows.slice(1))
  {
    const parts = row.flatMap((cell, index) =>
    {
      if (cell.text === "") return [];
      const title = titles?.[index];
      return [title === undefined || title === "" ? cell.text : `${title}: ${cell.text}`];
    });
    paragraphs.push(parts.join("; "));
  }
  return paragraphs;
}

/** What the walk of a part of a page needs to know about where it is. */
interface WalkContext
{
  /** The walk is inside a main or an article: a footer there is part of the content, and not the footer of the page. */
  readonly insideContent: boolean;
}

function walk(parent: HtmlParent, collector: SectionCollector, context: WalkContext): void
{
  for (const child of childrenOf(parent))
  {
    const text = textOfChild(child);
    if (text !== null)
    {
      collector.text(text);
      continue;
    }
    const element = elementOf(child);
    if (element === null) continue;
    const tag = tagOf(element);
    if (isSilent(element)) continue;
    if (tag === "footer" && !context.insideContent) continue;
    if (tag === "header" && plainText(element, true) === "") continue;
    const level = headingLevels[tag];
    if (level !== undefined)
    {
      collector.heading(level, plainText(element));
      continue;
    }
    if (tag === "table")
    {
      collector.flush();
      for (const paragraph of tableParagraphs(element)) collector.paragraph(paragraph);
      continue;
    }
    if (tag === "br")
    {
      collector.text(" ");
      continue;
    }
    if (blockTags.has(tag))
    {
      collector.flush();
      walk(element, collector, context);
      collector.flush();
    }
    else walk(element, collector, context);
  }
}

/** The sections of a part of a page: headings with the paragraphs under them. */
export function sectionsOf(root: HtmlParent, insideContent: boolean): readonly RawSection[]
{
  const collector = new SectionCollector();
  walk(root, collector, { insideContent });
  return collector.finish();
}
