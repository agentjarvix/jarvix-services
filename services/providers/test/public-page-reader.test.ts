import { expect, it } from "vitest";
import { publicAddress, readableHtml } from "../src/infrastructure/web-search/public-page-reader.ts";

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

it("preserves the search excerpt when an address is blocked", async () =>
{
  const { readPublicPage } = await import("../src/infrastructure/web-search/public-page-reader.ts");
  const result = { title: "Result", url: "http://127.0.0.1/private", content: "excerpt" };
  await expect(readPublicPage(result, { timeoutMs: 1000, maxBytes: 1024, maxRedirects: 3 })).resolves.toEqual(
    { text: "excerpt", failure: "BLOCKED" },
  );
});

it("rejects URLs containing credentials before connecting", async () =>
{
  const { readPublicPage } = await import("../src/infrastructure/web-search/public-page-reader.ts");
  const result = { title: "Result", url: "https://user:secret@example.org/", content: "excerpt" };
  await expect(readPublicPage(result, { timeoutMs: 1000, maxBytes: 1024, maxRedirects: 3 })).resolves.toEqual(
    { text: "excerpt", failure: "BLOCKED" },
  );
});
