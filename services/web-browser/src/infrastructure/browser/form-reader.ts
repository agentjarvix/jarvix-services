import type { Locator } from "playwright-core";
import type { DrawnForm, FormField } from "../../domain/services/form-descriptor.ts";
import { describeForm, type FormDescriptor } from "../../domain/services/form-descriptor.ts";

/** What the form of a button is now: its boxes that a person sees, where it goes, and the button. No value is read. */
export async function readForm(button: Locator): Promise<FormDescriptor>
{
  const drawn = await button.evaluate((element: Element): DrawnForm =>
  {
    const isButton = element instanceof HTMLButtonElement || element instanceof HTMLInputElement;
    const form = isButton ? element.form : element.closest("form");
    const boxes = form === null
      ? document.querySelectorAll("input, select, textarea")
      : [...form.elements];
    const fields: FormField[] = [];
    for (const box of boxes)
    {
      if (
        !(box instanceof HTMLInputElement || box instanceof HTMLSelectElement
          || box instanceof HTMLTextAreaElement)
      ) continue;
      if (["hidden", "submit", "button", "image", "reset"].includes(box.type)) continue;
      if (box.getClientRects().length === 0 || getComputedStyle(box).visibility === "hidden") continue;
      fields.push({
        name: box.getAttribute("name") ?? (box.id === "" ? "(no name)" : box.id),
        required: box.required || box.getAttribute("aria-required") === "true",
      });
    }
    // Read from the attributes: a box named "action" would hide the property of the form.
    const target = element.getAttribute("formaction") ?? form?.getAttribute("action") ?? "";
    const words = [
      element.getAttribute("aria-label"),
      element instanceof HTMLElement ? element.innerText : "",
      element instanceof HTMLInputElement ? element.value : "",
      element.getAttribute("title"),
    ];
    return {
      address: location.href,
      target: target === "" ? location.href : new URL(target, document.baseURI).href,
      button: words.find((word) => word !== null && word.trim() !== "") ?? "",
      fields,
    };
  });
  return describeForm(drawn);
}
