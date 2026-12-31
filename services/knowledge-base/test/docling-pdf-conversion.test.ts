import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  DoclingPdfConversion,
  DoclingRequestOptionsSchema,
  PdfConversionError,
} from "../src/infrastructure/docling/docling-pdf-conversion.ts";
import { spreadsheetContentType, wordContentType } from "../src/infrastructure/office/office-file.ts";
import { pageBreakMarker } from "../src/infrastructure/pdf/pdf-markdown.ts";

/** What the made-up Docling was asked, and what it answers next. */
interface Behaviour
{
  polls: readonly string[];
  submitStatus: number;
  resultBody: unknown;
  /** Never answers the poll, so that the deadline is what ends the request. */
  hang: boolean;
}

interface Seen
{
  apiKey: string | undefined;
  body: string;
}

let server: Server;
let url = "";
let behaviour: Behaviour;
let seen: Seen;

const result = {
  status: "success",
  document: { md_content: "## Aviso\n\nTexto." },
  confidence: { pages: { "1": { ocr_score: null }, "2": { ocr_score: 0.94 } } },
};

function body(request: IncomingMessage): Promise<string>
{
  return new Promise((resolve) =>
  {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("latin1")));
  });
}

function json(response: ServerResponse, status: number, value: unknown): void
{
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

beforeAll(async () =>
{
  server = createServer((request, response) =>
  {
    const path = request.url ?? "";
    if (request.method === "POST" && path === "/v1/convert/file/async")
    {
      void body(request).then((text) =>
      {
        seen = { apiKey: request.headers["x-api-key"]?.toString(), body: text };
        if (behaviour.submitStatus !== 200) json(response, behaviour.submitStatus, {});
        else json(response, 200, { task_id: "task 1", task_status: "pending" });
      });
    }
    else if (path.startsWith("/v1/status/poll/"))
    {
      if (behaviour.hang) return;
      const next = behaviour.polls[0] ?? "success";
      behaviour = { ...behaviour, polls: behaviour.polls.slice(1) };
      json(response, 200, { task_id: "task 1", task_status: next });
    }
    else if (path === "/v1/result/task%201") json(response, 200, behaviour.resultBody);
    else json(response, 404, {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The server has no port");
  url = `http://127.0.0.1:${String(address.port)}`;
});

afterAll(() =>
{
  server.closeAllConnections();
  server.close();
});

beforeEach(() =>
{
  behaviour = { polls: ["started"], submitStatus: 200, resultBody: result, hang: false };
});

function conversion(timeoutMs = 5000): DoclingPdfConversion
{
  return new DoclingPdfConversion({
    url,
    apiKey: "secret-key",
    timeoutMs,
    options: DoclingRequestOptionsSchema.parse({}),
  });
}

const pdf = new Uint8Array(Buffer.from("%PDF-1.7 bytes"));

describe("The conversion of a PDF by Docling", () =>
{
  it("sends the file with the options of the media reading, the page limit and the page break, and reads the pages", async () =>
  {
    const converted = await conversion().pdfToMarkdown(pdf, new AbortController().signal, 201);
    expect(converted).toEqual({ markdown: "## Aviso\n\nTexto.", pageCount: 2, scannedPages: [2] });
    expect(seen.apiKey).toBe("secret-key");
    expect(seen.body).toContain("name=\"do_ocr\"\r\n\r\ntrue");
    expect(seen.body).toContain("name=\"ocr_preset\"\r\n\r\nrapidocr");
    expect(seen.body).toContain("name=\"to_formats\"\r\n\r\nmd");
    expect(seen.body).toContain("name=\"page_range\"\r\n\r\n1\r\n");
    expect(seen.body).toContain("name=\"page_range\"\r\n\r\n201\r\n");
    expect(seen.body).toContain(`name="md_page_break_placeholder"\r\n\r\n\n\n${pageBreakMarker}\n\n`);
    expect(seen.body).toContain(
      "name=\"files\"; filename=\"document.pdf\"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7 bytes",
    );
  });

  it("names a Word file and a spreadsheet by what they are, and asks for one sheet alone", async () =>
  {
    const { signal } = new AbortController();
    await conversion().pdfToMarkdown(pdf, signal, 201, wordContentType);
    expect(seen.body).toContain(`filename="document.docx"\r\nContent-Type: ${wordContentType}\r\n`);
    await conversion().pdfToMarkdown(pdf, signal, 3, spreadsheetContentType, 3);
    expect(seen.body).toContain(`filename="document.xlsx"\r\nContent-Type: ${spreadsheetContentType}\r\n`);
    expect(seen.body.match(/name="page_range"\r\n\r\n3\r\n/gu)).toHaveLength(2);
  });

  it("reads a result that says nothing about the pages as a file of no pages read by OCR", async () =>
  {
    behaviour = { ...behaviour, resultBody: { status: "success", document: { md_content: "Texto." } } };
    expect(await conversion().pdfToMarkdown(pdf, new AbortController().signal, 10)).toEqual({
      markdown: "Texto.",
      pageCount: 0,
      scannedPages: [],
    });
  });

  it("says that the conversion failed, was refused or answered what cannot be used, in words for the customer", async () =>
  {
    behaviour = { ...behaviour, polls: ["failure"] };
    await expect(conversion().pdfToMarkdown(pdf, new AbortController().signal, 10)).rejects.toThrow(
      new PdfConversionError("Docling conversion ended with status failure"),
    );
    behaviour = { ...behaviour, polls: [], submitStatus: 503 };
    const refused = await conversion().pdfToMarkdown(pdf, new AbortController().signal, 10).catch((
      e: unknown,
    ) => e);
    expect(refused).toMatchObject({ message: "Docling request failed with status 503", isAway: true });
    behaviour = { ...behaviour, submitStatus: 422 };
    expect(await conversion().pdfToMarkdown(pdf, new AbortController().signal, 10).catch((e: unknown) => e))
      .toMatchObject({ isAway: false });
    behaviour = { ...behaviour, submitStatus: 200 };
    behaviour = { ...behaviour, submitStatus: 200, resultBody: { status: "success" } };
    await expect(conversion().pdfToMarkdown(pdf, new AbortController().signal, 10)).rejects.toThrow(
      "Invalid Docling response",
    );
  });

  it("stops at its deadline and says it timed out, and stops at once when the caller stops", async () =>
  {
    behaviour = { ...behaviour, hang: true };
    const timedOut = await conversion(300).pdfToMarkdown(pdf, new AbortController().signal, 10).catch((
      e: unknown,
    ) => e);
    expect(timedOut).toMatchObject({ message: "Docling conversion timed out", isAway: false });
    const stopped = new AbortController();
    stopped.abort();
    await expect(conversion().pdfToMarkdown(pdf, stopped.signal, 10)).rejects.toThrow();
  });

  it("says that Docling is unavailable when it cannot be reached", async () =>
  {
    const away = new DoclingPdfConversion({
      url: "http://127.0.0.1:1",
      apiKey: "k",
      timeoutMs: 2000,
      options: DoclingRequestOptionsSchema.parse({}),
    });
    expect(await away.pdfToMarkdown(pdf, new AbortController().signal, 10).catch((e: unknown) => e))
      .toMatchObject({
        message: "Docling request unavailable",
        isAway: true,
      });
  });
});
