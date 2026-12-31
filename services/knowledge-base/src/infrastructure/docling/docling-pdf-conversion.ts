import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { spreadsheetContentType, wordContentType } from "../office/office-file.ts";
import { pageBreakMarker } from "../pdf/pdf-markdown.ts";

/** A conversion that failed, timed out or answered what could not be used; the reason is for the customer to read. */
/** What a conversion error adds to the cause: whether Docling was away. */
export interface PdfConversionErrorOptions extends ErrorOptions
{
  readonly away?: boolean;
}

export class PdfConversionError extends Error
{
  /** Whether Docling was not there to answer, so that trying again soon may work; false when the file is what failed. */
  public readonly isAway: boolean;

  public constructor(message: string, options?: PdfConversionErrorOptions)
  {
    super(message, options);
    this.name = "PdfConversionError";
    this.isAway = options?.away ?? false;
  }
}

export const DoclingRequestOptionsSchema = z.strictObject({
  to_formats: z.literal("md").default("md"),
  md_compact_tables: z.boolean().default(true),
  image_export_mode: z.literal("placeholder").default("placeholder"),
  do_ocr: z.boolean().default(true),
  force_ocr: z.boolean().default(false),
  ocr_preset: z.string().trim().min(1).default("rapidocr"),
  table_mode: z.enum(["fast", "accurate"]).default("fast"),
  table_cell_matching: z.boolean().default(true),
  images_scale: z.number().positive().default(1.5),
  pdf_backend: z.enum([
    "docling_parse",
    "pypdfium2",
    "_docling_parse",
    "dlparse_v1",
    "dlparse_v2",
    "dlparse_v4",
  ])
    .default("docling_parse"),
  // The first and the last page to read: a file longer than the cap is read only up to it.
  page_range: z.tuple([z.number().int().positive(), z.number().int().positive()]).optional(),
  // What stands between two pages in the Markdown, so that a passage knows the pages it spans.
  md_page_break_placeholder: z.string().min(1).optional(),
});

export interface DoclingPdfConfiguration
{
  readonly url: string;
  readonly apiKey: string;
  readonly timeoutMs: number;
  readonly options: z.output<typeof DoclingRequestOptionsSchema>;
}

const TaskStatusSchema = z.enum(["pending", "started", "success", "partial_success", "skipped", "failure"]);
const TaskSchema = z.object({ task_id: z.string().min(1), task_status: TaskStatusSchema });
const PageConfidenceSchema = z.object({ ocr_score: z.number().nullable().optional() });
const ResultSchema = z.object({
  status: z.literal("success"),
  document: z.object({ md_content: z.string() }),
  // What Docling says of each page it read: a page that was read by OCR has an OCR score, a page with text has none.
  confidence: z.object({ pages: z.record(z.string(), PageConfidenceSchema).optional() }).optional(),
});
const ByteChunkSchema = z.instanceof(Uint8Array);

interface StreamingRequestInit extends RequestInit
{
  readonly duplex: "half";
}

/** What Docling read from a PDF: its text as Markdown, how many pages it read, and which of them were read by OCR. */
export interface PdfConversion
{
  readonly markdown: string;
  readonly pageCount: number;
  /** The numbers of the pages that came from OCR and not from text in the file: they may need checking. */
  readonly scannedPages: readonly number[];
}

/** The name Docling is told a file has, by what the file is: it decides how to read it. */
const fileExtensions: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  [wordContentType]: "docx",
  [spreadsheetContentType]: "xlsx",
};

export class DoclingPdfConversion
{
  constructor(private readonly configuration: DoclingPdfConfiguration)
  {}

  /**
   * Turns a PDF, a Word file, a spreadsheet or a photo of a page (JPEG or PNG) into Markdown. A photo is one page, read
   * by OCR; the pages of a spreadsheet are its sheets; a Word file has none, and is always read whole.
   */
  async pdfToMarkdown(
    pdf: Uint8Array,
    signal: AbortSignal,
    lastPage: number,
    contentType: string = "application/pdf",
    firstPage = 1,
  ): Promise<PdfConversion>
  {
    async function* chunks(): AsyncGenerator<Uint8Array>
    {
      await Promise.resolve();
      yield pdf;
    }
    signal.throwIfAborted();
    const deadline = AbortSignal.timeout(this.configuration.timeoutMs);
    const requestSignal = AbortSignal.any([signal, deadline]);
    const boundary = `jarvix-${randomUUID()}`;
    const options = {
      ...this.configuration.options,
      page_range: [firstPage, lastPage],
      md_page_break_placeholder: `\n\n${pageBreakMarker}\n\n`,
    };
    async function* multipart(): AsyncGenerator<Uint8Array>
    {
      for (const [name, value] of Object.entries(options))
      {
        for (const part of Array.isArray(value) ? value : [value])
        {
          yield Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${String(part)}\r\n`,
          );
        }
      }
      yield Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="document.${
          fileExtensions[contentType] ?? "pdf"
        }"\r\n`
          + `Content-Type: ${contentType}\r\n\r\n`,
      );
      yield* chunks();
      yield Buffer.from(`\r\n--${boundary}--\r\n`);
    }
    const upload = Readable.from(multipart(), { objectMode: false });
    const iterator = upload[Symbol.asyncIterator]();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller)
      {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(ByteChunkSchema.parse(next.value));
      },
      cancel()
      {
        upload.destroy();
      },
    });
    const submit: StreamingRequestInit = {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body,
      duplex: "half",
    };
    try
    {
      const submitted = await this.request("/v1/convert/file/async", TaskSchema, requestSignal, submit);
      const taskId = encodeURIComponent(submitted.task_id);
      let status = submitted.task_status;
      while (status === "pending" || status === "started")
      {
        await delay(500, undefined, { signal: requestSignal });
        const task = await this.request(`/v1/status/poll/${taskId}`, TaskSchema, requestSignal);
        if (task.task_id !== submitted.task_id)
        {
          throw new PdfConversionError("Docling returned a different task");
        }
        status = task.task_status;
      }
      if (status !== "success")
      {
        throw new PdfConversionError(`Docling conversion ended with status ${status}`);
      }
      const result = await this.request(`/v1/result/${taskId}`, ResultSchema, requestSignal);
      const pages = Object.entries(result.confidence?.pages ?? {});
      return {
        markdown: result.document.md_content,
        pageCount: pages.length,
        scannedPages: pages.flatMap(([page, confidence]) =>
          confidence.ocr_score === null || confidence.ocr_score === undefined ? [] : [Number(page)]
        ),
      };
    }
    catch (error)
    {
      signal.throwIfAborted();
      if (deadline.aborted) throw new PdfConversionError("Docling conversion timed out", { cause: error });
      throw error;
    }
    finally
    {
      upload.destroy();
    }
  }

  private async request<Result>(
    path: string,
    schema: z.ZodType<Result>,
    signal: AbortSignal,
    options?: RequestInit,
  ): Promise<Result>
  {
    signal.throwIfAborted();
    const headers = new Headers(options?.headers);
    headers.set("X-Api-Key", this.configuration.apiKey);
    let response;
    try
    {
      response = await fetch(new URL(path, this.configuration.url), {
        ...options,
        headers,
        redirect: "error",
        signal,
      });
    }
    catch (error)
    {
      signal.throwIfAborted();
      if (!(error instanceof TypeError)) throw error;
      throw new PdfConversionError("Docling request unavailable", { cause: error, away: true });
    }
    if (!response.ok)
    {
      await response.body?.cancel();
      throw new PdfConversionError(`Docling request failed with status ${String(response.status)}`, {
        away: response.status >= 500 || response.status === 429,
      });
    }
    let body: unknown;
    try
    {
      body = await response.json();
    }
    catch (error)
    {
      signal.throwIfAborted();
      if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
      throw new PdfConversionError("Docling response could not be read as JSON", { cause: error });
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new PdfConversionError("Invalid Docling response");
    signal.throwIfAborted();
    return parsed.data;
  }
}
