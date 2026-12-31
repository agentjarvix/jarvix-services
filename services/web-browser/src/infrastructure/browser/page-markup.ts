import type { Page } from "playwright-core";

/**
 * The page as HTML for the Knowledge Base to read, with only what its reading uses: the elements with their text, the
 * structured data of a business, and whether a part is hidden. Nothing else leaves the browser: no script, no style, no
 * box at all (typed text, hidden fields, chosen options and ticks), no comment, and no attribute, where sites put tokens.
 * Null when it passes the size, because a page cut short would teach a part of it.
 */
export async function pageMarkup(page: Page, maxBytes: number): Promise<string | null>
{
  const markup = await page.evaluate((): string =>
  {
    const root = document.documentElement.cloneNode(true);
    if (!(root instanceof Element)) return "";
    const unread =
      "script:not([type='application/ld+json' i]), style, noscript, template, iframe, object, embed, "
      + "svg, canvas, link, meta, base, input, textarea, select, datalist, button";
    for (const element of root.querySelectorAll(unread)) element.remove();
    const comments = document.createNodeIterator(root, NodeFilter.SHOW_COMMENT);
    const found: Node[] = [];
    for (let next = comments.nextNode(); next !== null; next = comments.nextNode()) found.push(next);
    for (const comment of found) comment.parentNode?.removeChild(comment);
    for (const element of [root, ...root.querySelectorAll("*")])
    {
      const isHidden = element.hasAttribute("hidden")
        || element.getAttribute("aria-hidden")?.toLowerCase() === "true"
        || /display\s*:\s*none/iu.test(element.getAttribute("style") ?? "");
      for (const name of element.getAttributeNames())
      {
        if (element.tagName !== "SCRIPT" || name !== "type") element.removeAttribute(name);
      }
      if (isHidden) element.setAttribute("hidden", "");
    }
    return `<!DOCTYPE html>${root.outerHTML}`;
  });
  // It travels inside JSON, which is what the other side measures.
  return Buffer.byteLength(JSON.stringify(markup)) > maxBytes ? null : markup;
}
