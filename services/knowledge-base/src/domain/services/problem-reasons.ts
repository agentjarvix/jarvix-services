/** Why a source was not read, in a word, for a reader that shows its own text and not the reason. */
export const problemCodes = [
  "NOT_OPENED",
  "NOT_LEGIBLE",
  "TOO_LARGE",
  "GROUP_LEFT",
  "ROUND_FULL",
  "OTHER",
] as const;
export type ProblemCode = typeof problemCodes[number];

/** The reasons that a reading writes. One that is not here gets its code by its start, in `starts`. */
export const problemReasons = {
  linkExpired: "O arquivo expirou. Envie de novo.",
  fileNotFetched: "The file could not be fetched",
  fileGone: "The file is not there any more",
  fileNotAccepted: "The file is not a PDF, a Word file (.docx), a spreadsheet (.xlsx), a JPEG or a PNG",
  addressNotFile: "The address did not give a PDF, a Word file (.docx) or a spreadsheet (.xlsx)",
  addressNotPage: "The address did not give a page",
  fileExpandsTooMuch:
    "The file has more than 200 MB or 10,000 parts inside it, which is the most that is read",
  fileNotRead: "The file could not be read",
  fileSaysNothing: "The file says nothing a reader can use",
  scanWithoutText: "The file is a scan and no text could be read from it",
  pageNotRead: "The page could not be read",
  pageTooNested: "The page is too deeply nested to be read",
  pageSaysNothing: "The page says nothing a reader can use",
  readingNotSetUp: "PDF reading is not set up in this service",
} as const;

/** The reason for the files of a site that were not read because a round reads no more than `max` of them: how many were left. */
export function filesLeftOutReason(max: number, left: number): string
{
  return `Files past ${String(max)} in one round were not read: ${String(left)}`;
}

/** The reason for a kind of page that is not followed any more: this many pages in a row said nothing that the site did not say already. */
export function groupStoppedReason(group: string, idlePages: number): string
{
  return `Stopped following ${group}: ${String(idlePages)} pages in a row with no new text`;
}

/** The reason for a site that has more addresses than one round holds: the rest is not read. */
export function roundFullReason(roundMax: number): string
{
  return `Addresses past ${String(roundMax)} in one round were not read`;
}

/** The reason for a file of more pages than are read. */
export function tooManyPagesReason(maximumPages: number): string
{
  return `The file has more than ${String(maximumPages)} pages, which is the most that is read`;
}

/** The reason for a spreadsheet of more sheets than are read. */
export function tooManySheetsReason(maximumSheets: number): string
{
  return `The file has more than ${String(maximumSheets)} sheets, which is the most that is read`;
}

/** The reason for a file that the converter did not turn into text, with what the converter said. */
export function notConvertedReason(said: string): string
{
  return `${problemReasons.fileNotRead}: ${said}`;
}

const fixed: ReadonlyMap<string, ProblemCode> = new Map([
  [problemReasons.linkExpired, "NOT_OPENED"],
  [problemReasons.fileNotFetched, "NOT_OPENED"],
  [problemReasons.fileGone, "NOT_OPENED"],
  [problemReasons.fileNotAccepted, "NOT_OPENED"],
  [problemReasons.addressNotFile, "NOT_OPENED"],
  [problemReasons.addressNotPage, "NOT_OPENED"],
  [problemReasons.fileExpandsTooMuch, "TOO_LARGE"],
  [problemReasons.fileNotRead, "NOT_LEGIBLE"],
  [problemReasons.fileSaysNothing, "NOT_LEGIBLE"],
  [problemReasons.scanWithoutText, "NOT_LEGIBLE"],
  [problemReasons.pageNotRead, "NOT_LEGIBLE"],
  [problemReasons.pageTooNested, "NOT_LEGIBLE"],
  [problemReasons.pageSaysNothing, "NOT_LEGIBLE"],
  [problemReasons.readingNotSetUp, "OTHER"],
]);

interface CodeOfStart
{
  readonly start: string;
  readonly code: ProblemCode;
}

/** The reasons that carry a number, an address or what another program said, by how they start. The first one wins. */
const starts: readonly CodeOfStart[] = [
  // The converter was away or refused the call: nothing is known of the file.
  { start: notConvertedReason("Docling request"), code: "OTHER" },
  { start: notConvertedReason(""), code: "NOT_LEGIBLE" },
  { start: "The file has more than ", code: "TOO_LARGE" },
  { start: "The body is larger than ", code: "TOO_LARGE" },
  { start: "The page is larger than ", code: "TOO_LARGE" },
  { start: "The name ", code: "NOT_OPENED" },
  { start: "The address is not ", code: "NOT_OPENED" },
  { start: "The address does not give ", code: "NOT_OPENED" },
  { start: "An address with ", code: "NOT_OPENED" },
  { start: "Only ", code: "NOT_OPENED" },
  { start: "A redirect ", code: "NOT_OPENED" },
  { start: "More than ", code: "NOT_OPENED" },
  { start: "The site ", code: "NOT_OPENED" },
  { start: "The fetch took ", code: "NOT_OPENED" },
  { start: "The page leads to ", code: "NOT_OPENED" },
  { start: "The page took ", code: "NOT_OPENED" },
  { start: "The link is not ", code: "NOT_OPENED" },
  // Our browser was away or full, which says nothing of the page.
  { start: "The Web Browser ", code: "OTHER" },
  { start: "Stopped following ", code: "GROUP_LEFT" },
  { start: "Addresses past ", code: "ROUND_FULL" },
  { start: "Files past ", code: "ROUND_FULL" },
];

/** The code of a reason, or null for one that was given none. */
export function knownProblemCode(reason: string): ProblemCode | null
{
  return fixed.get(reason) ?? starts.find(({ start }) => reason.startsWith(start))?.code ?? null;
}

/** The code of a reason as it was kept. One that no version here wrote is OTHER. */
export function problemCodeOf(reason: string): ProblemCode
{
  return knownProblemCode(reason) ?? "OTHER";
}
