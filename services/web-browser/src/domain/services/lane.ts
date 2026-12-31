/** What a taken place gives back when the page it held is done. */
export type Release = () => void;

/**
 * The places that one pod has of one kind, such as a conversation's, so that it never holds more open than it was sized
 * for. A place is taken at once or not at all: who gets it is decided by the line that all the pods share.
 */
export class Lane
{
  private taken = 0;

  public constructor(public readonly places: number)
  {
    if (!Number.isInteger(places) || places < 1) throw new Error("A lane has at least one place");
  }

  /** A release for the place taken, or null when every place is taken. */
  public tryTake(): Release | null
  {
    if (this.taken >= this.places) return null;
    this.taken += 1;
    let released = false;
    return () =>
    {
      if (released) return;
      released = true;
      this.taken -= 1;
    };
  }

  public get inUse(): number
  {
    return this.taken;
  }
}
