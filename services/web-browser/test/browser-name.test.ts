import { expect, it } from "vitest";
import { listedNames } from "../src/infrastructure/browser/browser-name.ts";

it("takes only HeadlessChrome out of the names that a browser lists", () =>
{
  const names = "\"HeadlessChrome\";v=\"161\", \"Chromium\";v=\"161\", \"Not;A=Brand\";v=\"24\"";
  const left = "\"Chromium\";v=\"161\", \"Not;A=Brand\";v=\"24\"";
  expect(listedNames("sec-ch-ua", names)).toBe(left);
  expect(listedNames("Sec-CH-UA-Full-Version-List", names)).toBe(left);
  expect(listedNames("sec-ch-ua", left)).toBe(left);
  expect(listedNames("sec-ch-ua-platform", "\"Linux\"")).toBe("\"Linux\"");
  expect(listedNames("sec-ch-ua", "\"Not,A\";v=\"8\", \"HeadlessChrome\";v=\"161\"")).toBe(
    "\"Not,A\";v=\"8\"",
  );
  expect(listedNames("x-other", names)).toBe(names);
});
