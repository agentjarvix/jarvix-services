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

/** The files a site's pages link to that are read as documents of the site; the other kinds in `notPages` are not. */
const linkedFiles = /\.(?:pdf|docx|xlsx)$/iu;

/** Whether an address says, by how it ends, that it is a file that is read and not a page. */
export function isFileAddress(address: string): boolean
{
  return linkedFiles.test(new URL(address).pathname);
}

/**
 * The group key that the queue of a round gives to a file instead of to a kind of page: not a web address, so that it can
 * never be one. Rows with it are read by the files' lane, one at a time, and never by the pages' turns.
 */
export const siteFileGroup = "file";

/** Names of a query that only ever hold a session, a secret or where a visit came from: they never say which page it is. */
const droppedNames: ReadonlySet<string> = new Set([
  "phpsessid",
  "jsessionid",
  "sessionid",
  "session_id",
  "sid",
  "token",
  "access_token",
  "id_token",
  "refresh_token",
  "auth",
  "jwt",
  "password",
  "pwd",
  "signature",
  "sig",
  "nonce",
  "fbclid",
  "gclid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "_ga",
]);
const droppedPrefixes: readonly string[] = ["utm_", "x-amz-"];

/** Names that say which page it is on some sites (`?ticket=481`) and hold a secret on others: the value tells. */
const doubtfulNames: ReadonlySet<string> = new Set(["code", "key", "state", "ticket"]);

function decoded(text: string): string
{
  try
  {
    return decodeURIComponent(text.replaceAll("+", " "));
  }
  catch
  {
    return text;
  }
}

/** Long, of the characters that keys are made of, and of more than one kind of them. In doubt, it is a secret. */
function looksSecret(value: string): boolean
{
  if (value.length < 20 || !/^[A-Za-z0-9._~+/=-]+$/u.test(value)) return false;
  return [/[a-z]/u, /[A-Z]/u, /[0-9]/u].filter((kind) => kind.test(value)).length >= 2;
}

/** The query that says which page it is, by the order of its names; empty when nothing of it does. */
function pageQuery(query: string): string
{
  const kept = query.split("&").filter((piece) => piece !== "").map((piece) =>
  {
    const [name = "", ...rest] = piece.split("=");
    return { piece, name: decoded(name).toLowerCase(), value: rest.join("=") };
  }).filter(({ name, value }) =>
    !droppedNames.has(name)
    && !droppedPrefixes.some((prefix) => name.startsWith(prefix))
    // As written too: a plus sign in a key is not a space.
    && !(doubtfulNames.has(name) && (looksSecret(value) || looksSecret(decoded(value))))
  );
  kept.sort((one, other) => one.name < other.name ? -1 : one.name > other.name ? 1 : 0);
  return kept.length === 0 ? "" : `?${kept.map(({ piece }) => piece).join("&")}`;
}

/** The fragment of a page that a script draws by it, as `#/alunos/12`; empty for one that is only a place in the page. */
function pageRoute(hash: string): string
{
  if (!hash.startsWith("#/") && !hash.startsWith("#!")) return "";
  const [route = "", ...query] = hash.split("?");
  return `${route}${pageQuery(query.join("?"))}`;
}

/**
 * The address a page is kept by: no fragment unless it is the page's route, the host in lower case, no trailing slash or index file, and of the query
 * only what may say which page it is, so that every way to name a page names it once and no session or secret is kept.
 * Null for what is not a web address.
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
  const segments = url.pathname.replace(/;jsessionid=[^/;]*/giu, "").split("/");
  const last = segments[segments.length - 1]?.toLowerCase() ?? "";
  if (indexNames.has(last)) segments.pop();
  const path = segments.join("/").replace(/\/+$/u, "");
  return `${url.protocol}//${url.host}${path === "" ? "/" : path}${pageQuery(url.search.slice(1))}${
    pageRoute(url.hash)
  }`;
}

/** Which kind of page an address is, for taking turns between kinds: the origin, the path with each all-digit part as `*`, and the names (never the values) of the query, in order. */
export function groupKeyOf(address: string): string
{
  let url: URL;
  try
  {
    url = new URL(address);
  }
  catch
  {
    return address.slice(0, 2000);
  }
  const wild = (path: string): string =>
    path.split("/").map((part) => /^\d+$/u.test(part) ? "*" : part).join("/");
  const names = (query: string): string =>
  {
    const found = [
      ...new Set(
        query.split("&").filter((piece) => piece !== "").map((piece) =>
          decoded(piece.split("=")[0] ?? "").toLowerCase()
        ),
      ),
    ].sort();
    return found.length === 0 ? "" : `?${found.join("&")}`;
  };
  const [route = "", ...routeQuery] = url.hash.split("?");
  const scripted = url.hash.startsWith("#/") || url.hash.startsWith("#!")
    ? `${wild(route)}${names(routeQuery.join("?"))}`
    : "";
  return `${url.origin}${wild(url.pathname)}${names(url.search.slice(1))}${scripted}`.slice(0, 2000);
}

/** The address of a page that is read by its request: the fragment never reaches the site. */
export function requestedAddress(address: string): string | null
{
  return pageAddress(address.split("#")[0] ?? address);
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
  if (url.origin !== scope.origin || notPages.test(url.pathname)) return null;
  const kept = requestedAddress(url.toString());
  if (kept === null) return null;
  const path = new URL(kept).pathname;
  return path === scope.startPath || path.startsWith(scope.directory) ? kept : null;
}

/** The address of a PDF, Word or Excel file that a link names, inside the scope of the site; null for any other link. */
export function linkedFileAddress(href: string, from: string, scope: SiteScope): string | null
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
  if (url.origin !== scope.origin || !linkedFiles.test(url.pathname)) return null;
  const kept = requestedAddress(url.toString());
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
