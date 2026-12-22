/** Sized for the backend Lambda, which has 256 MB of memory. */
export const SHEET_LIMITS = {
  fileBytes: 3 * 1024 * 1024,
  unpackedBytes: 30 * 1024 * 1024,
  rows: 10_000,
  columns: 60,
  columnNameLength: 60,
  cellLength: 500,
  redirects: 5,
  timeoutMs: 15_000,
} as const;
