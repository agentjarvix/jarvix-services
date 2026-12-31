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

/** A form as the page has it, before its addresses are made into templates. */
export interface DrawnForm
{
  readonly address: string;
  readonly target: string;
  readonly button: string;
  readonly fields: readonly FormField[];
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
