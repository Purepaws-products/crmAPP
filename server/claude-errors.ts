// Says what went wrong with a Claude call in words the owner can act on.
import Anthropic from '@anthropic-ai/sdk';

/** null when the error did not come from Claude. */
export function claudeProblem(err: unknown): string | null {
  if (!(err instanceof Anthropic.APIError)) return null;
  if (/credit balance|billing/i.test(err.message)) return 'The Claude account is out of credit. Add credit at platform.claude.com under Billing, then try again.';
  if (err.status === 401 || err.status === 403) return 'Claude refused the key on the server. Check ANTHROPIC_API_KEY in hPanel.';
  if (err.status === 429) return 'Claude is at its usage limit right now. Wait a minute and try again.';
  if (err.status === undefined) return "Couldn't reach Claude. Try again in a minute.";
  if (err.status >= 500) return 'Claude is busy or down right now. Try again in a few minutes.';
  return `Claude refused the request (${err.status}). The server log has the details.`;
}
