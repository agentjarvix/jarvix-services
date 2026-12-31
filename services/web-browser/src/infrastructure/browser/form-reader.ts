import { createHash } from "node:crypto";
import type { ElementHandle } from "playwright-core";
import {
  describeForm,
  type DrawnForm,
  type FormBox,
  type FormBoxKind,
  type FormDescriptor,
  type FormDetails,
  type FormField,
  targetAddressOf,
} from "../../domain/services/form-descriptor.ts";

/** A box as the page has it: its number is missing when the text of the page did not list it. */
interface DrawnBox
{
  readonly ref: number | null;
  readonly name: string;
  readonly kind: FormBoxKind;
  readonly editable: boolean;
  readonly value: string | null;
}

/** All that is read of a form inside the browser, at one moment. */
interface DrawnWhole
{
  readonly form: Omit<DrawnForm, "target">;
  /** As it is written: relative to `base`, or empty. */
  readonly action: string;
  readonly base: string;
  readonly buttonRef: number | null;
  readonly boxes: readonly DrawnBox[];
  readonly regionText: string;
  readonly hiddenNames: readonly string[];
}

/** What the form of a button is now, and what it holds. */
export interface FormReading
{
  readonly form: FormDescriptor;
  /** Null when a box or the button has no number in the page's text: what cannot be named cannot be approved. */
  readonly details: FormDetails | null;
}

/**
 * Reads the form of a button: what it is, and what is in the boxes that a person sees. `labels` are those of the numbers
 * of the page, in order.
 */
export async function readForm(
  button: ElementHandle<Element>,
  labels: readonly string[],
): Promise<FormReading>
{
  const drawn = await button.evaluate((element: Element): DrawnWhole =>
  {
    const isButton = element instanceof HTMLButtonElement || element instanceof HTMLInputElement;
    const form = isButton ? element.form : element.closest("form");
    const controls = form === null
      ? document.querySelectorAll("input, select, textarea")
      : [...form.elements];
    const refOf = (place: Element): number | null =>
    {
      const written = place.getAttribute("data-jx-ref");
      return written === null ? null : Number(written);
    };
    const kindOf = (box: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement): FormBoxKind =>
    {
      if (box instanceof HTMLSelectElement) return box.multiple ? "OTHER" : "CHOICE";
      if (box instanceof HTMLTextAreaElement) return "TEXT";
      if (box.type === "password") return "PASSWORD";
      if (box.type === "checkbox") return "CHECK";
      if (box.type === "radio") return "RADIO";
      return box.type === "file" ? "OTHER" : "TEXT";
    };
    // The words that a person reads, which also choose the option again: none when another option says the same.
    const choiceOf = (box: HTMLSelectElement): string | null =>
    {
      const chosen = box.selectedOptions[0];
      if (chosen === undefined) return "";
      return [...box.options].filter((option) => option.label === chosen.label).length > 1
        ? null
        : chosen.label;
    };
    const fields: FormField[] = [];
    const boxes: DrawnBox[] = [];
    const hiddenNames: string[] = [];
    for (const box of controls)
    {
      if (
        !(box instanceof HTMLInputElement || box instanceof HTMLSelectElement
          || box instanceof HTMLTextAreaElement)
      ) continue;
      if (["submit", "button", "image", "reset"].includes(box.type)) continue;
      const givenName = box.getAttribute("name");
      if (
        box.type === "hidden" || box.getClientRects().length === 0
        || getComputedStyle(box).visibility === "hidden"
      )
      {
        if (givenName !== null && givenName !== "") hiddenNames.push(givenName);
        continue;
      }
      const name = givenName ?? (box.id === "" ? "(no name)" : box.id);
      fields.push({ name, required: box.required || box.getAttribute("aria-required") === "true" });
      const kind = kindOf(box);
      let value: string | null = null;
      if (kind === "TEXT") value = box.value;
      else if (box instanceof HTMLSelectElement && kind === "CHOICE") value = choiceOf(box);
      else if (box instanceof HTMLInputElement && (kind === "CHECK" || kind === "RADIO"))
      {
        value = String(box.checked);
      }
      const isReadOnly = !(box instanceof HTMLSelectElement) && (kind === "TEXT" || kind === "PASSWORD")
        && box.readOnly;
      boxes.push({
        ref: refOf(box),
        name,
        kind: kind === "CHOICE" && value === null ? "OTHER" : kind,
        editable: !isReadOnly && !box.matches(":disabled") && box.closest("[aria-disabled=\"true\"]") === null
          && box.getAttribute("aria-readonly") !== "true",
        value,
      });
    }
    // The form's own region: as far up as there is no other form, which in a list is the row.
    let region: Element = form ?? document.body;
    while (region !== document.body)
    {
      const above: Element | null = region.parentElement;
      if (above === null || above.querySelectorAll("form").length > 1) break;
      region = above;
    }
    const words: string[] = [];
    const texts = document.createTreeWalker(region, NodeFilter.SHOW_TEXT);
    while (texts.nextNode() !== null)
    {
      const holder = texts.currentNode.parentElement;
      if (holder === null || holder.closest("script, style, noscript, template, textarea, select") !== null)
      {
        continue;
      }
      if (holder.checkVisibility({ visibilityProperty: true }))
      {
        words.push(texts.currentNode.textContent ?? "");
      }
    }
    // Read from the attributes: a box named "action" would hide the property of the form.
    const action = element.getAttribute("formaction") ?? form?.getAttribute("action") ?? "";
    const names = [
      element.getAttribute("aria-label"),
      element instanceof HTMLElement ? element.innerText : "",
      element instanceof HTMLInputElement ? element.value : "",
      element.getAttribute("title"),
    ];
    return {
      form: {
        address: location.href,
        button: names.find((name) => name !== null && name.trim() !== "") ?? "",
        fields,
      },
      action,
      base: document.baseURI,
      buttonRef: element.isConnected ? refOf(element) : null,
      boxes,
      regionText: words.join(" ").replace(/\s+/gu, " ").trim(),
      hiddenNames,
    };
  });
  const target = targetAddressOf(drawn.action, drawn.form.address, drawn.base);
  const boxes: FormBox[] = [];
  for (const { ref, value, ...box } of drawn.boxes)
  {
    if (ref === null) break;
    boxes.push({ ref, ...box, label: labels[ref - 1] ?? "", ...(value === null ? {} : { value }) });
  }
  return {
    form: describeForm({ ...drawn.form, target }),
    details: drawn.buttonRef === null || boxes.length !== drawn.boxes.length ? null : {
      buttonRef: drawn.buttonRef,
      boxes,
      targetAddress: target,
      regionDigest: createHash("sha256").update(drawn.regionText).digest("hex"),
      hiddenNames: drawn.hiddenNames,
    },
  };
}
