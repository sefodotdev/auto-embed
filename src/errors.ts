export enum ExitCode {
  Success = 0,
  UserConfig = 1,
  Parser = 2,
  ProviderApi = 3,
  VectorDb = 4,
  Integrity = 5,
}

export class AutoEmbedError extends Error {
  readonly exitCode: ExitCode;
  readonly hint?: string;

  constructor(message: string, exitCode: ExitCode = ExitCode.UserConfig, hint?: string) {
    super(message);
    this.name = "AutoEmbedError";
    this.exitCode = exitCode;
    this.hint = hint;
  }
}

/**
 * The one "the operator asked us to stop" error: the same message and exit code
 * wherever a stage notices the signal, so an interrupted run looks the same
 * whether it stopped between batches or while waiting for another run's lease.
 */
export function interruptedError(): AutoEmbedError {
  return new AutoEmbedError(
    "Ingestion interrupted.",
    ExitCode.UserConfig,
    "Re-run the same command to resume from the last committed batch.",
  );
}

export function isAutoEmbedError(err: unknown): err is AutoEmbedError {
  return err instanceof AutoEmbedError;
}
