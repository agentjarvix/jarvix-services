import { defaultTreeAdapter, type DefaultTreeAdapterTypes } from "parse5";

export type HtmlElement = DefaultTreeAdapterTypes.Element;
export type HtmlParent = DefaultTreeAdapterTypes.ParentNode;
export type HtmlChild = DefaultTreeAdapterTypes.ChildNode;

/** What a page never says to a reader: scripts and styles, and parts that are there to move around or to act. */
const silentTags: ReadonlySet<string> = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "iframe",
  "svg",
  "nav",
  "aside",
  "form",
  "head",
  "object",
  "embed",
  "canvas",
  "select",
  "textarea",
  "button",
]);

const displayNone = /display\s*:\s*none/iu;

/** The children of a node, in order. */
export function childrenOf(node: HtmlParent): readonly HtmlChild[]
{
  return defaultTreeAdapter.getChildNodes(node);
}

/** The element a child is, or null for text, comments and the like. */
export function elementOf(child: HtmlChild): HtmlElement | null
{
  return defaultTreeAdapter.isElementNode(child) ? child : null;
}

/** The text a child is, or null for an element, a comment and the like. */
export function textOfChild(child: HtmlChild): string | null
{
  return defaultTreeAdapter.isTextNode(child) ? defaultTreeAdapter.getTextNodeContent(child) : null;
}

export function tagOf(element: HtmlElement): string
{
  return defaultTreeAdapter.getTagName(element);
}

export function attributeOf(element: HtmlElement, name: string): string | null
{
  return defaultTreeAdapter.getAttrList(element).find((attribute) => attribute.name === name)?.value ?? null;
}

/** Text as the passages keep it: composed, with every run of space as one space. */
export function normalizeText(text: string): string
{
  return text.normalize("NFC").replace(/\s+/gu, " ").trim();
}

/** An element the page itself hides: a reader does not see it, so the agent does not quote it. */
export function isHidden(element: HtmlElement): boolean
{
  if (attributeOf(element, "hidden") !== null) return true;
  if (attributeOf(element, "aria-hidden")?.toLowerCase() === "true") return true;
  return displayNone.test(attributeOf(element, "style") ?? "");
}

/** The element is not read at all: it says nothing, or it is hidden. */
export function isSilent(element: HtmlElement): boolean
{
  return silentTags.has(tagOf(element)) || isHidden(element);
}

/** The text of an element and what is inside it, with no structure, apart from what is silent and, if asked, links. */
export function plainText(parent: HtmlParent, skipLinks = false): string
{
  const parts: string[] = [];
  collectText(parent, skipLinks, parts);
  return normalizeText(parts.join(""));
}

function collectText(parent: HtmlParent, skipLinks: boolean, parts: string[]): void
{
  for (const child of childrenOf(parent))
  {
    const text = textOfChild(child);
    if (text !== null)
    {
      parts.push(text);
      continue;
    }
    const element = elementOf(child);
    if (element === null || isSilent(element) || (skipLinks && tagOf(element) === "a")) continue;
    parts.push(" ");
    collectText(element, skipLinks, parts);
    parts.push(" ");
  }
}

/** The outermost elements with one of these names, in the order of the page; it does not look inside one it found. */
export function outermost(parent: HtmlParent, names: ReadonlySet<string>): readonly HtmlElement[]
{
  const found: HtmlElement[] = [];
  for (const child of childrenOf(parent))
  {
    const element = elementOf(child);
    if (element === null) continue;
    if (names.has(tagOf(element))) found.push(element);
    else found.push(...outermost(element, names));
  }
  return found;
}

/** The first element with this name, looking inside everything. */
export function firstNamed(parent: HtmlParent, name: string): HtmlElement | null
{
  for (const child of childrenOf(parent))
  {
    const element = elementOf(child);
    if (element === null) continue;
    if (tagOf(element) === name) return element;
    const inside = firstNamed(element, name);
    if (inside !== null) return inside;
  }
  return null;
}

/** The address of every link of the page, in the order of the page, hidden and menu ones too: they are how pages are found. */
export function hrefsOf(root: HtmlParent): readonly string[]
{
  const hrefs: string[] = [];
  // A page may nest without limit: this walk keeps its own stack and does not use the program's.
  const pending: HtmlParent[] = [root];
  for (let next = pending.pop(); next !== undefined; next = pending.pop())
  {
    const elements = childrenOf(next).map(elementOf).filter((element) => element !== null);
    for (const element of [...elements].reverse()) pending.push(element);
    if (next !== root && "tagName" in next && tagOf(next) === "a")
    {
      const href = attributeOf(next, "href");
      if (href !== null) hrefs.push(href);
    }
  }
  return hrefs;
}
