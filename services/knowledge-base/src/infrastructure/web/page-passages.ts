import type { PassageToSave } from "../../domain/repositories/i-knowledge-repository.ts";
import type { RawSection } from "./html-sections.ts";

/** The most a passage's text carries: a longer section is cut at its paragraphs. */
export const passageTextLimit = 2400;

const longestSlug = 60;
const chainSeparator = " › ";

/** The paths a page reserves for what is not under a heading: a heading with that name takes the next free one. */
export const factsPath = "facts";
export const footerPath = "footer";

/** A heading's name as a path segment: lower case, no accents, letters and digits only. */
export function slugOf(heading: string): string
{
  const slug = heading.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/gu, "-")
    .replace(
      /^-+|-+$/gu,
      "",
    ).slice(0, longestSlug).replace(/-+$/u, "");
  return slug === "" ? "section" : slug;
}

/** Paragraphs in pieces that fit the limit with the text that goes ahead of them; one paragraph that does not is cut at a space. */
export function piecesOf(paragraphs: readonly string[], room: number): readonly string[]
{
  const pieces: string[] = [];
  let current = "";
  const add = (paragraph: string): void =>
  {
    if (current !== "" && current.length + 1 + paragraph.length > room)
    {
      pieces.push(current);
      current = "";
    }
    current = current === "" ? paragraph : `${current}\n${paragraph}`;
  };
  for (const paragraph of paragraphs)
  {
    let rest = paragraph;
    while (rest.length > room)
    {
      const space = rest.lastIndexOf(" ", room);
      const end = space > room / 2 ? space : room;
      add(rest.slice(0, end).trimEnd());
      pieces.push(current);
      current = "";
      rest = rest.slice(end).trimStart();
    }
    if (rest !== "") add(rest);
  }
  if (current !== "") pieces.push(current);
  return pieces;
}

/** A heading above what is being read: its path, and the first passage that says what is under it. */
interface Above
{
  readonly level: number;
  readonly heading: string;
  readonly path: string;
  anchor: string | null;
}

/**
 * The passages of a page: one for each heading that has something under it, named by the heading's text and not by its
 * place, so that a section keeps its path when the page changes above it; text with no heading is named by place. Each
 * passage starts with the headings above it, so that a search for the subject finds a paragraph that never names it.
 */
export function passagesOf(sections: readonly RawSection[]): readonly PassageToSave[]
{
  const passages: PassageToSave[] = [];
  const used = new Set<string>([factsPath, footerPath]);
  const above: Above[] = [];
  let loose = 0;
  const free = (base: string): string =>
  {
    let path = base;
    for (let copy = 2; used.has(path); copy += 1) path = `${base}#${String(copy)}`;
    used.add(path);
    return path;
  };
  for (const section of sections)
  {
    if (section.paragraphs.length === 0 && section.heading === null) continue;
    if (section.heading === null)
    {
      for (const piece of piecesOf(section.paragraphs, passageTextLimit))
      {
        loose += 1;
        passages.push({
          path: free(`p-${String(loose)}`),
          parentPath: null,
          heading: null,
          text: piece,
          scanned: false,
        });
      }
      continue;
    }
    while (above.length > 0 && (above[above.length - 1]?.level ?? 0) >= section.level) above.pop();
    const parent = above[above.length - 1];
    const path = free(
      parent === undefined ? slugOf(section.heading) : `${parent.path}/${slugOf(section.heading)}`,
    );
    const entry: Above = { level: section.level, heading: section.heading, path, anchor: null };
    const nearest = [...above].reverse().find((candidate) => candidate.anchor !== null)?.anchor ?? null;
    above.push(entry);
    if (section.paragraphs.length === 0) continue;
    const chain = above.map((candidate) => candidate.heading).join(chainSeparator);
    const pieces = piecesOf(section.paragraphs, passageTextLimit - chain.length - 1);
    pieces.forEach((piece, index) =>
    {
      const piecePath = pieces.length === 1 ? path : `${path}/p-${String(index + 1)}`;
      if (index === 0) entry.anchor = piecePath;
      passages.push({
        path: pieces.length === 1 ? path : free(piecePath),
        parentPath: nearest,
        heading: section.heading,
        text: `${chain}\n${piece}`,
        scanned: false,
      });
    });
  }
  return passages;
}
