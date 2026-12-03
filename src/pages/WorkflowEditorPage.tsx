import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowDown, ArrowLeft, ArrowUp, Plus, Trash2 } from 'lucide-react';
import {
  WORKFLOW_AUDIENCES,
  WORKFLOW_AUDIENCE_LABELS,
  type WorkflowAudience,
  type WorkflowInput,
} from '../../shared/domain.ts';
import { ApiError, useSaveWorkflow, useWorkflow } from '../api.ts';
import { useToast } from '../components/Toast.tsx';
import { EmailPreview, sendDays } from '../components/WorkflowParts.tsx';

type StepDraft = { delay_days: string; subject: string; body: string; button_label: string };
interface Draft {
  name: string;
  description: string;
  audience: WorkflowAudience;
  inactive_days: string;
  steps: StepDraft[];
}

const BLANK_STEP: StepDraft = {
  delay_days: '3',
  subject: '',
  body: 'Hi {{first_name}},\n\n\n\nWarm regards,\nThe Kochin Jerky team',
  button_label: 'Visit the store',
};

const NEW_DRAFT: Draft = {
  name: '',
  description: '',
  audience: 'customers',
  inactive_days: '60',
  steps: [{ ...BLANK_STEP, delay_days: '0' }],
};

function useDebounced<T>(value: T, ms = 400) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function WorkflowEditorPage() {
  const { id: raw } = useParams();
  const id = raw && /^\d+$/.test(raw) ? Number(raw) : null;
  const { data: wf, isLoading } = useWorkflow(id);
  if (id != null && isLoading) return <div className="loading">Loading workflow…</div>;
  if (id != null && !wf) return <div className="empty">This workflow could not be found.</div>;
  const initial: Draft = wf
    ? {
        name: wf.name,
        description: wf.description ?? '',
        audience: wf.audience,
        inactive_days: String(wf.inactive_days),
        steps: wf.steps.map((s) => ({
          delay_days: String(s.delay_days),
          subject: s.subject,
          body: s.body,
          button_label: s.button_label ?? '',
        })),
      }
    : NEW_DRAFT;
  return <Editor key={id ?? 'new'} id={id} initial={initial} />;
}

function Editor({ id, initial }: { id: number | null; initial: Draft }) {
  const navigate = useNavigate();
  const toast = useToast();
  const save = useSaveWorkflow();
  const [d, setD] = useState<Draft>(initial);
  const [selected, setSelected] = useState(0);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((p) => ({ ...p, [k]: v }));
  const setStep = (i: number, patch: Partial<StepDraft>) =>
    setD((p) => ({ ...p, steps: p.steps.map((s, j) => (j === i ? { ...s, ...patch } : s)) }));
  const move = (i: number, dir: -1 | 1) =>
    setD((p) => {
      const steps = [...p.steps];
      [steps[i], steps[i + dir]] = [steps[i + dir], steps[i]];
      return { ...p, steps };
    });

  const days = sendDays(d.steps.map((s) => ({ delay_days: Number(s.delay_days) || 0 })));
  const current = d.steps[Math.min(selected, d.steps.length - 1)];
  const previewStep = useDebounced(
    current ? { subject: current.subject, body: current.body, button_label: current.button_label || null } : null,
  );

  const validate = () => {
    const e: Record<string, string> = {};
    if (!d.name.trim()) e.name = 'Give the workflow a name';
    const days = Number(d.inactive_days);
    if (!Number.isInteger(days) || days < 1) e.inactive_days = 'Enter a whole number of days, 1 or more';
    if (!d.steps.length) e.steps = 'Add at least one email';
    d.steps.forEach((s, i) => {
      const delay = Number(s.delay_days);
      if (!Number.isInteger(delay) || delay < 0) e[`delay_${i}`] = 'Whole days, 0 or more';
      if (!s.subject.trim()) e[`subject_${i}`] = 'Subject is required';
      if (!s.body.trim()) e[`body_${i}`] = 'Write the email';
    });
    return e;
  };

  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    const e = validate();
    setErrors(e);
    if (Object.keys(e).length) {
      const firstBad = d.steps.findIndex((_, i) => e[`subject_${i}`] || e[`body_${i}`] || e[`delay_${i}`]);
      if (firstBad >= 0) setSelected(firstBad);
      return;
    }
    const input: WorkflowInput = {
      name: d.name.trim(),
      description: d.description.trim() || null,
      audience: d.audience,
      inactive_days: Number(d.inactive_days),
      steps: d.steps.map((s) => ({
        delay_days: Number(s.delay_days),
        subject: s.subject.trim(),
        body: s.body.trim(),
        button_label: s.button_label.trim() || null,
      })),
    };
    save.mutate(
      { id, input },
      {
        onSuccess: (wf) => {
          toast(id == null ? 'Workflow created. It stays paused until you turn it on.' : 'Workflow saved');
          navigate(`/workflows/${wf.id}`);
        },
      },
    );
  };

  const serverError = save.error instanceof ApiError ? save.error.message : save.error ? "Couldn't save. Try again." : null;

  return (
    <form onSubmit={submit} noValidate>
      <Link to={id == null ? '/workflows' : `/workflows/${id}`} className="back-link">
        <ArrowLeft aria-hidden /> {id == null ? 'Workflows' : 'Back to workflow'}
      </Link>
      <div className="page-header">
        <h1>{id == null ? 'New workflow' : 'Edit workflow'}</h1>
        <div className="header-actions">
          <Link className="btn" to={id == null ? '/workflows' : `/workflows/${id}`}>Cancel</Link>
          <button className="btn btn-primary" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save workflow'}</button>
        </div>
      </div>
      {serverError && <div className="form-error" role="alert">{serverError}</div>}

      <div className="card editor-section">
        <div className="card-body form-grid">
          <div className="field">
            <label htmlFor="wf-name">Name</label>
            <input id="wf-name" className={`input${errors.name ? ' invalid' : ''}`} value={d.name} onChange={(e) => set('name', e.target.value)} />
            {errors.name && <span className="error">{errors.name}</span>}
          </div>
          <div className="field">
            <label htmlFor="wf-desc">Description</label>
            <input id="wf-desc" className="input" value={d.description} onChange={(e) => set('description', e.target.value)} placeholder="What this sequence is for" />
          </div>
          <div className="field">
            <label htmlFor="wf-audience">Who gets it</label>
            <select id="wf-audience" className="select" value={d.audience} onChange={(e) => set('audience', e.target.value as WorkflowAudience)}>
              {WORKFLOW_AUDIENCES.map((a) => <option key={a} value={a}>{WORKFLOW_AUDIENCE_LABELS[a]}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="wf-days">
              {d.audience === 'customers' ? 'Days since their last order' : d.audience === 'leads' ? 'Days since they were added' : 'Days since last order or being added'}
            </label>
            <input id="wf-days" className={`input${errors.inactive_days ? ' invalid' : ''}`} type="number" min={1} value={d.inactive_days} onChange={(e) => set('inactive_days', e.target.value)} />
            {errors.inactive_days && <span className="error">{errors.inactive_days}</span>}
          </div>
          <p className="subtle field full">
            Unsubscribed and lost contacts are always left out. Each person is in one sequence at a time, and it stops as soon as they place an order.
          </p>
        </div>
      </div>

      <div className="editor-grid">
        <div className="editor-steps">
          <div className="section-title">Emails</div>
          {errors.steps && <div className="form-error">{errors.steps}</div>}
          {d.steps.map((s, i) => (
            <div
              key={i}
              className={`card step-card${i === selected ? ' selected' : ''}`}
              onFocus={() => setSelected(i)}
              onClick={() => setSelected(i)}
            >
              <div className="step-head">
                <strong>Email {i + 1}</strong>
                <span className="subtle num">Day {days[i]}</span>
                <span className="step-tools">
                  <button type="button" className="icon-btn" aria-label="Move up" disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp aria-hidden /></button>
                  <button type="button" className="icon-btn" aria-label="Move down" disabled={i === d.steps.length - 1} onClick={() => move(i, 1)}><ArrowDown aria-hidden /></button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="Remove email"
                    disabled={d.steps.length === 1}
                    onClick={(e) => {
                      e.stopPropagation();
                      setD((p) => ({ ...p, steps: p.steps.filter((_, j) => j !== i) }));
                      setSelected(Math.max(0, i - 1));
                    }}
                  >
                    <Trash2 aria-hidden />
                  </button>
                </span>
              </div>
              <div className="delay-row">
                <span>Send</span>
                <input
                  aria-label={`Days before email ${i + 1}`}
                  className={`input delay-input${errors[`delay_${i}`] ? ' invalid' : ''}`}
                  type="number"
                  min={0}
                  value={s.delay_days}
                  onChange={(e) => setStep(i, { delay_days: e.target.value })}
                />
                <span>{i === 0 ? 'days after they join' : 'days after the previous email'}</span>
              </div>
              {errors[`delay_${i}`] && <span className="error">{errors[`delay_${i}`]}</span>}
              <div className="field">
                <label htmlFor={`subject-${i}`}>Subject</label>
                <input id={`subject-${i}`} className={`input${errors[`subject_${i}`] ? ' invalid' : ''}`} value={s.subject} onChange={(e) => setStep(i, { subject: e.target.value })} />
                {errors[`subject_${i}`] && <span className="error">{errors[`subject_${i}`]}</span>}
              </div>
              <div className="field">
                <label htmlFor={`body-${i}`}>Message</label>
                <textarea
                  id={`body-${i}`}
                  className={`textarea${errors[`body_${i}`] ? ' invalid' : ''}`}
                  rows={i === selected ? 12 : 4}
                  value={s.body}
                  onChange={(e) => setStep(i, { body: e.target.value })}
                />
                {errors[`body_${i}`] && <span className="error">{errors[`body_${i}`]}</span>}
              </div>
              <div className="field">
                <label htmlFor={`button-${i}`}>Button text</label>
                <input id={`button-${i}`} className="input" value={s.button_label} placeholder="Leave empty for no button" onChange={(e) => setStep(i, { button_label: e.target.value })} />
              </div>
            </div>
          ))}
          <button
            type="button"
            className="btn"
            disabled={d.steps.length >= 10}
            onClick={() => {
              setD((p) => ({ ...p, steps: [...p.steps, { ...BLANK_STEP }] }));
              setSelected(d.steps.length);
            }}
          >
            <Plus aria-hidden /> Add email
          </button>
          <p className="subtle">
            Write <code>{'{{first_name}}'}</code> for the person's first name ("there" when we don't know it). Leave a blank line between paragraphs.
            The button links to the online store. Every email ends with your address and an unsubscribe link.
          </p>
        </div>

        <div className="editor-preview">
          <div className="section-title">Preview · email {Math.min(selected, d.steps.length - 1) + 1}</div>
          <EmailPreview workflowId={id} step={previewStep} height={640} />
        </div>
      </div>
    </form>
  );
}
