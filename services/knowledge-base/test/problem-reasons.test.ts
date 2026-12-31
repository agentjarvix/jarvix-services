import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import typescript from "typescript";
import { describe, expect, it } from "vitest";
import {
  filesLeftOutReason,
  groupStoppedReason,
  knownProblemCode,
  notConvertedReason,
  problemCodeOf,
  problemReasons,
  roundFullReason,
  tooManyPagesReason,
  tooManySheetsReason,
} from "../src/domain/services/problem-reasons.ts";

/** What stands for the part of a reason that is known only when it is written. */
const anything = "x";

function sourceOf(path: string): typescript.SourceFile
{
  const file = fileURLToPath(new URL(`../src/${path}`, import.meta.url));
  return typescript.createSourceFile(file, readFileSync(file, "utf8"), typescript.ScriptTarget.Latest, true);
}

function nodesOf(root: typescript.Node): readonly typescript.Node[]
{
  const nodes: typescript.Node[] = [root];
  root.forEachChild((child) =>
  {
    nodes.push(...nodesOf(child));
  });
  return nodes;
}

/** Every reason an expression can give, followed through the constants and functions of its file. */
function reasonsOf(expression: typescript.Expression, file: typescript.SourceFile): readonly string[]
{
  if (typescript.isStringLiteralLike(expression)) return [expression.text];
  if (typescript.isTemplateExpression(expression)) return [`${expression.head.text}${anything}`];
  if (typescript.isConditionalExpression(expression))
  {
    return [...reasonsOf(expression.whenTrue, file), ...reasonsOf(expression.whenFalse, file)];
  }
  if (typescript.isPropertyAccessExpression(expression))
  {
    const owner = expression.expression.getText(file);
    const reason = Object.entries(problemReasons).find(([name]) => name === expression.name.text);
    if (owner === "problemReasons" && reason !== undefined) return [reason[1]];
    // What a refused fetch says is asked of the files that refuse one, below.
    if (owner === "error" && expression.name.text === "message") return [];
  }
  if (typescript.isIdentifier(expression))
  {
    const constants = nodesOf(file).filter(typescript.isVariableDeclaration)
      .filter((declaration) => declaration.name.getText(file) === expression.text);
    const reasons = constants.flatMap((constant) =>
      constant.initializer === undefined ? [] : reasonsOf(constant.initializer, file)
    );
    if (reasons.length > 0) return reasons;
  }
  if (typescript.isCallExpression(expression))
  {
    const called = expression.expression.getText(file);
    if (called === "tooManyPagesReason") return [tooManyPagesReason(200)];
    if (called === "tooManySheetsReason") return [tooManySheetsReason(200)];
    if (called === "notConvertedReason") return [notConvertedReason(anything)];
    if (called === "groupStoppedReason") return [groupStoppedReason(anything, 50)];
    if (called === "roundFullReason") return [roundFullReason(5000)];
    const declared = nodesOf(file).filter(typescript.isFunctionDeclaration)
      .find((declaration) => declaration.name?.text === called);
    if (declared !== undefined)
    {
      return nodesOf(declared).filter(typescript.isReturnStatement).flatMap((returned) =>
        returned.expression === undefined ? [] : reasonsOf(returned.expression, file)
      );
    }
  }
  throw new Error(`No reason could be read from: ${expression.getText(file)}`);
}

describe("The code of a reason", () =>
{
  it.each(["application/sources/file-reader.ts", "application/sources/site-crawler.ts"])(
    "is known for every problem that %s records",
    (path) =>
    {
      const file = sourceOf(path);
      const calls = nodesOf(file).filter(typescript.isCallExpression)
        .filter((call) => call.expression.getText(file) === "problem");
      const reasons = calls.flatMap((call) =>
      {
        const reason = call.arguments.at(-1);
        if (reason === undefined) throw new Error("A problem with no reason");
        return reasonsOf(reason, file);
      });
      expect(calls.length).toBeGreaterThan(3);
      expect(reasons.length).toBeGreaterThan(3);
      expect(reasons.filter((reason) => knownProblemCode(reason) === null)).toEqual([]);
    },
  );

  it("starts with a phrase that no other start of the list begins with, so that an older list reads each as OTHER", () =>
  {
    const text = readFileSync(
      fileURLToPath(new URL("../src/domain/services/problem-reasons.ts", import.meta.url)),
      "utf8",
    );
    const others = [...text.matchAll(/\{ start: "([^"]+)", code: "(?!GROUP_LEFT|ROUND_FULL)[A-Z_]+" \}/g)]
      .map((match) => match[1] ?? "");
    expect(others.length).toBeGreaterThan(10);
    for (
      const reason of [
        groupStoppedReason("https://exemplo.test/agenda?mes", 50),
        roundFullReason(5000),
        filesLeftOutReason(300, 40),
      ]
    )
    {
      expect(others.filter((start) => reason.startsWith(start))).toEqual([]);
    }
  });

  it("is known for everything that a refused fetch says", () =>
  {
    const folder = fileURLToPath(new URL("../src/infrastructure/web", import.meta.url));
    const said = readdirSync(folder).flatMap((name) =>
    {
      const file = sourceOf(`infrastructure/web/${name}`);
      const refusals = nodesOf(file).filter(typescript.isNewExpression)
        .filter((made) => made.expression.getText(file) === "FetchRefusedError")
        .flatMap((made) => made.arguments?.[1] ?? [])
        // The texts of the browser's refusals are in a table, read below.
        .filter((message) => message.getText(file) !== "said.text")
        .flatMap((message) => reasonsOf(message, file));
      const ofTheBrowser = nodesOf(file).filter(typescript.isPropertyAssignment)
        .filter((property) => property.name.getText(file) === "text")
        .map((property) => property.initializer).filter(typescript.isStringLiteralLike)
        .map((text) => text.text);
      return [...refusals, ...ofTheBrowser];
    });
    expect(said).toContain("The page is larger than what is read");
    expect(said).toContain(`The site could not be reached: ${anything}`);
    expect(said.filter((reason) => knownProblemCode(reason) === null)).toEqual([]);
  });

  it.each([
    ["O arquivo expirou. Envie de novo.", "NOT_OPENED"],
    ["The site answered 500", "NOT_OPENED"],
    ["The name example.test did not resolve: Error", "NOT_OPENED"],
    ["The file could not be read: Docling conversion ended with status failure", "NOT_LEGIBLE"],
    ["The file could not be read: Docling request unavailable", "OTHER"],
    ["The file is a scan and no text could be read from it", "NOT_LEGIBLE"],
    ["The file has more than 200 pages, which is the most that is read", "TOO_LARGE"],
    ["The body is larger than 5242880 bytes", "TOO_LARGE"],
    ["PDF reading is not set up in this service", "OTHER"],
    [groupStoppedReason("https://exemplo.test/agenda?mes", 50), "GROUP_LEFT"],
    [roundFullReason(5000), "ROUND_FULL"],
    [filesLeftOutReason(300, 40), "ROUND_FULL"],
    ["Something an older version wrote", "OTHER"],
  ])("of %j is %s", (reason, code) =>
  {
    expect(problemCodeOf(reason)).toBe(code);
  });
});
