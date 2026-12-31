import { type DefaultTreeAdapterMap, parse } from "parse5";

/** The words of a page, without what nobody reads in it: scripts, styles, templates, drawings and the head. */
export function readableHtml(html: string): string
{
  const root = parse(html);
  const pending: DefaultTreeAdapterMap["node"][] = [root];
  const text: string[] = [];
  while (pending.length > 0)
  {
    const node = pending.pop();
    if (node === undefined) break;
    if (
      "tagName" in node && ["script", "style", "noscript", "template", "svg", "head"].includes(node.tagName)
    ) continue;
    if ("value" in node) text.push(node.value);
    if ("childNodes" in node) pending.push(...[...node.childNodes].reverse());
  }
  return text.join(" ").replace(/\s+/gu, " ").trim();
}
