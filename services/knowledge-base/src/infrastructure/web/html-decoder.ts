const headerCharset = /charset\s*=\s*["']?([\w:.-]+)/iu;

/** The first bytes of a page are read as plain letters to find the character set it names, as a browser does. */
const sniffedBytes = 2048;

function decoderFor(label: string | undefined): TextDecoder
{
  try
  {
    return new TextDecoder(label ?? "utf-8");
  }
  catch
  {
    return new TextDecoder("utf-8");
  }
}

/**
 * The text of a page's bytes: in the character set that the server says, or else the page's own `meta`, or else UTF-8.
 * Many older sites still send ISO-8859-1 or Windows-1252, and read as UTF-8 their accents would be lost.
 */
export function decodeHtml(body: Uint8Array, contentType: string | null): string
{
  const fromHeader = headerCharset.exec(contentType ?? "")?.[1];
  if (fromHeader !== undefined) return decoderFor(fromHeader).decode(body);
  const head = new TextDecoder("latin1").decode(body.subarray(0, sniffedBytes));
  return decoderFor(headerCharset.exec(head)?.[1]).decode(body);
}
