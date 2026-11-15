export class UserError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 2) {
    super(message);
    this.name = "UserError";
    this.exitCode = exitCode;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The environment failed, not the agent: the guest, its network, or the
 * inference gateway. The runner relaunches a producer once after one of these.
 */
export class InfrastructureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InfrastructureError";
  }
}

/** A thrown error is the environment's unless Crucible itself raised it as a judgement about the run. */
export function isInfrastructureFailure(error: unknown): boolean {
  return error instanceof InfrastructureError || !(error instanceof UserError);
}
