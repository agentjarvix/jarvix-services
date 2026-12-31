import type { Page } from "playwright-core";

/** A page as text for the agent: what a person reads, with a number on each place that can be used. */
export interface PageSnapshot
{
  readonly text: string;
  /** The same page without the numbers and without what is in the boxes: it changes only when the page says something else. */
  readonly plain: string;
  /** The last number given; the numbers belong to this page only. */
  readonly refs: number;
  /** The label of each number, in order: the first is of number 1. */
  readonly labels: readonly string[];
}

/** What the page gives back from inside the browser, before the size is judged. */
interface DrawnSnapshot
{
  readonly text: string;
  readonly plain: string;
  readonly refs: number;
  readonly labels: readonly string[];
  readonly tooLarge: boolean;
}

/**
 * Reads the page the way a person sees it: the visible text, and for links, boxes, choices and buttons a number written on
 * the element itself (`data-jx-ref`) and in the text, so that an action names a place and never a selector. The numbers
 * start again at each page. A password box is listed with no value. The text is null when it passes the size, because a
 * page cut short could hide a part of a form.
 */
export async function snapshotPage(page: Page, maxChars: number): Promise<PageSnapshot | null>
{
  const drawn = await page.evaluate((limit: number): DrawnSnapshot =>
  {
    for (const old of document.querySelectorAll("[data-jx-ref]")) old.removeAttribute("data-jx-ref");
    const skipped = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "SVG", "CANVAS", "IFRAME"]);
    const parts: string[] = [];
    const plainParts: string[] = [];
    const labels: string[] = [];
    let count = 0;
    let length = 0;
    let tooLarge = false;
    const push = (piece: string, plain = piece): void =>
    {
      length += piece.length;
      if (length > limit) tooLarge = true;
      else
      {
        parts.push(piece);
        plainParts.push(plain);
      }
    };
    const clean = (value: string | null | undefined, max = 80): string =>
      (value ?? "").replace(/\s+/gu, " ").trim().slice(0, max);
    const labelOf = (element: HTMLElement): string =>
    {
      const label = element instanceof HTMLInputElement
          || element instanceof HTMLSelectElement
          || element instanceof HTMLTextAreaElement
        ? element.labels?.[0]
        : undefined;
      // A label that wraps its box holds the box's own text too (a choice's options): only the words of the label count.
      const copy = label?.cloneNode(true);
      if (copy instanceof HTMLElement)
      {
        for (const control of copy.querySelectorAll("select, input, textarea, button")) control.remove();
      }
      const labelled = copy?.textContent;
      const candidates: (string | null | undefined)[] = [
        element.getAttribute("aria-label"),
        labelled,
        element.getAttribute("placeholder"),
        element.getAttribute("title"),
        element.getAttribute("name"),
        element.innerText,
        // What was typed in a password box is never its label.
        element instanceof HTMLInputElement && element.type !== "password" ? element.value : "",
      ];
      for (const candidate of candidates)
      {
        const text = clean(candidate);
        if (text !== "") return text;
      }
      return "";
    };
    const shown = (element: Element): boolean =>
    {
      const style = getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden") return false;
      return element.getClientRects().length > 0 || element.tagName === "OPTION";
    };
    // A link that goes nowhere by itself, only by a script on its click, is words of the page and not a place.
    const isNavigable = (link: HTMLAnchorElement): boolean =>
    {
      const href = link.getAttribute("href")?.trim() ?? "";
      return href !== "" && href !== "#" && /^https?:$/u.test(link.protocol);
    };
    const mark = (element: HTMLElement): number =>
    {
      count += 1;
      labels.push(labelOf(element));
      element.setAttribute("data-jx-ref", String(count));
      return count;
    };
    const walk = (node: Node, depth: number): void =>
    {
      if (tooLarge || depth > 300) return;
      if (node.nodeType === Node.TEXT_NODE)
      {
        const text = clean(node.textContent, 5000);
        if (text !== "") push(`${text} `);
        return;
      }
      if (!(node instanceof HTMLElement) || skipped.has(node.tagName.toUpperCase()) || !shown(node)) return;
      if (node instanceof HTMLAnchorElement && isNavigable(node))
      {
        const target = new URL(node.href, location.href);
        const label = labelOf(node);
        push(
          `[${String(mark(node))} link "${label}" -> ${target.host}${target.pathname}${target.search}] `,
          `${label} `,
        );
        return;
      }
      if (node instanceof HTMLInputElement)
      {
        if (node.type === "hidden") return;
        const number = mark(node);
        if (node.type === "password") push(`[${String(number)} password box "${labelOf(node)}"] `, "");
        else if (node.type === "checkbox" || node.type === "radio")
        {
          push(
            `[${String(number)} ${node.type} "${labelOf(node)}" ${node.checked ? "checked" : "unchecked"}] `,
            "",
          );
        }
        else if (node.type === "submit" || node.type === "button" || node.type === "image")
        {
          push(`[${String(number)} button "${labelOf(node)}"] `, "");
        }
        else push(`[${String(number)} box "${labelOf(node)}" = "${clean(node.value)}"] `, "");
        return;
      }
      if (node instanceof HTMLTextAreaElement)
      {
        push(`[${String(mark(node))} box "${labelOf(node)}" = "${clean(node.value)}"] `, "");
        return;
      }
      if (node instanceof HTMLSelectElement)
      {
        const options = [...node.options].map((option) => clean(option.label || option.text)).slice(0, 50);
        const chosen = [...node.selectedOptions].map((option) => clean(option.label || option.text));
        push(
          `[${String(mark(node))} choice "${labelOf(node)}" options: ${options.join(" | ")}; chosen: ${
            chosen.join(" | ")
          }] `,
          "",
        );
        return;
      }
      if (node instanceof HTMLButtonElement || node.getAttribute("role") === "button")
      {
        push(`[${String(mark(node))} button "${labelOf(node)}"] `, "");
        return;
      }
      const display = getComputedStyle(node).display;
      const breaks = display !== "inline" && display !== "inline-block" && display !== "contents";
      if (breaks) push("\n");
      for (const child of node.childNodes) walk(child, depth + 1);
      if (breaks) push("\n");
    };
    const title = clean(document.title, 200);
    push(`Page: ${title} (${location.host}${location.pathname})\n`, `${title}\n`);
    walk(document.body, 0);
    const joined = (pieces: readonly string[]): string =>
      pieces.join("").replace(/[ \t]+\n/gu, "\n").replace(/\n{3,}/gu, "\n\n").trim();
    return { text: joined(parts), plain: joined(plainParts), refs: count, labels, tooLarge };
  }, maxChars);
  return drawn.tooLarge
    ? null
    : { text: drawn.text, plain: drawn.plain, refs: drawn.refs, labels: drawn.labels };
}
