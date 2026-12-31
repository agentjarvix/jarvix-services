/** A note names a passage to correct that was never in the version it gives, or that is the note itself. */
export class PassageNotInVersionError extends Error
{
  public constructor()
  {
    super("The passage to correct is not in that version");
    this.name = "PassageNotInVersionError";
  }
}
