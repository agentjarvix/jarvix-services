import { describe, expect, it } from "vitest";
import {
  followedAddress,
  insideScope,
  pageAddress,
  scopeOfStart,
} from "../src/domain/services/site-addresses.ts";
import { decodeHtml } from "../src/infrastructure/web/html-decoder.ts";
import { readPage } from "../src/infrastructure/web/html-page-reader.ts";

function missing(): never
{
  throw new Error("The scope was not made");
}

describe("the address a page is kept by", () =>
{
  it("names a page once however it is written", () =>
  {
    const names = [
      "https://Exemplo.com.br/servicos/",
      "https://exemplo.com.br/servicos",
      "https://exemplo.com.br/servicos/index.html",
      "https://exemplo.com.br:443/servicos/#horarios",
      "https://exemplo.com.br/servicos/?utm=1",
    ];
    expect(new Set(names.map(pageAddress))).toEqual(new Set(["https://exemplo.com.br/servicos"]));
    expect(pageAddress("https://exemplo.com.br")).toBe("https://exemplo.com.br/");
    expect(pageAddress("https://exemplo.com.br/index.php")).toBe("https://exemplo.com.br/");
    expect(pageAddress("ftp://exemplo.com.br/")).toBeNull();
    expect(pageAddress("not an address")).toBeNull();
  });
});

describe("where the reading of a site may go", () =>
{
  const home = scopeOfStart("https://www.exemplo.com.br/");
  const section = scopeOfStart("https://www.exemplo.com.br/prefeitura/index.html");
  const bare = scopeOfStart("https://www.exemplo.com.br/prefeitura");

  it("takes the origin from the start page as it ended after redirects", () =>
  {
    expect(home?.origin).toBe("https://www.exemplo.com.br");
    expect(followedAddress("/contato", "https://www.exemplo.com.br/", home ?? missing())).toBe(
      "https://www.exemplo.com.br/contato",
    );
    expect(
      followedAddress("https://exemplo.com.br/contato", "https://www.exemplo.com.br/", home ?? missing()),
    )
      .toBeNull();
  });

  it("follows only pages under the directory of the start page, and the start page itself", () =>
  {
    for (const scope of [section, bare])
    {
      expect(scope?.directory).toBe("/prefeitura/");
      expect(
        followedAddress("secretarias/saude", "https://www.exemplo.com.br/prefeitura/", scope ?? missing()),
      )
        .toBe(
          "https://www.exemplo.com.br/prefeitura/secretarias/saude",
        );
      expect(followedAddress("/contato", "https://www.exemplo.com.br/prefeitura/", scope ?? missing()))
        .toBeNull();
      expect(followedAddress("/prefeitura2/x", "https://www.exemplo.com.br/prefeitura/", scope ?? missing()))
        .toBeNull();
    }
    expect(followedAddress("/prefeitura", "https://www.exemplo.com.br/", bare ?? missing())).toBe(
      "https://www.exemplo.com.br/prefeitura",
    );
  });

  it("drops links with a query, links that are not pages, other schemes and what is not an address", () =>
  {
    const scope = home ?? missing();
    const from = "https://www.exemplo.com.br/";
    expect(followedAddress("/agenda?mes=12", from, scope)).toBeNull();
    for (const file of [
      "/logo.png",
      "/lei.pdf",
      "/tabela.XLSX",
      "/site.css",
      "/feed.xml",
      "/video.mp4",
      "/docs/start.md",
      "/llms.txt",
      "/precos.csv",
    ])
    {
      expect(followedAddress(file, from, scope)).toBeNull();
    }
    expect(followedAddress("mailto:a@b.test", from, scope)).toBeNull();
    expect(followedAddress("javascript:void(0)", from, scope)).toBeNull();
    expect(followedAddress("tel:+5511", from, scope)).toBeNull();
    expect(followedAddress("http://[bad", from, scope)).toBeNull();
    expect(followedAddress("/sobre#equipe", from, scope)).toBe("https://www.exemplo.com.br/sobre");
  });

  it("judges where a page ended after a redirect by the same scope", () =>
  {
    expect(insideScope("https://www.exemplo.com.br/prefeitura/x", section ?? missing())).toBe(true);
    expect(insideScope("https://www.exemplo.com.br/outra", section ?? missing())).toBe(false);
    expect(insideScope("https://outro.test/prefeitura/x", section ?? missing())).toBe(false);
  });
});

describe("the text of a page's bytes", () =>
{
  const latin1 = Buffer.from("Atenção às crianças", "latin1");

  it("reads the character set the server names", () =>
  {
    expect(decodeHtml(latin1, "text/html; charset=ISO-8859-1")).toBe("Atenção às crianças");
    expect(decodeHtml(new TextEncoder().encode("Atenção"), "text/html; charset=utf-8")).toBe("Atenção");
  });

  it("reads the character set the page names when the server does not, and UTF-8 when nobody does", () =>
  {
    const page = Buffer.from(`<meta charset="windows-1252"><p>Atenção`, "latin1");
    expect(decodeHtml(page, "text/html")).toContain("Atenção");
    expect(decodeHtml(new TextEncoder().encode("<p>Atenção"), null)).toBe("<p>Atenção");
    expect(decodeHtml(new TextEncoder().encode("<p>Atenção"), "text/html; charset=nonsense-9")).toBe(
      "<p>Atenção",
    );
  });
});

describe("a page that nests without limit", () =>
{
  it("is read, or refused as too nested, and never takes the program down", () =>
  {
    const html = `<html><body>${"<div>".repeat(50_000)}Aberto todos os dias${
      "</div>".repeat(50_000)
    }<a href="/x">x</a></body></html>`;
    try
    {
      const read = readPage(html, "portuguese");
      expect(read.passages.map((passage) => passage.text).join(" ")).toContain("Aberto todos os dias");
    }
    catch (error)
    {
      expect(error).toBeInstanceOf(RangeError);
    }
  });

  it("finds the links of a deeply nested page without the program's stack", () =>
  {
    const html = `<html><body>${"<div>".repeat(50_000)}<a href="/fundo">fundo</a>${
      "</div>".repeat(50_000)
    }</body></html>`;
    try
    {
      expect(readPage(html, "portuguese").hrefs).toEqual(["/fundo"]);
    }
    catch (error)
    {
      expect(error).toBeInstanceOf(RangeError);
    }
  });
});
