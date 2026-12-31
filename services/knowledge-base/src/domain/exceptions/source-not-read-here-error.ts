/** A reading ended after its source was removed, or became a site that the platform reads: what it read is not kept. */
export class SourceNotReadHereError extends Error
{
  public constructor()
  {
    super("The source was removed, or the platform reads it now");
    this.name = "SourceNotReadHereError";
  }
}
