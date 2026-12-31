import type { PassageToSave } from "../../domain/repositories/i-knowledge-repository.ts";
import type { RawSection } from "../web/html-sections.ts";
import { passagesOf, passageTextLimit, piecesOf, slugOf } from "../web/page-passages.ts";
import type { PdfBlock } from "./pdf-markdown.ts";

const chainSeparator = " › ";
/** A block must have at least this many articles for the document to be read as a law. */
const articlesOfALaw = 3;

const articleStart = /^Art(?:igo)?\.?\s*(\d+)(?:\s*[ºo°.]\s*)?(?:\s*-\s*([A-Z]))?(?![\p{L}\d])/iu;
const paragraphStart = /^§\s*(\d+)\s*[ºo°.]?(?![\p{L}\d])/u;
const singleParagraphStart = /^Par[áa]grafo\s+[úu]nico/iu;
const itemStart = /^([IVXLCDM]+)\s*[-–—.)]\s/u;
const subitemStart = /^([a-z])\)\s/u;
const divisionStart = /^(?:LIVRO|T[ÍI]TULO|CAP[ÍI]TULO|SE[ÇC][ÃA]O|SUBSE[ÇC][ÃA]O|PARTE)\b/iu;

/** The characters that a cut into pieces never adds or drops. */
function inkOf(text: string): number
{
  return text.replace(/\s/gu, "").length;
}

/**
 * The page where each text starts. The texts are the blocks' own, in their order and with nothing left out, but cut and
 * joined in other places, so the count of what came before says in which block each one starts.
 */
function startPages(texts: readonly string[], blocks: readonly PdfBlock[]): readonly number[]
{
  let block = 0;
  let endOfBlock = inkOf(blocks[0]?.text ?? "");
  let before = 0;
  return texts.map((text) =>
  {
    while (before >= endOfBlock && block < blocks.length - 1)
    {
      block += 1;
      endOfBlock += inkOf(blocks[block]?.text ?? "");
    }
    before += inkOf(text);
    return blocks[block]?.page ?? 1;
  });
}

/** A Roman numeral as a number; 0 when it is not one. */
export function romanNumber(roman: string): number
{
  const values: Readonly<Record<string, number>> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  let total = 0;
  for (let index = 0; index < roman.length; index += 1)
  {
    const value = values[roman.charAt(index)] ?? 0;
    const next = values[roman.charAt(index + 1)] ?? 0;
    total += value < next ? -value : value;
  }
  return total;
}

/** The structural step a line of a law starts, or null when it continues the line before. */
interface LawStep
{
  readonly kind: "article" | "paragraph" | "item" | "subitem";
  readonly segment: string;
  /** How the step is named for a reader: "Art. 5º", "§ 2º", "inciso III", "alínea a". */
  readonly label: string;
}

function stepOf(text: string): LawStep | null
{
  const article = articleStart.exec(text);
  if (article !== null)
  {
    const suffix = article[2] === undefined ? "" : `-${article[2].toLowerCase()}`;
    const label = `Art. ${article[1] ?? ""}${article[2] === undefined ? "" : `-${article[2]}`}`;
    return { kind: "article", segment: `art-${article[1] ?? ""}${suffix}`, label };
  }
  const paragraph = paragraphStart.exec(text);
  if (paragraph !== null)
  {
    return { kind: "paragraph", segment: `par-${paragraph[1] ?? ""}`, label: `§ ${paragraph[1] ?? ""}` };
  }
  if (singleParagraphStart.test(text))
  {
    return { kind: "paragraph", segment: "par-unico", label: "Parágrafo único" };
  }
  const item = itemStart.exec(text);
  if (item !== null)
  {
    const number = romanNumber(item[1] ?? "");
    if (number > 0)
    {
      return { kind: "item", segment: `inc-${String(number)}`, label: `inciso ${item[1] ?? ""}` };
    }
  }
  const subitem = subitemStart.exec(text);
  if (subitem !== null)
  {
    return { kind: "subitem", segment: `ali-${subitem[1] ?? ""}`, label: `alínea ${subitem[1] ?? ""}` };
  }
  return null;
}

/** Where an article or a paragraph starts in the middle of a block, after the end of a sentence. */
const inlineStep = /(?<=[.;:])\s+(?=Art\.\s*\d|§\s*\d)/u;

/** Blocks with the ones that hold more than one article or paragraph split where the next one starts. */
function splitAtSteps(blocks: readonly PdfBlock[]): readonly PdfBlock[]
{
  return blocks.flatMap((block): readonly PdfBlock[] =>
    block.level === null
      ? block.text.split(inlineStep).map((text): PdfBlock => ({ level: null, text, page: block.page }))
      : [block]
  );
}

/** Whether the blocks are a law: several of them start an article. */
export function looksLikeLaw(blocks: readonly PdfBlock[]): boolean
{
  return blocks.filter((block) => block.level === null && articleStart.test(block.text)).length
    >= articlesOfALaw;
}

interface OpenPassage
{
  path: string;
  parentPath: string | null;
  heading: string;
  /** The headings above it and its own label, for the line each passage starts with. */
  chain: string;
  blocks: PdfBlock[];
}

/**
 * The passages of a law: an article, each of its paragraphs and each item are a passage of their own, named by their
 * number and not by their place (`art-5`, `art-5/par-2`, `art-5/par-2/inc-3`), so that an article keeps its path when
 * another is added before it. Chapters and the like are not passages: they head the ones under them. What comes before
 * the first article is the preamble. A passage is scanned when any page it spans was read by OCR.
 */
export function lawPassages(
  lines: readonly PdfBlock[],
  scannedPages: ReadonlySet<number>,
): readonly PassageToSave[]
{
  const blocks = splitAtSteps(lines);
  const open: OpenPassage[] = [];
  const used = new Set<string>();
  const free = (base: string): string =>
  {
    let path = base;
    for (let copy = 2; used.has(path); copy += 1) path = `${base}#${String(copy)}`;
    used.add(path);
    return path;
  };
  const divisions: string[] = [];
  // The passage path of each level of the law that is open now.
  let article: OpenPassage | null = null;
  let paragraph: OpenPassage | null = null;
  let item: OpenPassage | null = null;
  let subitem: OpenPassage | null = null;
  let preamble: OpenPassage | null = null;
  const divisionChain = (): string => divisions.join(chainSeparator);
  const start = (
    segment: string,
    parent: OpenPassage | null,
    label: string,
    block: PdfBlock,
  ): OpenPassage =>
  {
    const base = parent === null ? segment : `${parent.path}/${segment}`;
    const own: OpenPassage = {
      path: free(base),
      parentPath: parent === null ? null : parent.path,
      heading: label,
      chain: parent === null
        ? [divisionChain(), label].filter((part) => part !== "").join(chainSeparator)
        : `${parent.chain}${chainSeparator}${label}`,
      blocks: [block],
    };
    open.push(own);
    return own;
  };
  for (const block of blocks)
  {
    const step = block.level === null ? stepOf(block.text) : null;
    if (block.level !== null || (step === null && divisionStart.test(block.text) && block.text.length < 120))
    {
      // A chapter or a title: it heads what follows, down to the next one of its own or a higher level.
      const level = block.level ?? 2;
      const depth = divisions.length;
      divisions.length = Math.min(depth, Math.max(0, level - 1));
      divisions.push(block.text);
      article = null;
      paragraph = null;
      item = null;
      subitem = null;
      continue;
    }
    if (step === null)
    {
      const current = subitem ?? item ?? paragraph ?? article ?? preamble;
      if (current === null)
      {
        preamble = start("preamble", null, "Preamble", block);
      }
      else
      {
        current.blocks.push(block);
      }
      continue;
    }
    if (step.kind === "article")
    {
      article = start(step.segment, null, step.label, block);
      paragraph = null;
      item = null;
      subitem = null;
    }
    else if (article === null)
    {
      // A paragraph or an item with no article above it cannot be named by its number alone.
      const current = preamble ?? start("preamble", null, "Preamble", block);
      preamble = current;
      if (current.blocks[0]?.text !== block.text) current.blocks.push(block);
    }
    else if (step.kind === "paragraph")
    {
      paragraph = start(step.segment, article, step.label, block);
      item = null;
      subitem = null;
    }
    else if (step.kind === "item")
    {
      item = start(step.segment, paragraph ?? article, step.label, block);
      subitem = null;
    }
    else
    {
      subitem = start(step.segment, item ?? paragraph ?? article, step.label, block);
    }
  }
  return open.flatMap((passage): readonly PassageToSave[] =>
  {
    const scanned = passage.blocks.some((block) => scannedPages.has(block.page));
    const head = `${passage.chain}\n`;
    const pieces = piecesOf(passage.blocks.map((block) => block.text), passageTextLimit - head.length);
    const pages = startPages(pieces, passage.blocks);
    return pieces.map((piece, index): PassageToSave => ({
      path: pieces.length === 1 ? passage.path : free(`${passage.path}/p-${String(index + 1)}`),
      parentPath: passage.parentPath,
      heading: passage.heading,
      text: `${head}${piece}`,
      scanned,
      page: pages[index] ?? 1,
    }));
  });
}

/**
 * The passages of any other document: one for each heading that has something under it, as for a page. A passage is
 * scanned when a paragraph that it holds begins on a page read by OCR.
 */
export function documentPassages(
  blocks: readonly PdfBlock[],
  scannedPages: ReadonlySet<number>,
): readonly PassageToSave[]
{
  const sections: RawSection[] = [{ level: 0, heading: null, paragraphs: [] }];
  for (const block of blocks)
  {
    if (block.level === null) sections[sections.length - 1]?.paragraphs.push(block.text);
    else sections.push({ level: block.level, heading: block.text, paragraphs: [] });
  }
  const probes = blocks.filter((block) => block.level === null && scannedPages.has(block.page)).map((block) =>
    block.text.slice(0, 40)
  );
  const passages = passagesOf(sections);
  // A passage under a heading starts with a line of the headings above it, which is not one of the blocks it holds.
  const bodies = passages.map(({ heading, text }) =>
    heading === null ? text : text.slice(text.indexOf("\n") + 1)
  );
  const pages = startPages(bodies, blocks.filter((block) => block.level === null));
  return passages.map((passage, index): PassageToSave => ({
    ...passage,
    scanned: probes.some((probe) => passage.text.includes(probe)),
    page: pages[index] ?? 1,
  }));
}

/** The passages of a PDF read as Markdown: a law by its articles, paragraphs and items, any other document by its headings. */
export function pdfPassages(
  blocks: readonly PdfBlock[],
  scannedPages: ReadonlySet<number>,
): readonly PassageToSave[]
{
  return looksLikeLaw(blocks) ? lawPassages(blocks, scannedPages) : documentPassages(blocks, scannedPages);
}

/** A title for the document: its first heading, or null. */
export function pdfTitleOf(blocks: readonly PdfBlock[]): string | null
{
  const first = blocks.find((block) => block.level !== null);
  if (first === undefined) return null;
  return slugOf(first.text) === "section" ? null : first.text.slice(0, 200);
}
