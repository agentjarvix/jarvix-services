/** A box that a person sees in a form, by the name that the site gave it and never by what is in it. */
export interface FormField
{
  readonly name: string;
  readonly required: boolean;
}

/**
 * What a form is, without any value: what a person approves, and what the code compares with the page just before the
 * click. The changing parts of an address, such as the number of a request, are `*`.
 */
export interface FormDescriptor
{
  readonly origin: string;
  readonly path: string;
  /** Where the form is sent; the page's own address when the form says none. */
  readonly target: string;
  readonly button: string;
  readonly fields: readonly FormField[];
}

/** `OTHER` is a box that one value cannot describe: a file, a choice of several options, or one of two that read the same. */
export type FormBoxKind = "TEXT" | "CHOICE" | "CHECK" | "RADIO" | "PASSWORD" | "OTHER";

/** A box that a person sees in a form, with what is in it now. */
export interface FormBox
{
  /** Its number in the page given with it. */
  readonly ref: number;
  /** As in the descriptor. */
  readonly name: string;
  /** As in the text of the page. */
  readonly label: string;
  readonly kind: FormBoxKind;
  /** Whether a person can change it. */
  readonly editable: boolean;
  /** What `submit` takes to leave it as it is, for a choice the words of the option; `PASSWORD` and `OTHER` have none. */
  readonly value?: string;
}

/** What a form holds, for a person to approve and for whoever sends it to compare with. Never logged. */
export interface FormDetails
{
  /** The number of the button in the page given with it. */
  readonly buttonRef: number;
  /** In the order of the page: the descriptor alone does not tell two boxes that changed places. */
  readonly boxes: readonly FormBox[];
  /** Where the form is sent, whole. */
  readonly targetAddress: string;
  /**
   * SHA-256 of the visible words around the form, up to the next form: in a list, the row and so which item it is of. What
   * is in the boxes is not in it.
   */
  readonly regionDigest: string;
  /** The names of the boxes that nobody sees, in order. Their values, such as a token, may change at each load. */
  readonly hiddenNames: readonly string[];
}

/** A form as the page has it, before its addresses are made into templates. */
export interface DrawnForm
{
  readonly address: string;
  readonly target: string;
  readonly button: string;
  readonly fields: readonly FormField[];
}

/** Where a form is sent, whole: its `action` from the base of the page, or the page itself when it says none. */
export function targetAddressOf(action: string, pageAddress: string, base: string): string
{
  if (action.trim() !== "") return new URL(action, base).href;
  const page = new URL(pageAddress);
  page.hash = "";
  return page.href;
}

/** A piece of an address that names one thing among many: a number, a UUID, or a long code with digits. */
function isChanging(piece: string): boolean
{
  return /^\d+$/u.test(piece)
    || /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(piece)
    || (piece.length >= 16 && /\d/u.test(piece));
}

/** The path and the query of an address with `*` in place of what changes from one time to the next. */
export function addressTemplate(address: string): string
{
  const url = new URL(address);
  const path = url.pathname.split("/").map((piece) => isChanging(piece) ? "*" : piece).join("/");
  const query = [...url.searchParams].map(([name, value]) => `${name}=${isChanging(value) ? "*" : value}`);
  return query.length === 0 ? path : `${path}?${query.join("&")}`;
}

function byName(fields: readonly FormField[]): readonly FormField[]
{
  return fields.toSorted((one, other) => one.name < other.name ? -1 : one.name > other.name ? 1 : 0);
}

/** The descriptor of a form; the boxes that share a name, as the choices of one question, are one field. */
export function describeForm(drawn: DrawnForm): FormDescriptor
{
  const required = new Map<string, boolean>();
  for (const field of drawn.fields)
  {
    required.set(field.name, field.required || required.get(field.name) === true);
  }
  return {
    origin: new URL(drawn.address).origin,
    path: addressTemplate(drawn.address),
    target: new URL(drawn.target).origin + addressTemplate(drawn.target),
    button: drawn.button.replace(/\s+/gu, " ").trim().toLowerCase(),
    fields: byName([...required].map(([name, isRequired]) => ({ name, required: isRequired }))),
  };
}

/** Whether two descriptors are the same form, whatever the order of their fields. */
export function isSameForm(one: FormDescriptor, other: FormDescriptor): boolean
{
  const [mine, theirs] = [byName(one.fields), byName(other.fields)];
  return one.origin === other.origin && one.path === other.path && one.target === other.target
    && one.button === other.button && mine.length === theirs.length
    && mine.every((field, index) =>
      field.name === theirs[index]?.name && field.required === theirs[index].required
    );
}
