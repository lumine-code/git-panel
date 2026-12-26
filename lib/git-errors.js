/** @babel */

export { LargeRepoError } from "lumine";
export const MAX_STATUS_ENTRY_COUNT = 50000;

// Core preserves typed operation codes and diagnostics across worker transport.
export function isGitError(error) {
  return Boolean(error?.code?.startsWith?.("ERR_GIT_"));
}
