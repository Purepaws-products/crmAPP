import { useState } from 'react';
import { Mail, Play, RefreshCw } from 'lucide-react';
import {
  WORKFLOW_AUDIENCE_LABELS,
  type EnrollmentStatus,
  type Workflow,
  type WorkflowStatus,
  type WorkflowStep,
} from '../../shared/domain.ts';
import { ApiError, useEmailPreview, useEmailStatus, useRunWorkflows, useSendTestEmail } from '../api.ts';
import { fmtRelative } from '../format.ts';
import { useToast } from './Toast.tsx';

/** Resend connection, today's sending budget and the last run, with a Run now button. */
export function EmailStatusBar() {
  const { data } = useEmailStatus();
  const run = useRunWorkflows();
  const toast = useToast();
  if (!data) return null;

  if (!data.configured) {
    return (
      <div className="store-sync">
        <Mail aria-hidden />
        <span>
          <strong>Email sending is off.</strong>{' '}
          <span className="muted">
            Connect Resend by adding {data.missing.join(', ')} to the server settings. You can still write and preview workflows.
          </span>
        </span>
      </div>
    );
  }

  const busy = data.running || run.isPending;
  const last = data.last;
  return (
    <div className={`store-sync${last && !last.ok ? ' failed' : ''}`}>
      <Mail aria-hidden />
      <span>
        <strong>Sending as {data.from}</strong>{' '}
        <span className="muted">
          {data.sentLast24h} of {data.dailyLimit} emails in the last 24 hours · sends {data.sendHours}
          {data.blockedReason ? ` · ${data.blockedReason}` : ''}
          {busy ? ' · Running…' : last ? ` · Last run ${fmtRelative(last.at)}: ${last.message}` : ''}
        </span>
      </span>
      <button
        className="btn btn-sm"
        disabled={busy || !!data.blockedReason}
        onClick={() =>
          run.mutate(undefined, {
            onSuccess: (s) => toast(s.running ? 'Running. Emails are going out now.' : (s.last?.message ?? 'Done')),
            onError: (e) => toast(e.message),
          })
        }
      >
        <RefreshCw aria-hidden className={busy ? 'spin' : undefined} />
        {busy ? 'Running…' : 'Run now'}
      </button>
    </div>
  );
}

export function WorkflowStatusBadge({ status }: { status: WorkflowStatus }) {
  return status === 'active' ? (
    <span className="badge won">
      <Play aria-hidden /> On
    </span>
  ) : (
    <span className="badge lost">Paused</span>
  );
}

const ENROLLMENT_LABELS: Record<EnrollmentStatus, string> = {
  active: 'In sequence',
  completed: 'Finished',
  ordered: 'Ordered',
  unsubscribed: 'Unsubscribed',
  removed: 'Removed',
  failed: "Couldn't deliver",
};

export function EnrollmentBadge({ status }: { status: EnrollmentStatus }) {
  const cls = status === 'ordered' ? 'badge won' : status === 'active' ? 'badge' : 'badge lost';
  return <span className={cls}>{ENROLLMENT_LABELS[status]}</span>;
}

/** Cumulative day each email goes out, counted from the day someone joins. */
export const sendDays = (steps: Pick<WorkflowStep, 'delay_days'>[]) =>
  steps.reduce<number[]>((acc, s, i) => [...acc, (i ? acc[i - 1] : 0) + s.delay_days], []);

export function ruleSentence(wf: Pick<Workflow, 'audience' | 'inactive_days'>) {
  const who = WORKFLOW_AUDIENCE_LABELS[wf.audience];
  const quiet =
    wf.audience === 'customers'
      ? `with no order in the last ${wf.inactive_days} days`
      : wf.audience === 'leads'
        ? `added at least ${wf.inactive_days} days ago`
        : `quiet for ${wf.inactive_days}+ days`;
  return `${who}, ${quiet}`;
}

export function spanSentence(steps: Pick<WorkflowStep, 'delay_days'>[]) {
  const days = sendDays(steps);
  const total = days.at(-1) ?? 0;
  const n = steps.length;
  return `${n} ${n === 1 ? 'email' : 'emails'}${n > 1 ? ` over ${total} days` : ''}`;
}

/** Renders an email exactly as the server will send it, in a sandboxed frame. */
export function EmailPreview({
  workflowId,
  step,
  height = 560,
}: {
  workflowId: number | null;
  step: Pick<WorkflowStep, 'subject' | 'body' | 'button_label'> | null;
  height?: number;
}) {
  const { data, isFetching } = useEmailPreview(workflowId, step);
  if (!step || !step.subject.trim() || !step.body.trim())
    return <div className="email-preview empty">Add a subject and a message to see the preview.</div>;
  return (
    <div className="email-preview" aria-busy={isFetching}>
      <div className="email-preview-subject">
        <span className="subtle">Subject</span>
        <strong>{data?.subject ?? step.subject}</strong>
      </div>
      {data && (
        <iframe title="Email preview" sandbox="" srcDoc={data.html} style={{ height }} />
      )}
    </div>
  );
}

/** Sends one email to a team address, marked [Test]. */
export function SendTestForm({ workflowId, position, enabled }: { workflowId: number; position: number; enabled: boolean }) {
  const [to, setTo] = useState('');
  const send = useSendTestEmail();
  const toast = useToast();
  const error = send.error instanceof ApiError ? send.error.message : send.error ? 'Could not send the test.' : null;
  return (
    <form
      className="test-form"
      onSubmit={(e) => {
        e.preventDefault();
        send.mutate({ workflowId, position, to }, { onSuccess: () => toast(`Test email sent to ${to}`) });
      }}
    >
      <label htmlFor={`test-to-${position}`} className="subtle">Send a test to</label>
      <div className="test-row">
        <input
          id={`test-to-${position}`}
          className="input"
          type="email"
          placeholder="you@example.com"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          disabled={!enabled}
        />
        <button className="btn" disabled={!enabled || !to || send.isPending}>
          {send.isPending ? 'Sending…' : 'Send test'}
        </button>
      </div>
      {!enabled && <span className="subtle">Available once Resend is connected.</span>}
      {error && <span className="field-error">{error}</span>}
    </form>
  );
}
