import { useId, useState, type FormEvent } from 'react';
import { SOURCES, SOURCE_LABELS, STAGES, STAGE_LABELS, type Lead } from '../../shared/domain.ts';
import { ApiError, useMeta, type LeadInput } from '../api.ts';

const EMPTY: LeadInput = {
  first_name: '',
  last_name: '',
  email: '',
  phone: null,
  company: '',
  title: null,
  source: 'website',
  stage: 'new',
  value: 0,
  owner: '',
  notes: null,
  expected_close_date: null,
};

export const leadToInput = (l: Lead): LeadInput => ({
  first_name: l.first_name,
  last_name: l.last_name,
  email: l.email,
  phone: l.phone,
  company: l.company,
  title: l.title,
  source: l.source,
  stage: l.stage,
  value: l.value,
  owner: l.owner,
  notes: l.notes,
  expected_close_date: l.expected_close_date,
});

interface LeadFormProps {
  formId: string;
  initial?: Partial<LeadInput>;
  onSubmit: (input: LeadInput) => Promise<unknown>;
}

/** Shared create/edit form. The submit button lives in the parent's footer and targets `formId`. */
export function LeadForm({ formId, initial, onSubmit }: LeadFormProps) {
  const { data: meta } = useMeta();
  const [values, setValues] = useState<LeadInput>({ ...EMPTY, ...initial });
  const [errors, setErrors] = useState<Record<string, string[] | undefined>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const ownersListId = useId();

  const set = <K extends keyof LeadInput>(key: K, value: LeadInput[K]) => {
    setValues((v) => ({ ...v, [key]: value }));
    setErrors((e) => ({ ...e, [key]: undefined }));
  };
  const text = (key: keyof LeadInput) => (values[key] ?? '') as string;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    try {
      await onSubmit(values);
    } catch (err) {
      if (err instanceof ApiError) {
        setErrors(err.fieldErrors ?? {});
        setFormError(err.message === 'Validation failed' ? 'Please fix the highlighted fields.' : err.message);
      } else {
        setFormError('Something went wrong. Please try again.');
      }
    }
  };

  const field = (key: keyof LeadInput, label: string, props: React.InputHTMLAttributes<HTMLInputElement> = {}, full = false) => (
    <div className={`field${full ? ' full' : ''}`}>
      <label htmlFor={`${formId}-${key}`}>{label}</label>
      <input
        id={`${formId}-${key}`}
        className={`input${errors[key] ? ' invalid' : ''}`}
        value={text(key)}
        onChange={(e) => set(key, (e.target.value || (props.required ? '' : null)) as never)}
        aria-invalid={!!errors[key]}
        {...props}
      />
      {errors[key] && <span className="error">{errors[key]![0]}</span>}
    </div>
  );

  return (
    <form id={formId} onSubmit={handleSubmit} noValidate>
      {formError && <div className="form-error" role="alert">{formError}</div>}
      <div className="form-grid">
        {field('first_name', 'First name *', { required: true, autoFocus: true })}
        {field('last_name', 'Last name *', { required: true })}
        {field('email', 'Email *', { type: 'email', required: true })}
        {field('phone', 'Phone', { type: 'tel' })}
        {field('company', 'Company *', { required: true })}
        {field('title', 'Job title')}

        <div className="field">
          <label htmlFor={`${formId}-value`}>Deal value (USD)</label>
          <input
            id={`${formId}-value`}
            className={`input${errors.value ? ' invalid' : ''}`}
            type="number"
            min={0}
            step={50}
            value={values.value}
            onChange={(e) => set('value', Number(e.target.value))}
          />
          {errors.value && <span className="error">{errors.value[0]}</span>}
        </div>
        {field('expected_close_date', 'Expected close date', { type: 'date' })}

        <div className="field">
          <label htmlFor={`${formId}-stage`}>Stage</label>
          <select id={`${formId}-stage`} className="select" value={values.stage} onChange={(e) => set('stage', e.target.value as LeadInput['stage'])}>
            {STAGES.map((s) => (
              <option key={s} value={s}>{STAGE_LABELS[s]}</option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${formId}-source`}>Source</label>
          <select id={`${formId}-source`} className="select" value={values.source} onChange={(e) => set('source', e.target.value as LeadInput['source'])}>
            {SOURCES.map((s) => (
              <option key={s} value={s}>{SOURCE_LABELS[s]}</option>
            ))}
          </select>
        </div>

        {field('owner', 'Owner *', { required: true, list: ownersListId, placeholder: 'Sales rep name' }, true)}
        <datalist id={ownersListId}>
          {meta?.owners.map((o) => <option key={o} value={o} />)}
        </datalist>

        <div className="field full">
          <label htmlFor={`${formId}-notes`}>Notes</label>
          <textarea
            id={`${formId}-notes`}
            className="textarea"
            value={text('notes')}
            onChange={(e) => set('notes', e.target.value || null)}
          />
        </div>
      </div>
    </form>
  );
}
