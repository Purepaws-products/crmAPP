// Auto: Claude in Chrome makes queued free shots in Google Flow on the owner's PC.
// AutoCard (in the Video tab) sets it up; RunnerPage (/content?tab=auto) is the page Claude follows,
// one shot at a time, with plain labelled buttons it can find and press.
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Bot, Copy, KeyRound, Play } from 'lucide-react';
import { FAIL_REASONS, FAIL_REASON_LABELS, FLOW_URL, type FailReason } from '../../shared/video.ts';
import { makeRunnerKey, useAutoQueue, useRunnerKey, useVideoAction } from '../content-api.ts';
import { useToast } from '../components/Toast.tsx';

const copy = (text: string, toast: (m: string) => void, what = 'Copied') => navigator.clipboard.writeText(text).then(() => toast(what));
const runnerUrl = () => `${window.location.origin}/content?tab=auto`;

/** The instruction to save as a shortcut in the Claude extension; one press starts the day's run. */
export const autoInstruction = () =>
  [
    'Kochin Jerky video run.',
    `1. Open the CRM runner page ${runnerUrl()} in one tab and Google Flow (${FLOW_URL}) in another. Both should already be signed in.`,
    '2. On the runner page press "Next shot". If it says the queue is empty or to stop, stop and tell me.',
    '3. Do the numbered steps for that shot in the Flow tab, exactly as written. Paste the prompt exactly. Attach the listed pictures in the listed order.',
    '4. After you download the clip, go back to the runner page and wait until it no longer says "Making" and the "Next shot" button is back (up to 2 minutes). Then press "Next shot" again.',
    '5. If anything goes wrong, press the matching "It failed" button on the runner page and stop.',
    'Never buy credits, never change the Flow plan or account settings, and never choose a paid option. Make one shot at a time.',
  ].join('\n');

export function AutoCard() {
  const toast = useToast();
  const { data: key } = useRunnerKey();
  const { data: queue } = useAutoQueue();
  const act = useVideoAction();
  const [newKey, setNewKey] = useState<string | null>(null);
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const waiting = queue?.shots.filter((s) => s.status === 'queued').length ?? 0;
  const making = queue?.current;
  return (
    <section className="card">
      <div className="card-header ct-plan-head">
        <h2>
          <Bot aria-hidden /> Auto: Claude makes the clips in Flow
        </h2>
        <span className="subtle">
          {waiting} waiting{making ? ` · making ${making.title}, shot ${making.run.shot_no}` : ''}
        </span>
        <span className="ct-spacer" />
        <a className="btn btn-sm btn-primary" href="/content?tab=auto" target="_blank" rel="noreferrer">
          <Play aria-hidden /> Open the runner page
        </a>
        <button className="btn btn-sm" onClick={() => setOpen(!open)}>
          {open ? 'Hide setup' : 'Setup'}
        </button>
      </div>
      {open && (
        <div className="card-body ct-stack">
          <p className="subtle">Once: steps 1 to 3. Each day: send shots to Auto, start the helper, open Flow, run the saved instruction in the Claude extension.</p>
          <ol className="ct-steps">
            <li>
              <strong>Runner key.</strong> The helper on your PC uses it to fetch pictures and hand in clips. It can't open anything else in the CRM.{' '}
              {key?.created_at ? `Made ${new Date(key.created_at).toLocaleDateString('en-IN')}.` : 'None yet.'}
              <div className="ct-sheet-actions">
                <button
                  className="btn btn-sm"
                  onClick={() =>
                    (!key?.created_at || confirm('Make a new key? The old one stops working.')) &&
                    makeRunnerKey().then((k) => {
                      setNewKey(k.key);
                      void qc.invalidateQueries({ queryKey: ['content-runner-key'] });
                    }, (e: Error) => toast(e.message))
                  }
                >
                  <KeyRound aria-hidden /> {key?.created_at ? 'Make a new key' : 'Make a runner key'}
                </button>
                {key?.created_at && (
                  <button className="btn btn-sm" onClick={() => confirm('Turn the key off? The helper stops working until you make a new one.') && act.mutate({ path: '/runner-key', method: 'DELETE' }, { onSuccess: () => setNewKey(null) })}>
                    Turn the key off
                  </button>
                )}
              </div>
              {newKey && (
                <div className="ct-caption">
                  <span className="field-label">Your key (shown once; copy it into helper.json now)</span>
                  <code className="ct-key">{newKey}</code>
                  <button className="btn btn-sm" onClick={() => copy(newKey, toast, 'Key copied')}>
                    <Copy aria-hidden /> Copy
                  </button>
                </div>
              )}
            </li>
            <li>
              <strong>Helper.</strong> On the PC with the CRM code, run <code>npm run flow-helper</code> once. It makes <code>C:\KochinJerky\Flow\helper.json</code>; put in{' '}
              <code>"crm": "{window.location.origin}"</code> and the key, then run it again and leave the window open. It saves your character sheets in{' '}
              <code>C:\KochinJerky\Flow\refs</code> (toro-1.png and so on) and uploads each clip you download from Flow to the shot being made.
            </li>
            <li>
              <strong>Claude extension.</strong> Save this as a shortcut in the Claude extension (for example "Run video queue"):
              <pre className="ct-sheet-text">{autoInstruction()}</pre>
              <button className="btn btn-sm" onClick={() => copy(autoInstruction(), toast, 'Instruction copied')}>
                <Copy aria-hidden /> Copy the instruction
              </button>
            </li>
            <li>
              <strong>Tip.</strong> Upload your character sheets into Flow once, named the same as in the refs folder. Claude can then pick them inside Flow, which is more reliable than choosing files from the PC.
            </li>
          </ol>
          <p className="subtle">
            Safety: Claude takes one shot at a time and stops when free credits run out or Flow pauses (about 7:30 to 10:30 PM). A shot that fails 3 times, or waits over 6 hours, goes back to you to make by hand.
          </p>
        </div>
      )}
    </section>
  );
}

export function RunnerPage() {
  const toast = useToast();
  const { data: q, isLoading } = useAutoQueue(true);
  const act = useVideoAction();
  const [stop, setStop] = useState<string | null>(null);
  const shot = q?.current;
  const waiting = q?.shots.filter((s) => s.status === 'queued').length ?? 0;
  const next = () => {
    setStop(null);
    act.mutate({ path: '/queue/next' }, { onSuccess: (r) => !(r as { shot: unknown }).shot && setStop('The queue is empty. Stop: there is nothing more to make.'), onError: (e) => setStop(`Stop: ${e.message}`) });
  };
  const fail = (reason: FailReason) => shot && act.mutate({ path: `/runs/${shot.run.id}/fail`, body: { reason } }, { onSuccess: () => toast('Marked failed'), onError: (e) => toast(e.message) });
  if (isLoading || !q) return <div className="loading">Loading…</div>;
  return (
    <div className="ct-runner" id="runner">
      <section className="card">
        <div className="card-body ct-stack">
          <h2 id="runner-status">
            {shot ? `Making: ${shot.title}, shot ${shot.run.shot_no}` : waiting ? `${waiting} shot(s) waiting. Press "Next shot".` : 'The queue is empty. Stop: there is nothing more to make.'}
          </h2>
          <p className="subtle">
            Free credits left: {q.free.left} of {q.free.limit}
            {q.peak_now ? ' · Flow is paused for free video right now. Stop and run later.' : ''}
          </p>
          {stop && (
            <p className="ct-warn" id="runner-stop">
              {stop}
            </p>
          )}
          {!shot && (
            <div>
              <button className="btn btn-primary" id="next-shot" onClick={next} disabled={act.isPending}>
                <Play aria-hidden /> Next shot
              </button>
            </div>
          )}
        </div>
      </section>
      {shot && (
        <section className="card">
          <div className="card-body ct-stack">
            <p>
              <strong>Status:</strong> <span id="shot-status">Being made. Waiting for the clip from the helper.</span> Free credits left: {shot.left}. This shot uses {shot.run.credits}.
            </p>
            <ol className="ct-steps" id="steps">
              {shot.steps.map((s) => (
                <li key={s} style={{ whiteSpace: 'pre-wrap' }}>
                  {s}
                </li>
              ))}
            </ol>
            {shot.refs.length > 0 && (
              <p>
                <strong>Pictures, in order:</strong> {shot.refs.map((r) => r.name).join(', ')}
              </p>
            )}
            <span className="field-label">Prompt (paste exactly)</span>
            <pre className="ct-sheet-text" id="prompt">
              {shot.prompt}
            </pre>
            <div className="ct-sheet-actions">
              <button className="btn btn-sm" onClick={() => copy(shot.prompt, toast, 'Prompt copied')}>
                <Copy aria-hidden /> Copy prompt
              </button>
            </div>
            <span className="field-label">It failed</span>
            <div className="ct-sheet-actions" id="fail-buttons">
              {FAIL_REASONS.filter((r) => r !== 'timed_out').map((r) => (
                <button key={r} className="btn btn-sm" onClick={() => fail(r)} disabled={act.isPending}>
                  It failed: {FAIL_REASON_LABELS[r]}
                </button>
              ))}
            </div>
          </div>
        </section>
      )}
      {q.shots.length > 0 && (
        <section className="card">
          <div className="card-header">
            <h2>Queue</h2>
          </div>
          <ol className="card-body ct-steps">
            {q.shots.map((s) => (
              <li key={s.id}>
                Shot {s.shot_no} of plan {s.plan_id}: {s.status === 'running' ? 'being made' : 'waiting'}
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}
