import { expect, it } from "vitest";
import { publicAddress, readableHtml } from "../src/infrastructure/web/public-page-reader.ts";

it.each([
  "127.0.0.1",
  "10.1.2.3",
  "169.254.169.254",
  "192.168.1.1",
  "::1",
  "::ffff:127.0.0.1",
  "fc00::1",
  "2001:db8::1",
])("rejects non-public %s", (address) =>
{
  expect(publicAddress(address)).toBe(false);
});

it.each(["8.8.8.8", "2606:4700:4700::1111"])("accepts public %s", (address) =>
{
  expect(publicAddress(address)).toBe(true);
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
  const { readPublicPage } = await import("../src/infrastructure/web/public-page-reader.ts");
  const address = "http://127.0.0.1/private";
  await expect(readPublicPage(address, { timeoutMs: 1000, maxBytes: 1024, maxRedirects: 3 })).resolves
    .toEqual(
      { text: null, failure: "BLOCKED" },
    );
});

it("rejects URLs containing credentials before connecting", async () =>
{
  const { readPublicPage } = await import("../src/infrastructure/web/public-page-reader.ts");
  const address = "https://user:secret@example.org/";
  await expect(readPublicPage(address, { timeoutMs: 1000, maxBytes: 1024, maxRedirects: 3 })).resolves
    .toEqual(
      { text: null, failure: "BLOCKED" },
    );
});
