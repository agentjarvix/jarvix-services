/** The pages a name for a directory is served as: `/a/` and `/a/index.html` are one page. */
const indexNames: ReadonlySet<string> = new Set([
  "index.html",
  "index.htm",
  "index.php",
  "default.aspx",
  "default.htm",
]);

/** What is not a page: a link to it is never followed. */
const notPages =
  /\.(?:jpe?g|png|gif|webp|svg|ico|bmp|tiff?|pdf|docx?|xlsx?|pptx?|odt|ods|zip|rar|7z|gz|tar|mp3|mp4|m4a|avi|mov|wmv|mkv|wav|css|js|json|xml|rss|atom|md|markdown|txt|csv|woff2?|ttf|eot|exe|dmg|apk|iso)$/iu;

/**
 * The address a page is kept by: no fragment and no query, the host in lower case, and no trailing slash or index file,
 * so that every way to name a page names it once. Null for what is not a web address.
 */
export function pageAddress(address: string): string | null
{
  let url: URL;
  try
  {
    url = new URL(address);
  }
  catch
  {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const segments = url.pathname.split("/");
  const last = segments[segments.length - 1]?.toLowerCase() ?? "";
  if (indexNames.has(last)) segments.pop();
  const path = segments.join("/").replace(/\/+$/u, "");
  return `${url.protocol}//${url.host}${path === "" ? "/" : path}`;
}

/** Where a reading of a site may go: the origin of the start page, and the paths under its directory. */
export interface SiteScope
{
  readonly origin: string;
  /** The path of the start page, kept by its address. */
  readonly startPath: string;
  /** The directory the start page lives in, ending in a slash. */
  readonly directory: string;
}

/** The scope a start page gives, judged from its final address after redirects; null for what is not a web address. */
export function scopeOfStart(finalAddress: string): SiteScope | null
{
  const kept = pageAddress(finalAddress);
  if (kept === null) return null;
  const url = new URL(kept);
  const last = url.pathname.split("/").pop() ?? "";
  const directory = url.pathname === "/" ? "/" : last.includes(".")
    ? url.pathname.slice(0, url.pathname.length - last.length)
    : `${url.pathname}/`;
  return { origin: url.origin, startPath: url.pathname, directory };
}

/** The address of a link as the reading of the site keeps it, or null when the reading does not follow it. */
export function followedAddress(href: string, from: string, scope: SiteScope): string | null
{
  let url: URL;
  try
  {
    url = new URL(href, from);
  }
  catch
  {
    return null;
  }
  if (url.search !== "" || url.origin !== scope.origin || notPages.test(url.pathname)) return null;
  const kept = pageAddress(url.toString());
  if (kept === null) return null;
  const path = new URL(kept).pathname;
  return path === scope.startPath || path.startsWith(scope.directory) ? kept : null;
}

/** Whether a page the reading reached, after redirects, is inside the scope. */
export function insideScope(address: string, scope: SiteScope): boolean
{
  const kept = pageAddress(address);
  if (kept === null) return false;
  const url = new URL(kept);
  return url.origin === scope.origin
    && (url.pathname === scope.startPath || url.pathname.startsWith(scope.directory));
}
