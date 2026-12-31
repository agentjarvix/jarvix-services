import { describe, expect, it } from "vitest";
import {
  followedAddress,
  groupKeyOf,
  insideScope,
  linkedFileAddress,
  pageAddress,
  requestedAddress,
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
      "https://exemplo.com.br/servicos/?utm_source=x&fbclid=y",
    ];
    expect(new Set(names.map(pageAddress))).toEqual(new Set(["https://exemplo.com.br/servicos"]));
    expect(pageAddress("https://exemplo.com.br")).toBe("https://exemplo.com.br/");
    expect(pageAddress("https://exemplo.com.br/index.php")).toBe("https://exemplo.com.br/");
    expect(pageAddress("ftp://exemplo.com.br/")).toBeNull();
    expect(pageAddress("not an address")).toBeNull();
  });

  const system = "https://sistema.exemplo.test/sistema.php";

  it.each([
    ["pagina=12", "pagina=13"],
    ["sessao=12", "sessao=13"],
    ["code=12", "code=13"],
    ["ticket=481", "ticket=482"],
    ["state=SP", "state=RJ"],
    ["author=ana", "author=bia"],
    ["nome=a%E7%E3o", "nome=a%E7%F5es"],
  ])("tells %s from %s, each with an address that opens it", (one, other) =>
  {
    expect(pageAddress(`${system}?${one}`)).toBe(`${system}?${one}`);
    expect(pageAddress(`${system}?${other}`)).toBe(`${system}?${other}`);
  });

  it("names a page once whatever the order of its query and wherever the visit came from", () =>
  {
    const names = ["?b=2&pagina=12", "?pagina=12&b=2&utm_source=x", "?UTM_Medium=y&&pagina=12&b=2#fim"];
    expect(new Set(names.map((query) => pageAddress(system + query)))).toEqual(
      new Set([`${system}?b=2&pagina=12`]),
    );
  });

  it.each([
    "PHPSESSID=abc",
    "sid=1",
    "Token=1",
    "%74oken=1",
    "X-Amz-Signature=1",
    "code=Xk29fQ0aLmZ71bTq88Rw",
    "code=Xk29fQ0a%2BLmZ71bTq88Rw%3D",
    "code=Xk29fQ0a+LmZ71bTq88Rw=",
    "key=0b2f6d1e-3c4a-4f5b-8a6d-7e8f9a0b1c2d",
  ])("never keeps %s", (secret) =>
  {
    expect(pageAddress(`${system}?${secret}&pagina=12`)).toBe(`${system}?pagina=12`);
    expect(pageAddress(`${system}?${secret}`)).toBe(system);
  });

  it("tells apart the pages that a script draws by the fragment, and no others", () =>
  {
    const app = "https://sistema.exemplo.test/app";
    expect(pageAddress(`${app}/#/alunos/12`)).toBe(`${app}#/alunos/12`);
    expect(pageAddress(`${app}/#/alunos/13?token=1&aba=2`)).toBe(`${app}#/alunos/13?aba=2`);
    expect(pageAddress(`${app}#!/notas`)).toBe(`${app}#!/notas`);
    expect(pageAddress(`${app}#secao`)).toBe(app);
    expect(requestedAddress(`${app}#/alunos/12`)).toBe(app);
  });

  it("never keeps a session that is written in the path", () =>
  {
    expect(pageAddress("https://exemplo.test/aluno;jsessionid=A1B2.no1?tela=3")).toBe(
      "https://exemplo.test/aluno?tela=3",
    );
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

  it("follows a link with a query by the query that says which page it is, and drops links that are not pages, other schemes and what is not an address", () =>
  {
    const scope = home ?? missing();
    const from = "https://www.exemplo.com.br/";
    expect(followedAddress("/agenda?mes=12", from, scope)).toBe("https://www.exemplo.com.br/agenda?mes=12");
    expect(followedAddress("/agenda?mes=12&utm_source=x", from, scope)).toBe(
      "https://www.exemplo.com.br/agenda?mes=12",
    );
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

describe("the files that a site links to", () =>
{
  const section = scopeOfStart("https://www.exemplo.com.br/prefeitura/");
  const from = "https://www.exemplo.com.br/prefeitura/";

  it("names the PDF, Word and Excel files inside the scope, and no page", () =>
  {
    const scope = section ?? missing();
    expect(linkedFileAddress("leis/lei-10.pdf", from, scope)).toBe(
      "https://www.exemplo.com.br/prefeitura/leis/lei-10.pdf",
    );
    expect(linkedFileAddress("/prefeitura/edital.DOCX#pagina=2", from, scope)).toBe(
      "https://www.exemplo.com.br/prefeitura/edital.DOCX",
    );
    expect(linkedFileAddress("planilha.xlsx?v=3", from, scope)).toBe(
      "https://www.exemplo.com.br/prefeitura/planilha.xlsx?v=3",
    );
    expect(linkedFileAddress("secretarias/saude", from, scope)).toBeNull();
    expect(followedAddress("leis/lei-10.pdf", from, scope)).toBeNull();
  });

  it("leaves out the files of another site, of outside the directory, and of the kinds that are not read", () =>
  {
    const scope = section ?? missing();
    expect(linkedFileAddress("https://outro.com.br/a.pdf", from, scope)).toBeNull();
    expect(linkedFileAddress("/contato/a.pdf", from, scope)).toBeNull();
    expect(linkedFileAddress("antigo.doc", from, scope)).toBeNull();
    expect(linkedFileAddress("foto.jpg", from, scope)).toBeNull();
    expect(linkedFileAddress("mailto:prefeito@exemplo.com.br", from, scope)).toBeNull();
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

describe("the kind of page an address is", () =>
{
  it("is the same for pages that differ only in a number or in the values of the query", () =>
  {
    const kinds = [
      "https://exemplo.test/agenda?mes=2027-01",
      "https://exemplo.test/agenda?mes=2027-02",
      "https://exemplo.test/agenda?mes=",
    ].map(groupKeyOf);
    expect(new Set(kinds)).toEqual(new Set(["https://exemplo.test/agenda?mes"]));
    expect(groupKeyOf("https://exemplo.test/alunos/12")).toBe(groupKeyOf("https://exemplo.test/alunos/13"));
    expect(groupKeyOf("https://exemplo.test/alunos/12")).toBe("https://exemplo.test/alunos/*");
    const articles = [
      "https://exemplo.test/index.php?option=com_content&view=article&id=12",
      "https://exemplo.test/index.php?id=13&view=article&option=com_content",
    ];
    expect(new Set(articles.map(groupKeyOf)).size).toBe(1);
  });

  it("differs by the names of the query and by the path", () =>
  {
    expect(groupKeyOf("https://exemplo.test/agenda?mes=1")).not.toBe(
      groupKeyOf("https://exemplo.test/agenda?dia=1"),
    );
    expect(groupKeyOf("https://exemplo.test/agenda")).not.toBe(groupKeyOf("https://exemplo.test/sobre"));
    expect(groupKeyOf("https://exemplo.test/agenda")).not.toBe(groupKeyOf("https://outro.test/agenda"));
  });

  it("takes the route that a script draws as a path of its own", () =>
  {
    expect(groupKeyOf("https://exemplo.test/#/alunos/12")).toBe(
      groupKeyOf("https://exemplo.test/#/alunos/13"),
    );
    expect(groupKeyOf("https://exemplo.test/#/alunos/12")).toBe("https://exemplo.test/#/alunos/*");
    expect(groupKeyOf("https://exemplo.test/#!/ano/2027?mes=1")).toBe("https://exemplo.test/#!/ano/*?mes");
    expect(groupKeyOf("https://exemplo.test/sobre#equipe")).toBe("https://exemplo.test/sobre");
  });
});
