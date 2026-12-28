import { ApiError } from "./api";

/** Check both the editor's snapshot and the current storage revision before writing. */
export function checkRevision(current: string | undefined, expected: string | undefined): string {
  if (!current) throw new ApiError("Entry not found", 404);
  if (expected !== current) {
    throw new ApiError("This entry changed. Refresh the vault and review the latest version.", 409, "stale_entry");
  }
  return current;
}
