export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_CONFIG_OR_PREREQ = 3;
export const EXIT_NOT_FOUND = 4;
export const EXIT_STATE_CORRUPT = 5;
export const EXIT_RUN_LOCKED = 6;
export const EXIT_SIGINT = 130;

export type ExitCode =
  | typeof EXIT_OK
  | typeof EXIT_FAILED
  | typeof EXIT_USAGE
  | typeof EXIT_CONFIG_OR_PREREQ
  | typeof EXIT_NOT_FOUND
  | typeof EXIT_STATE_CORRUPT
  | typeof EXIT_RUN_LOCKED
  | typeof EXIT_SIGINT;
