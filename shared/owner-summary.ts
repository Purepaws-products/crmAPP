// The owner's morning summary. See server/owner-summary.ts.

export interface OwnerSummary {
  day: string;
  yesterday: string;
  to_pack: string;
  missing_awb: string;
  ads: string;
  materials: string;
  attention: string;
  /** The whole summary as one message (email, and the preview). */
  text: string;
  /** The WhatsApp template's variables. */
  params: string[];
}

export interface OwnerSummaryStatus {
  on: boolean;
  phones: string[];
  emails: string[];
  last_sent: string | null;
  /** The template is approved in WhatsApp. */
  template_ok: boolean;
  preview: OwnerSummary;
}
