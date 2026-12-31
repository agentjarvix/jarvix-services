/** A page as a site sends it, the words that its reader gives, and whether it came almost empty. */
export interface ReadablePage
{
  readonly name: string;
  readonly html: string;
  readonly text: string;
  readonly isSparse: boolean;
}

const paragraph =
  "We fix pipes, taps and water heaters every day of the week, from eight in the morning to ten at night.";

/**
 * The same table is in the web-search capability (jarvix-capabilities) and, in jarvix-services, in providers and
 * web-browser: each has its own copy of the page reader, and a change made in only one of them fails its test. Change the
 * tables together.
 */
export const readablePages: readonly ReadablePage[] = [
  { name: "an empty page", html: "", text: "", isSparse: true },
  {
    name: "a page drawn by script",
    html:
      `<html><head><title>Shop</title></head><body><div id="root"></div><script>draw("${paragraph}")</script></body></html>`,
    text: "",
    isSparse: true,
  },
  {
    name: "a page with only a menu",
    html:
      `<body><nav><a href="/">Home</a> <a href="/contact">Contact</a></nav><div id="app"></div><script src="/app.js"></script></body>`,
    text: "Home Contact",
    isSparse: true,
  },
  {
    name: "a page that asks for scripts",
    html: `<body><noscript>${paragraph} ${paragraph}</noscript><div id="root">Loading&hellip;</div></body>`,
    text: "Loading…",
    isSparse: true,
  },
  {
    name: "a full page",
    html:
      `<html><head><style>p { color: red }</style></head><body><h1>Lima &amp; Sons</h1><p>${paragraph}</p>\n<p>${paragraph}</p></body></html>`,
    text: `Lima & Sons ${paragraph} ${paragraph}`,
    isSparse: false,
  },
];
