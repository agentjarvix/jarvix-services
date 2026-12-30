/** What a taken place gives back when the page it held is done. */
export type Release = () => void;

/**
 * The places of one kind of reading, such as a conversation's. A place is taken at once or not at all: there is no
 * queue inside, so whoever asks is told "busy" immediately and decides what to do, and a pod never holds more pages
 * open than it was sized for.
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
