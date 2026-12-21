// The cast of the cartoon videos, in the brand guide: who each character is, and their reference sheets.
// Sheets are made here with the image AI (or pasted into the free Gemini app), always as an isolated
// graphic on plain white so video tools can lift the character cleanly.
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Copy, ImagePlus, Plus, Sparkles, Trash2, X } from 'lucide-react';
import {
  MAX_CHARACTERS,
  MAX_CHARACTER_REFS,
  SHEET_VIEWS,
  SHEET_VIEW_LABELS,
  characterSheetPrompt,
  type Character,
  type SheetView,
} from '../../shared/content.ts';
import { makeShot, uploadAsset, useAssets, useImages } from '../content-api.ts';
import { assetUrl } from '../content/render.ts';
import { useToast } from './Toast.tsx';

const blank = (): Character => ({ name: '', look: '', personality: '', never_changes: '', refs: [] });

export function CharacterCast({ value, onChange }: { value: Character[]; onChange: (cs: Character[]) => void }) {
  const set = (i: number, c: Character) => onChange(value.map((x, j) => (j === i ? c : x)));
  return (
    <div className="ct-stack">
      {value.map((c, i) => (
        <CharacterCard key={i} c={c} onChange={(n) => set(i, n)} onRemove={() => confirm(`Remove ${c.name || 'this character'}? Their pictures stay in the library.`) && onChange(value.filter((_, j) => j !== i))} />
      ))}
      {value.length < MAX_CHARACTERS && (
        <button type="button" className="btn ct-self-start" onClick={() => onChange([...value, blank()])}>
          <Plus aria-hidden /> Add a character
        </button>
      )}
    </div>
  );
}

function CharacterCard({ c, onChange, onRemove }: { c: Character; onChange: (c: Character) => void; onRemove: () => void }) {
  const [view, setView] = useState<SheetView>('turnaround');
  const [busy, setBusy] = useState<string | null>(null);
  const { data: images } = useImages();
  const qc = useQueryClient();
  const toast = useToast();
  const id = (k: string) => `ch-${c.name || 'new'}-${k}`;
  const field = (k: 'look' | 'personality' | 'never_changes', label: string, hint: string, rows: number) => (
    <div className="field">
      <label htmlFor={id(k)}>{label}</label>
      <textarea id={id(k)} className="textarea" rows={rows} value={c[k]} onChange={(e) => onChange({ ...c, [k]: e.target.value })} />
      <span className="subtle">{hint}</span>
    </div>
  );
  const full = c.refs.length >= MAX_CHARACTER_REFS;
  const prompt = characterSheetPrompt(c, view);
  const ready = images?.providers.filter((p) => p.ready && p.used_today < p.cap) ?? [];
  const { data: sheets } = useAssets('character');
  const unlinked = (sheets ?? []).filter((a) => !c.refs.includes(a.id));

  const go = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    try {
      await fn();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const added = (ids: number[]) => {
    qc.invalidateQueries({ queryKey: ['content-assets'] });
    qc.invalidateQueries({ queryKey: ['content-images'] });
    onChange({ ...c, refs: [...c.refs, ...ids].slice(0, MAX_CHARACTER_REFS) });
    toast('Added. Save the guide to keep it with the character.');
  };
  const upload = (files: File[]) =>
    go('Uploading…', async () => {
      const ids: number[] = [];
      for (const f of files.slice(0, MAX_CHARACTER_REFS - c.refs.length)) ids.push((await uploadAsset(f, { kind: 'character', label: c.name })).id);
      added(ids);
    });
  const make = () =>
    go('Making the sheet… this can take a minute', async () => {
      const r = await makeShot({ prompt, mode: 'scene', format: 'post', sku: null, refs: c.refs.slice(0, 3), character: c.name });
      added([r.asset.id]);
    });
  const move = (from: number, to: number) => {
    const refs = [...c.refs];
    const [x] = refs.splice(from, 1);
    refs.splice(to, 0, x);
    onChange({ ...c, refs });
  };

  return (
    <section className="ct-character">
      <div className="ct-character-head">
        <input className="input ct-character-name" aria-label="Character name" placeholder="Name" value={c.name} maxLength={40} onChange={(e) => onChange({ ...c, name: e.target.value })} />
        <span className="ct-spacer" />
        <button type="button" className="icon-btn" aria-label={`Remove ${c.name || 'character'}`} onClick={onRemove}>
          <Trash2 size={16} />
        </button>
      </div>
      {field('look', 'Look', 'Concrete: body, colours, materials, size next to the others.', 3)}
      <div className="form-grid">
        {field('personality', 'Personality', 'How they move and react.', 2)}
        {field('never_changes', 'Never changes', 'What must be the same in every clip.', 2)}
      </div>

      <div className="field">
        <span className="field-label">
          Reference sheets <span className="subtle">{c.refs.length} of {MAX_CHARACTER_REFS}</span>
        </span>
        {c.refs.length > 0 && (
          <div className="ct-picker ct-examples" role="list" aria-label={`${c.name} reference sheets`}>
            {c.refs.map((rid, i) => (
              <div key={rid} className="ct-sheet" role="listitem">
                <a href={assetUrl(rid)} target="_blank" rel="noreferrer" title={i === 0 ? 'Main sheet' : 'Open'}>
                  <img src={assetUrl(rid)} alt={`${c.name} sheet ${i + 1}`} loading="lazy" />
                </a>
                {i === 0 && <span className="ct-sheet-main">Main</span>}
                <span className="ct-sheet-tools">
                  {i > 0 && (
                    <button type="button" className="icon-btn" aria-label="Make this the main sheet" title="Make main" onClick={() => move(i, 0)}>
                      1
                    </button>
                  )}
                  <button type="button" className="icon-btn" aria-label="Take this sheet off the character" onClick={() => onChange({ ...c, refs: c.refs.filter((x) => x !== rid) })}>
                    <X size={14} />
                  </button>
                </span>
              </div>
            ))}
          </div>
        )}
        <span className="subtle">The main sheet goes with every video shot this character is in. Plain white backgrounds work best.</span>
      </div>

      {!full && unlinked.length > 0 && (
        <div className="field">
          <span className="field-label">Add from the library</span>
          <div className="ct-picker" role="group" aria-label="Character pictures in the library">
            {unlinked.map((a) => (
              <button key={a.id} type="button" className="ct-pick ct-pick-pack" title={a.label} onClick={() => onChange({ ...c, refs: [...c.refs, a.id] })}>
                <img src={a.url} alt={a.label} loading="lazy" />
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="ct-sheet-maker">
        <div className="seg" role="group" aria-label="Sheet view">
          {SHEET_VIEWS.map((v) => (
            <button key={v} type="button" aria-pressed={view === v} onClick={() => setView(v)}>
              {SHEET_VIEW_LABELS[v]}
            </button>
          ))}
        </div>
        <div className="ct-sheet-actions">
          <button type="button" className="btn" disabled={!c.name.trim()} onClick={() => navigator.clipboard.writeText(prompt).then(() => toast('Copied. Paste it into the Gemini app, then upload the picture here.'))}>
            <Copy aria-hidden /> Copy the prompt
          </button>
          <button type="button" className="btn" disabled={!c.name.trim() || full || !!busy || !ready.length} title={ready.length ? undefined : 'No picture service is set up with credit today'} onClick={make}>
            <Sparkles aria-hidden /> Make it with AI
          </button>
          <label className={`btn btn-primary${!c.name.trim() || full || busy ? ' disabled' : ''}`}>
            <ImagePlus aria-hidden /> Upload
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp"
              multiple
              hidden
              disabled={!c.name.trim() || full || !!busy}
              onChange={(e) => {
                const files = [...(e.target.files ?? [])];
                e.target.value = '';
                if (files.length) upload(files);
              }}
            />
          </label>
        </div>
        {busy && <span className="subtle">{busy}</span>}
        {!c.name.trim() && <span className="subtle">Name the character first.</span>}
      </div>
    </section>
  );
}
