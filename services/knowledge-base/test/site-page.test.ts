import { describe, expect, it } from "vitest";
import { pageVersion, readPage } from "../src/infrastructure/web/html-page-reader.ts";
import { type SiteOfPage, sitePage } from "../src/infrastructure/web/site-page.ts";

const site: SiteOfPage = {
  siteId: "site",
  address: "https://sistema.exemplo.test/index.php",
  language: "portuguese",
};
const url = "https://sistema.exemplo.test/aluno/?tela=3&PHPSESSID=segredo#notas";
const facts = `<script type="application/ld+json">{"@type":"School","telephone":"+5548000000001"}</script>`;
const said =
  `<h1>Prazos</h1><h2>Matrícula</h2><p>Até <b>sexta</b>.</p><footer><p>Telefone do rodapé</p></footer>`;

describe("a page that the platform read", () =>
{
  it("gives the passages, the keys and the hash of the same page read here, under an address with no session", () =>
  {
    // As the site sends it, and as the browser gives it: with no script, style, box or attribute that says nothing.
    const sent = `<!doctype html><html><head><title>Aluno</title><style>p{color:red}</style>${facts}</head>
      <body class="a" data-token="segredo"><script>var segredo = 1;</script>${said}
      <input type="hidden" value="segredo"><p style="display:none">Escondido</p></body></html>`;
    const drawn = `<html><head><title>Aluno</title>${facts}</head><body>${said}
      <p style="display:none">Escondido</p></body></html>`;
    const address = "https://sistema.exemplo.test/aluno?tela=3";
    const read = sitePage({ url, html: drawn }, site);
    expect(read).toMatchObject({ address, footer: null });
    expect(read.page).toEqual(pageVersion("site", address, readPage(sent, "portuguese")));
    expect(read.page?.passages.map(({ path }) => path)).toEqual(expect.arrayContaining(["prazos/matricula"]));
    expect(JSON.stringify(read)).not.toContain("segredo");
  });

  it("gives the footer of the site from the site's own address only", () =>
  {
    const html = `<title>Início</title><body>${said}</body>`;
    expect(sitePage({ url: "https://sistema.exemplo.test/#topo", html }, site).footer).toMatchObject({
      address: "https://sistema.exemplo.test#footer",
      passages: [{ text: "Telefone do rodapé" }],
    });
    expect(sitePage({ url, html }, site).footer).toBeNull();
  });

  it("keeps two pages apart when the site says that both have the same canonical address", () =>
  {
    const kept = ["12", "13"].map((page) =>
      sitePage({
        url: `https://sistema.exemplo.test/sistema.php?pagina=${page}`,
        html: `<link rel="canonical" href="https://sistema.exemplo.test/"><p>Página ${page}</p>`,
      }, site).page
    );
    expect(kept.map((page) => page?.address)).toEqual([
      "https://sistema.exemplo.test/sistema.php?pagina=12",
      "https://sistema.exemplo.test/sistema.php?pagina=13",
    ]);
    expect(kept.map((page) => page?.passages.map(({ text }) => text))).toEqual([
      ["Página 12"],
      ["Página 13"],
    ]);
  });

  it("has no page for one that says nothing", () =>
  {
    const html = `<title>Aluno</title><body><nav>Menu</nav><form><input value="digitado"></form></body>`;
    const { page, problem } = sitePage({ url, html }, site);
    expect(page).toBeNull();
    expect(problem).toBe("The page says nothing a reader can use");
  });
});
