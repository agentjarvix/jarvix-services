/** Only a site may be left with no agent, because it can be turned on again: anything else that nobody reads is removed. */
export class SourceNeedsAgentsError extends Error
{
  public constructor()
  {
    super("Only a site can be left with no agent: remove the source instead");
    this.name = "SourceNeedsAgentsError";
  }
}
