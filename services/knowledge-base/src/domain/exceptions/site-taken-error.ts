/** A site cannot be added: another source in use has its address, or its id is of a source of another kind. */
export class SiteTakenError extends Error
{
  public constructor(what: "address" | "id")
  {
    super(`The ${what} of the site is of another source: remove that one first`);
    this.name = "SiteTakenError";
  }
}
