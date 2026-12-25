import { fileFromResource } from "@agentjarvix/sdk/mcp";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { connect, type McpHarness, privateCall, startHarness } from "./support/mcp-harness.ts";
import { readZip } from "./support/read-zip.ts";
import { account, openedCashbook, refusal, transaction } from "./support/world.ts";

const ReceiptAnswer = z.looseObject({ receipt: z.looseObject({ id: z.string(), size: z.number() }) });
const Content = z.array(
  z.looseObject({ type: z.string(), text: z.string().optional(), resource: z.unknown().optional() }),
);

let harness: McpHarness;
const person = privateCall("person-1");

beforeAll(async () =>
{
  harness = await startHarness();
});
afterAll(async () =>
{
  await harness.close();
});

async function spent(name: string)
{
  const book = await openedCashbook(harness, person, { owner: "ME", name, currency: "BRL" });
  const bank = await account(harness, person, book.id, "Banco", "MONEY");
  const taxi = await account(harness, person, book.id, "Táxi", "EXPENSE");
  const saved = await transaction(harness, person, {
    cashbookId: book.id,
    date: "2026-11-10",
    amount: 32.5,
    fromAccountId: bank.id,
    toAccountId: taxi.id,
    description: "Táxi",
    status: "RECORDED",
  });
  return { book, saved };
}

function fileOf(bytes: Uint8Array, name: string, mimeType: string)
{
  return { name, mimeType, size: bytes.length, data: Buffer.from(bytes).toString("base64") };
}

it("takes a receipt of 3 MB through the HTTP door, gives it back as an embedded resource, and says no base64 in any text", async () =>
{
  const { saved } = await spent("Recibos 3MB");
  const bytes = new Uint8Array(3 * 1024 * 1024).map((_, index) => index % 251);
  const client = await connect(harness, person);
  try
  {
    const attached = await client.callTool({
      name: "attach_receipt",
      arguments: { transactionId: saved.id, file: fileOf(bytes, "nota.jpg", "image/jpeg"), readAmount: 32.5 },
    });
    expect(attached.isError).toBeFalsy();
    const receipt = ReceiptAnswer.parse(attached.structuredContent).receipt;
    expect(receipt.size).toBe(bytes.length);
    const fetched = await client.callTool({ name: "get_receipt", arguments: { receiptId: receipt.id } });
    const content = Content.parse(fetched.content);
    expect(content.map(({ type }) => type)).toEqual(["text", "resource"]);
    expect(content[0]?.text).toBe("nota.jpg (image/jpeg)");
    const file = fileFromResource(content[1]?.resource);
    expect(file).toMatchObject({ name: "nota.jpg", mimeType: "image/jpeg" });
    expect(file.bytes.length).toBe(bytes.length);
    expect(Buffer.from(file.bytes).equals(Buffer.from(bytes))).toBe(true);
    // No text a model reads holds the file.
    for (const result of [attached, fetched])
    {
      const texts = Content.parse(result.content).filter(({ type }) => type === "text");
      expect(texts.every(({ text }) => (text ?? "").length < 500)).toBe(true);
      expect(JSON.stringify(result.structuredContent).length).toBeLessThan(1000);
    }
  }
  finally
  {
    await client.close();
  }
});

it("refuses a file that arrived incomplete, an unknown transaction and another person's receipt", async () =>
{
  const { saved } = await spent("Recibos recusa");
  const client = await connect(harness, person);
  const stranger = await connect(harness, privateCall("person-2"));
  try
  {
    const bytes = new Uint8Array([1, 2, 3]);
    const short = await client.callTool({
      name: "attach_receipt",
      arguments: { transactionId: saved.id, file: { ...fileOf(bytes, "a.jpg", "image/jpeg"), size: 9 } },
    });
    // The schema of the SDK checks the size against the content before the tool runs.
    expect(short.isError).toBe(true);
    const none = await client.callTool({
      name: "attach_receipt",
      arguments: { transactionId: crypto.randomUUID(), file: fileOf(bytes, "a.jpg", "image/jpeg") },
    });
    expect(refusal(none.structuredContent)).toBeDefined();
    const attached = await client.callTool({
      name: "attach_receipt",
      arguments: { transactionId: saved.id, file: fileOf(bytes, "a.jpg", "image/jpeg") },
    });
    const id = ReceiptAnswer.parse(attached.structuredContent).receipt.id;
    const theirs = await stranger.callTool({ name: "get_receipt", arguments: { receiptId: id } });
    expect(refusal(theirs.structuredContent)).toBeDefined();
    expect(theirs.content).toHaveLength(1);
  }
  finally
  {
    await client.close();
    await stranger.close();
  }
});

it("exports a period as one ZIP with the spreadsheet and the receipts, and asks for a shorter period past the limit", async () =>
{
  const { book, saved } = await spent("Exportar");
  const client = await connect(harness, person);
  try
  {
    const bytes = new Uint8Array([9, 8, 7]);
    await client.callTool({
      name: "attach_receipt",
      arguments: { transactionId: saved.id, file: fileOf(bytes, "taxi.jpg", "image/jpeg") },
    });
    const exported = await client.callTool({
      name: "export_cashbook",
      arguments: { cashbookId: book.id, from: "2026-11-01", to: "2026-11-30", locale: "pt-BR" },
    });
    const content = Content.parse(exported.content);
    expect(content[0]?.text).toBe("Exportar.zip (application/zip)");
    const file = fileFromResource(content[1]?.resource);
    expect(file.mimeType).toBe("application/zip");
    const files = readZip(file.bytes);
    expect([...files.keys()].sort()).toEqual(["Exportar.xlsx", expect.stringMatching(/^receipts\//u)].sort());
    const workbook = readZip(files.get("Exportar.xlsx") ?? new Uint8Array());
    const text = new TextDecoder().decode(workbook.get("xl/worksheets/sheet1.xml"))
      + new TextDecoder().decode(workbook.get("xl/sharedStrings.xml") ?? new Uint8Array());
    expect(text).toContain("receipts/");
    expect(exported.structuredContent).toEqual({ fileName: "Exportar.zip", receipts: 1 });
  }
  finally
  {
    await client.close();
  }
});

it("asks for a shorter period when the files fit the limit but the archive made of them does not", async () =>
{
  const receipts = 40;
  const bytes = new Uint8Array(1000).map((_, index) => index % 251);
  async function exportWith(limitBytes: number)
  {
    const own = await startHarness(limitBytes);
    try
    {
      const book = await openedCashbook(own, person, { owner: "ME", name: "Arquivo", currency: "BRL" });
      const bank = await account(own, person, book.id, "Banco", "MONEY");
      const taxi = await account(own, person, book.id, "Táxi", "EXPENSE");
      const saved = await transaction(own, person, {
        cashbookId: book.id,
        date: "2026-11-10",
        amount: 32.5,
        fromAccountId: bank.id,
        toAccountId: taxi.id,
        description: "Táxi",
        status: "RECORDED",
      });
      const client = await connect(own, person);
      try
      {
        for (let index = 0; index < receipts; index += 1)
        {
          await client.callTool({
            name: "attach_receipt",
            arguments: {
              transactionId: saved.id,
              file: fileOf(bytes, `nota-${String(index)}.jpg`, "image/jpeg"),
            },
          });
        }
        return await client.callTool({
          name: "export_cashbook",
          arguments: { cashbookId: book.id, from: "2026-11-01", to: "2026-11-30", locale: "en" },
        });
      }
      finally
      {
        await client.close();
      }
    }
    finally
    {
      await own.close();
    }
  }
  const whole = await exportWith(25 * 1024 * 1024);
  const archiveBytes = fileFromResource(Content.parse(whole.content)[1]?.resource).bytes.length;
  // A little under the archive: the files themselves are well below it (the headers of 40 files are thousands of bytes),
  // and the spreadsheet's own size varies by a few bytes from one run to the next.
  expect(archiveBytes).toBeGreaterThan(receipts * bytes.length);
  const exported = await exportWith(archiveBytes - 200);
  expect(refusal(exported.structuredContent)).toBe(
    "The receipts of this period are too large to send together. Ask for a shorter period.",
  );
  expect(Content.parse(exported.content)).toHaveLength(1);
});
