import { describe, expect, it } from "vitest";
import { isAllowedRequest, isOpenableAddress } from "../src/domain/services/request-address.ts";
import { nonPublicAddresses } from "./non-public-addresses.ts";

describe("The address of a page", () =>
{
  it.each([
    "https://example.test/",
    "http://example.test:80/a?b=c#d",
    "https://example.test:443/a?b=c#d",
    "https://sub.dominio.com.br/page",
    "http://8.8.8.8/",
    "http://[2606:4700:4700::1111]/",
  ])("opens %s", (address) =>
  {
    expect(isOpenableAddress(address)).toBe(true);
  });

  it.each([
    "file:///etc/passwd",
    "ftp://example.test/",
    "javascript:alert(1)",
    "data:text/html,<p>x</p>",
    "https://user:secret@example.test/",
    "http://example.test:8080/",
    "https://example.test:22/",
    "http://localhost/",
    "http://localhost:3000/mcp",
    "http://servico/",
    "http://servico.jarvix.svc/",
    "http://jarvix-services-knowledge-base.jarvix.svc.cluster.local:3000/",
    "http://impressora.local/",
    "http://painel.internal/",
    "http://127.0.0.1/",
    "http://10.0.0.5/",
    "http://169.254.169.254/latest/meta-data/",
    "http://192.168.0.1/",
    "http://100.64.0.1/",
    "http://[::1]/",
    "http://[fd00::1]/",
    "http://[::ffff:10.0.0.1]/",
    "http://2130706433/",
    "not an address",
    "",
  ])("does not open %s", (address) =>
  {
    expect(isOpenableAddress(address)).toBe(false);
  });
});

describe("The requests a page makes while it draws itself", () =>
{
  it.each(nonPublicAddresses)("opens no page at %s and lets no request reach it", (address) =>
  {
    const url = `http://${address.includes(":") ? `[${address}]` : address}/`;
    expect([isOpenableAddress(url), isAllowedRequest(url)]).toEqual([false, false]);
  });

  it("lets out web addresses of the open internet and inline data, and nothing else", () =>
  {
    expect(isAllowedRequest("https://cdn.example.test/app.js")).toBe(true);
    expect(isAllowedRequest("data:image/png;base64,AAAA")).toBe(true);
    expect(isAllowedRequest("blob:https://example.test/1234")).toBe(true);
    expect(isAllowedRequest("about:blank")).toBe(true);
    expect(isAllowedRequest("http://10.0.0.5/admin")).toBe(false);
    expect(isAllowedRequest("http://169.254.169.254/")).toBe(false);
    expect(isAllowedRequest("file:///etc/hosts")).toBe(false);
    expect(isAllowedRequest("ws://localhost:9222/")).toBe(false);
    expect(isAllowedRequest("%%%")).toBe(false);
  });
});
