import { describe, expect, it } from "vitest";
import {
  addressTemplate,
  describeForm,
  type DrawnForm,
  isSameForm,
  targetAddressOf,
} from "../src/domain/services/form-descriptor.ts";
import { siteOf } from "../src/domain/services/site-domain.ts";

const drawn: DrawnForm = {
  address: "https://portal.empresa.com.br/chamados/123/responder?aba=nova",
  target: "https://portal.empresa.com.br/chamados/123",
  button: "  Enviar\n resposta ",
  fields: [{ name: "texto", required: true }, { name: "copia", required: false }],
};

describe("What a form is", () =>
{
  it("puts * in the place of what changes in an address, and keeps the words that say what it does", () =>
  {
    expect(addressTemplate("https://a.com/x/42/edit")).toBe("/x/*/edit");
    expect(addressTemplate("https://a.com/x/0198f0aa-0000-7000-8000-000000000001")).toBe("/x/*");
    expect(addressTemplate("https://a.com/index.php?action=delete&id=3&csrf=9f8e7d6c5b4a39281706"))
      .toBe("/index.php?action=delete&id=*&csrf=*");
  });

  it("is the same for another request of the same kind, whatever the order of the boxes", () =>
  {
    const approved = describeForm(drawn);
    expect(approved).toEqual({
      origin: "https://portal.empresa.com.br",
      path: "/chamados/*/responder?aba=nova",
      target: "https://portal.empresa.com.br/chamados/*",
      button: "enviar resposta",
      fields: [{ name: "copia", required: false }, { name: "texto", required: true }],
    });
    const next = describeForm({
      ...drawn,
      address: drawn.address.replace("123", "987"),
      target: drawn.target.replace("123", "987"),
      fields: drawn.fields.toReversed(),
    });
    expect(isSameForm(approved, next)).toBe(true);
    expect(isSameForm({ ...approved, fields: approved.fields.toReversed() }, next)).toBe(true);
  });

  it("is another one when its page, its target, its button or its boxes change", () =>
  {
    const approved = describeForm(drawn);
    const changes: Partial<DrawnForm>[] = [
      { address: "https://portal.empresa.com.br/chamados/123/cancelar?aba=nova" },
      { address: "https://outro.empresa.com.br/chamados/123/responder?aba=nova" },
      { target: "https://portal.empresa.com.br/chamados/123?acao=excluir" },
      { button: "Excluir" },
      { fields: [...drawn.fields, { name: "cpf", required: false }] },
      { fields: [{ name: "texto", required: true }] },
      { fields: [{ name: "texto", required: true }, { name: "copia", required: true }] },
    ];
    for (const change of changes)
    {
      expect(isSameForm(approved, describeForm({ ...drawn, ...change }))).toBe(false);
    }
  });

  it("counts the choices of one question as one box, needed when any of them is", () =>
  {
    const fields = [{ name: "tipo", required: false }, { name: "tipo", required: true }];
    expect(describeForm({ ...drawn, fields }).fields).toEqual([{ name: "tipo", required: true }]);
  });
});

describe("The site of an address", () =>
{
  it("is the domain that someone registers, by the public list, and a number is a site by itself", () =>
  {
    expect(siteOf("https://portal.empresa.com.br/a")).toBe("empresa.com.br");
    expect(siteOf("https://WWW.empresa.com.br/")).toBe("empresa.com.br");
    expect(siteOf("https://outra.com.br/")).not.toBe(siteOf("https://empresa.com.br/"));
    expect(siteOf("https://ana.github.io/")).not.toBe(siteOf("https://bia.github.io/"));
    expect(siteOf("http://127.0.0.1:80/")).toBe("127.0.0.1");
    expect(siteOf("about:blank")).toBe("");
  });
});

describe("Where a form is sent", () =>
{
  const page = "https://city.example.com/requests/new?item=7#part-2";

  it.each([
    ["relative to the site", "/requests/save", page, "https://city.example.com/requests/save"],
    ["relative to the page", "save?draft=1", page, "https://city.example.com/requests/save?draft=1"],
    [
      "relative to the base of the page",
      "save",
      "https://city.example.com/app/",
      "https://city.example.com/app/save",
    ],
    ["whole", "https://pay.example.com/start", page, "https://pay.example.com/start"],
    ["empty, for the page itself", "", page, "https://city.example.com/requests/new?item=7"],
    ["blank, for the page itself", " ", page, "https://city.example.com/requests/new?item=7"],
  ])("gives the whole address of an action that is %s", (_, action, base, expected) =>
  {
    expect(targetAddressOf(action, page, base)).toBe(expected);
  });
});
