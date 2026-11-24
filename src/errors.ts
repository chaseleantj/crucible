/**
 * A problem the person running crucible can fix: a mistyped command, a run that
 * does not exist, an experiment that does not load. It exits 2, and the CLI
 * prints `hint` under the message, such as the command that was meant.
 */
export class UserError extends Error {
  readonly exitCode: number;
  readonly hint: string | undefined;

  constructor(message: string, { exitCode = 2, hint }: { exitCode?: number; hint?: string } = {}) {
    super(message);
    this.name = "UserError";
    this.exitCode = exitCode;
    this.hint = hint;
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
