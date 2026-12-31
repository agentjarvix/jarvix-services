/** A note that corrects a passage is given agents of its own: it answers for those of the source it corrects, never for others. */
export class CorrectionHasItsOwnAgentsError extends Error
{
  public constructor()
  {
    super(
      "A note that corrects a passage answers for the agents of the source it corrects, so it takes none of its own",
    );
    this.name = "CorrectionHasItsOwnAgentsError";
  }
}
