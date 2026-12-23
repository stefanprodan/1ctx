import { BadSubstitutionError } from "../errors.js";

/**
 * A pattern that does not compile matches nothing, as in bash, but a negated
 * extglob becomes a lookahead, which RE2 lacks: bash would match, so a
 * silent "no" is wrong (1ctx extglob-unsupported)
 */
export function isUnsupportedPattern(regex: string): boolean {
  return regex.includes("(?!");
}

/** Outside [[ ]], which has a status for it, the statement fails with 1. */
export function unsupportedPattern(error: unknown): BadSubstitutionError {
  const message = (error as Error).message;
  return new BadSubstitutionError(message, "", `bash: ${message}\n`);
}

export function refuseUnsupportedPattern(error: unknown, regex: string): void {
  if (isUnsupportedPattern(regex)) throw unsupportedPattern(error);
}
