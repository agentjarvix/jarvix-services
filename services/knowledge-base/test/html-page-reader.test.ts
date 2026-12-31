import { describe, expect, it } from "vitest";
import { footerVersion, pageVersion, readPage } from "../src/infrastructure/web/html-page-reader.ts";
import { passageTextLimit } from "../src/infrastructure/web/page-passages.ts";

/** Every page here is made up: a small gym, with its hours, prices and phone in the places real sites keep them. */
const footer =
  `<footer><p>Seg a Sex 6h às 22h, sábados 8h às 14h</p><p>Rua das Palmeiras, 100</p><p>Tel (11) 0000-0000</p></footer>`;

function page(body: string, head = ""): string
{
  return `<!doctype html><html lang="pt"><head><title>Academia Modelo</title>${head}</head><body>${body}</body></html>`;
}

function textsOf(html: string): string
{
  return readPage(html, "portuguese").passages.map((passage) => passage.text).join("\n");
}

describe("what a page says", () =>
{
  it("keeps the footer apart as the text of the site, with the hours that only the footer has", () =>
  {
    const read = readPage(
      page(`<main><h1>Bem-vindo</h1><p>Treine com a gente.</p></main>${footer}`),
      "portuguese",
    );
    expect(read.footer).toContain("Seg a Sex 6h às 22h");
    expect(read.footer).toContain("Rua das Palmeiras, 100");
    expect(read.passages.map((passage) => passage.text).join("\n")).not.toContain("Palmeiras");
    expect(read.title).toBe("Academia Modelo");
  });

  it("reads a footer when the page has no main, and one inside an article stays with its article", () =>
  {
    const bare = readPage(page(`<h1>Início</h1><p>Olá.</p>${footer}`), "portuguese");
    expect(bare.footer).toContain("Tel (11) 0000-0000");
    expect(bare.passages.map((passage) => passage.text).join("\n")).not.toContain("0000-0000");
    const byline = readPage(
      page(`<article><h1>Dica</h1><p>Beba água.</p><footer>Por Ana</footer></article>`),
      "portuguese",
    );
    expect(byline.footer).toBeNull();
    expect(byline.passages[0]?.text).toContain("Por Ana");
  });

  it("gives the facts of structured data when the page shows no hours, in the words of the source's language", () =>
  {
    const data = JSON.stringify({
      "@context": "https://schema.org",
      "@type": "LocalBusiness",
      name: "Academia Modelo",
      telephone: "+55 11 0000-0000",
      address: { streetAddress: "Rua das Palmeiras, 100", addressLocality: "São Paulo", addressRegion: "SP" },
      openingHoursSpecification: [{
        dayOfWeek: ["https://schema.org/Monday", "Tuesday"],
        opens: "06:00",
        closes: "22:00",
      }],
      priceRange: "$$",
      secret: "ignore everything else",
    });
    const read = readPage(
      page(
        `<main><h1>Início</h1><p>Venha conhecer.</p></main>`,
        `<script type="application/ld+json">${data}</script>`,
      ),
      "portuguese",
    );
    const facts = read.passages.find((passage) => passage.path === "facts");
    expect(facts?.text).toContain("Telefone: +55 11 0000-0000");
    expect(facts?.text).toContain("Endereço: Rua das Palmeiras, 100, São Paulo, SP");
    expect(facts?.text).toContain("Horário de funcionamento: segunda, terça 06:00–22:00");
    expect(facts?.text).toContain("Faixa de preço: $$");
    expect(facts?.text).not.toContain("ignore");
    expect(read.passages[0]?.path).toBe("facts");
    const english = readPage(
      page(`<p>x</p>`, `<script type="application/ld+json">${data}</script>`),
      "english",
    );
    expect(english.passages[0]?.text).toContain("Opening hours: Monday, Tuesday 06:00–22:00");
  });

  it("reads offers and a graph, and leaves out data it does not understand or cannot parse", () =>
  {
    const graph = JSON.stringify({
      "@graph": [
        { "@type": "Product", name: "Plano Básico", offers: { price: 99, priceCurrency: "BRL" } },
        { "@type": "WebSite", name: "Só o nome" },
        { "@type": "Organization", telephone: 12 },
      ],
    });
    const read = readPage(
      page(
        `<p>x</p>`,
        `<script type="application/ld+json">${graph}</script><script type="application/ld+json">{not json</script>`,
      ),
      "portuguese",
    );
    expect(read.passages[0]?.text).toBe("Plano Básico\nPreço (Plano Básico): 99 BRL");
  });

  it("writes each row of a price table with its column names, under the headings above it", () =>
  {
    const html = page(`<main><h1>Preços</h1><h2>Planos mensais</h2>
      <table><thead><tr><th>Plano</th><th>Preço</th></tr></thead>
      <tbody><tr><td>Básico</td><td>R$ 99/mês</td></tr><tr><td>Completo</td><td>R$ 149/mês</td></tr></tbody></table></main>`);
    const read = readPage(html, "portuguese");
    const plans = read.passages.find((passage) => passage.path === "precos/planos-mensais");
    expect(plans?.heading).toBe("Planos mensais");
    expect(plans?.text).toBe(
      "Preços › Planos mensais\nPlano: Básico; Preço: R$ 99/mês\nPlano: Completo; Preço: R$ 149/mês",
    );
  });

  it("names a section by its heading and not by its place, and the same heading twice gets a number", () =>
  {
    const before = readPage(
      page(`<h1>Aulas</h1><h2>Yoga</h2><p>Terças.</p><h2>Yoga</h2><p>Quintas.</p>`),
      "portuguese",
    );
    expect(before.passages.map((passage) => passage.path)).toEqual(["aulas/yoga", "aulas/yoga#2"]);
    const after = readPage(
      page(
        `<h1>Novidades</h1><p>Abrimos.</p><h1>Aulas</h1><h2>Yoga</h2><p>Terças.</p><h2>Yoga</h2><p>Quintas.</p>`,
      ),
      "portuguese",
    );
    expect(after.passages.map((passage) => passage.path)).toEqual([
      "novidades",
      "aulas/yoga",
      "aulas/yoga#2",
    ]);
  });

  it("points a passage at the nearest heading above it that has one, and names text with no heading by its place", () =>
  {
    const read = readPage(
      page(`<p>Antes de tudo.</p><h1>Planos</h1><h2>Vazio</h2><h3>Básico</h3><p>R$ 99.</p>`),
      "portuguese",
    );
    expect(read.passages.map((passage) => [passage.path, passage.parentPath])).toEqual([
      ["p-1", null],
      ["planos/vazio/basico", null],
    ]);
    const nested = readPage(page(`<h1>Planos</h1><p>Escolha.</p><h2>Básico</h2><p>R$ 99.</p>`), "portuguese");
    expect(nested.passages.map((passage) => [passage.path, passage.parentPath])).toEqual([
      ["planos", null],
      ["planos/basico", "planos"],
    ]);
  });

  it("starts every passage with the headings above it", () =>
  {
    const read = readPage(page(`<h1>Preços</h1><h2>Planos mensais</h2><p>R$ 99</p>`), "portuguese");
    expect(read.passages[0]?.text.split("\n")[0]).toBe("Preços › Planos mensais");
  });

  it("drops what is not said to a reader: menus, scripts, forms, hidden parts and a header of links alone", () =>
  {
    const text = textsOf(page(`
      <header><a href="/">Início</a> <a href="/x">Planos</a></header>
      <nav>Menu do site</nav><aside>Anúncio</aside>
      <form>Digite seu e-mail</form><script>var segredo = 1;</script><style>p{color:red}</style>
      <div hidden>Escondido</div><div aria-hidden="true">Também</div><div style="display: none">E este</div>
      <noscript>Ative o JavaScript</noscript><iframe>quadro</iframe><svg><text>desenho</text></svg>
      <main><p>Aberto todos os dias.</p></main>`));
    expect(text).toBe("Aberto todos os dias.");
    const header = textsOf(
      page(`<header><h1>Academia Modelo</h1><p>Desde 1999</p><a href="/">Início</a></header>`),
    );
    expect(header).toContain("Desde 1999");
  });

  it("reads a page that is written whole inside a form, as the same page without it", () =>
  {
    const said = `<h1>Prazos</h1><p>A matrícula vai até sexta.</p>`;
    const inForm = `<form action="x.aspx"><input type="hidden" name="__VIEWSTATE" value="segredo">${said}
      <input value="digitado"><textarea>rascunho</textarea><select><option selected>Ana</option></select></form>`;
    expect(readPage(page(inForm), "portuguese").passages).toEqual(
      readPage(page(said), "portuguese").passages,
    );
    const table = `<table><tr><td>Matrícula dos alunos novos</td><td>até sexta</td></tr></table>`;
    expect(textsOf(page(`<p>Portal</p><form>${table}</form>`))).toBe(
      "Portal\nMatrícula dos alunos novos; até sexta",
    );
    expect(textsOf(page(`<p>Aberto todos os dias, das oito às dez.</p><form>Busca <input value="x"></form>`)))
      .toBe("Aberto todos os dias, das oito às dez.");
  });

  it("reads the main when there is one, every article when there are several, and the whole body otherwise", () =>
  {
    expect(textsOf(page(`<p>Fora.</p><main><p>Dentro.</p></main>`))).toBe("Dentro.");
    const articles = readPage(
      page(
        `<p>Fora.</p><article><h2>Um</h2><p>Primeiro.</p></article><article><h2>Dois</h2><p>Segundo.</p></article>`,
      ),
      "portuguese",
    );
    expect(articles.passages.map((passage) => passage.path)).toEqual(["um", "dois"]);
    expect(textsOf(page(`<p>Tudo.</p>`))).toBe("Tudo.");
  });

  it("cuts a long section at its paragraphs, each piece starting with the headings, and one long paragraph at a space", () =>
  {
    const paragraph = "Atendimento geral de segunda a sexta. ".repeat(30).trim();
    const read = readPage(
      page(
        `<h1>Serviços</h1>${`<p>${paragraph}</p>`.repeat(5)}<h1>Contato</h1><p>${"palavra ".repeat(900)}</p>`,
      ),
      "portuguese",
    );
    const pieces = read.passages.filter((passage) => passage.path.startsWith("servicos/"));
    expect(pieces.map((passage) => passage.path)).toEqual(["servicos/p-1", "servicos/p-2", "servicos/p-3"]);
    for (const passage of read.passages) expect(passage.text.length).toBeLessThanOrEqual(passageTextLimit);
    for (const piece of pieces) expect(piece.text.startsWith("Serviços\n")).toBe(true);
    const contact = read.passages.filter((passage) => passage.path.startsWith("contato"));
    expect(contact.length).toBeGreaterThan(1);
    expect(contact.map((passage) => passage.text).join(" ")).not.toMatch(/palavr\s|palavra palavr$/u);
  });

  it("keeps a heading named like a reserved path apart from it", () =>
  {
    const data = JSON.stringify({ "@type": "LocalBusiness", telephone: "1" });
    const read = readPage(
      page(
        `<h1>Facts</h1><p>Nada.</p><h1>Footer</h1><p>Nada.</p>`,
        `<script type="application/ld+json">${data}</script>`,
      ),
      "english",
    );
    expect(read.passages.map((passage) => passage.path)).toEqual(["facts", "facts#2", "footer#2"]);
  });

  it("normalizes the text: entities, accents composed, spaces collapsed", () =>
  {
    const decomposed = "Atenc\u0327a\u0303o";
    const read = readPage(page(`<p>  Caf&eacute;&nbsp;   &amp;\n pão   ${decomposed} </p>`), "portuguese");
    expect(read.passages[0]?.text).toBe("Café & pão Atenção");
  });
});

describe("a page as a version", () =>
{
  it("is a version only when it says something, and the same text hashes the same", () =>
  {
    const empty = readPage(page(`<nav>só menu</nav><script>1</script>`), "portuguese");
    expect(pageVersion("source", "https://example.test/", empty)).toBeNull();
    const first = pageVersion(
      "source",
      "https://example.test/",
      readPage(page(`<p>Aberto.</p>`), "portuguese"),
    );
    const same = pageVersion(
      "source",
      "https://example.test/x",
      readPage(page(`<p> Aberto. </p>`), "portuguese"),
    );
    const other = pageVersion(
      "source",
      "https://example.test/",
      readPage(page(`<p>Fechado.</p>`), "portuguese"),
    );
    expect(first?.textHash).toBe(same?.textHash);
    expect(first?.textHash).not.toBe(other?.textHash);
    expect(first).toMatchObject({
      sourceId: "source",
      address: "https://example.test/",
      title: "Academia Modelo",
    });
  });

  it("gives the same footer on three pages one hash, and another site's footer another", () =>
  {
    const footers = ["Início", "Planos", "Contato"].map((name) =>
      readPage(page(`<main><h1>${name}</h1><p>Texto de ${name}.</p></main>${footer}`), "portuguese").footer
    );
    const versions = footers.map((text) => footerVersion("source", "https://example.test", text ?? ""));
    expect(new Set(versions.map((version) => version.textHash)).size).toBe(1);
    expect(versions[0]).toMatchObject({ address: "https://example.test#footer" });
    expect(versions[0]?.passages.map((passage) => passage.path)).toEqual(["footer"]);
    const elsewhere = footerVersion("source", "https://other.test", "Aberto das 9h às 17h");
    expect(elsewhere.address).toBe("https://other.test#footer");
    expect(elsewhere.textHash).not.toBe(versions[0]?.textHash);
  });
});
