/** A page came for a site that is not kept: it does not exist, it was removed, or the platform does not read it. */
export class SiteNotKeptError extends Error
{
  public constructor()
  {
    super("There is no such site for the platform to keep pages of");
    this.name = "SiteNotKeptError";
  }
}
