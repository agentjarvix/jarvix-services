import { expect, it } from "vitest";
import { readableHtml, readPublicPage } from "../src/infrastructure/web/public-page-reader.ts";
import { nonPublicAddresses } from "./non-public-addresses.ts";

it.each(nonPublicAddresses)("does not read a page at %s", async (address) =>
{
  const url = `http://${address.includes(":") ? `[${address}]` : address}/`;
  await expect(readPublicPage(url, { timeoutMs: 1000, maxBytes: 1024, maxRedirects: 0 })).resolves.toEqual(
    { text: null, failure: "BLOCKED" },
  );
});

it("extracts readable text without script, style, or hidden executable content", () =>
{
  expect(
    readableHtml(
      "<html><head><script>secret</script><style>hidden</style></head><body><p>Hello &amp; bye</p><p>Next</p></body></html>",
    ),
  ).toBe("Hello & bye Next");
});

it("gives no text when an address is blocked", async () =>
{
  const address = "http://127.0.0.1/private";
  await expect(readPublicPage(address, { timeoutMs: 1000, maxBytes: 1024, maxRedirects: 3 })).resolves
    .toEqual(
      { text: null, failure: "BLOCKED" },
    );
});

it("rejects URLs containing credentials before connecting", async () =>
{
  const address = "https://user:secret@example.org/";
  await expect(readPublicPage(address, { timeoutMs: 1000, maxBytes: 1024, maxRedirects: 3 })).resolves
    .toEqual(
      { text: null, failure: "BLOCKED" },
    );
});
