export class ProviderStorageError extends Error
{
  constructor(message: string, readonly retryable = false, options?: ErrorOptions)
  {
    super(message, options);
    this.name = "ProviderStorageError";
  }
}
