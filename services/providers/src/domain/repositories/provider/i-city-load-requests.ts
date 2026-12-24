/** The ask that a city's Places load start, made by a search that landed on it. */
export interface ICityLoadRequests
{
  /** Enables the Overture load of a city by cities-of-world's id; a city already asked for is left as it is. */
  request(cityRegionId: string): Promise<void>;
}
