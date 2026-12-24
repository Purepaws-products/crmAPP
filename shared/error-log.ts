/** One problem in the error log (see server/error-log.ts). */
export interface ErrorEntry {
  id: number;
  /** First seen. */
  at: string;
  /** Last seen: the same open problem again only counts up. */
  last_at: string;
  count: number;
  area: string;
  title: string;
  message: string;
  /** Google's or the server's raw details, as JSON text. */
  details: string | null;
  /** Where in the CRM to fix it. */
  link: string | null;
  resolved_at: string | null;
  /** What to do, for the common ones. */
  hint: string | null;
}
