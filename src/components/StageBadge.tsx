import { CheckCircle2, XCircle } from 'lucide-react';
import { STAGE_LABELS, type Stage } from '../../shared/domain.ts';
import { initials } from '../format.ts';

export const stageColor = (stage: Stage) => `var(--stage-${stage})`;

export function StageBadge({ stage }: { stage: Stage }) {
  if (stage === 'won')
    return (
      <span className="badge won">
        <CheckCircle2 size={12} aria-hidden /> Won
      </span>
    );
  if (stage === 'lost')
    return (
      <span className="badge lost">
        <XCircle size={12} aria-hidden /> Lost
      </span>
    );
  return (
    <span className="badge">
      <span className="dot" style={{ background: stageColor(stage) }} aria-hidden />
      {STAGE_LABELS[stage]}
    </span>
  );
}

export function Owner({ name, compact = false }: { name: string; compact?: boolean }) {
  return (
    <span className="owner" title={name}>
      <span className="avatar" aria-hidden>
        {initials(name)}
      </span>
      {compact ? <span className="sr-only">{name}</span> : name}
    </span>
  );
}
