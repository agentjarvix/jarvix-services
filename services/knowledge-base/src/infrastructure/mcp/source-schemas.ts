import { z } from "zod";
import { sourceLanguages } from "../../domain/entities/passage.ts";
import { spreadsheetContentType, wordContentType } from "../office/office-file.ts";

export const LanguageSchema = z.enum(sourceLanguages).describe(
  "The language the source is written in: the search by words depends on it. simple for any other.",
);

/** What a person may send: a PDF, a Word file, a spreadsheet, a photo of a page, or an audio, which arrives as the text of what was said in it. */
export const uploadContentTypes = [
  "application/pdf",
  wordContentType,
  spreadsheetContentType,
  "image/jpeg",
  "image/png",
  "text/plain",
] as const;

/** A source is read from its address, so only an address of a site or file on the web is taken. */
export const WebAddressSchema = z.url({ protocol: /^https?$/u, hostname: z.regexes.domain }).max(2000);
/** What the platform says of a file the person sent: where to download it, and what it is called and is. */
export const UploadedFileShape = {
  url: z.url({ protocol: /^https?$/u, hostname: z.regexes.domain }).max(2000).describe(
    "The link the file is downloaded from, once. It is valid for a day.",
  ),
  name: z.string().trim().min(1).max(200).describe(
    "The file's name, as the person knows it: it is how the file is shown.",
  ),
  contentType: z.enum(uploadContentTypes).describe(
    "text/plain is what was said in an audio, written down by the platform: the storage has to give it as text/plain too.",
  ),
  language: LanguageSchema,
};
