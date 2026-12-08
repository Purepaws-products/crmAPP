import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Copy, Download, ImageUp, Sparkles } from 'lucide-react';
import { SHOT_MODES, type Asset, type Format, type ImageProvider, type ShotDirection, type ShotMode } from '../../shared/content.ts';
import { makeShot, shotDirection, uploadAsset, useImages } from '../content-api.ts';
import { assetUrl } from '../content/render.ts';
import { Modal } from './Modal.tsx';
import { useToast } from './Toast.tsx';

const MODE_LABELS: Record<ShotMode, { label: string; hint: string }> = {
  scene: { label: 'Empty scene', hint: 'The AI makes the setting; the CRM stands your real pack in it, so the label is always right.' },
  with_pack: { label: 'Pack in the picture', hint: 'The AI places the pack from your pack shot. More natural light, but check the label closely.' },
};

/** Claude writes the photo direction; Gemini or OpenAI makes it, or the owner makes it in the free app and uploads it. */
export function ShotMaker(props: { format: Format; sku: string | null; brief: string; onClose: () => void; onDone: (asset: Asset, mode: ShotMode) => void }) {
  const { format, sku } = props;
  const [brief, setBrief] = useState(props.brief);
  const [mode, setMode] = useState<ShotMode>('scene');
  const [dir, setDir] = useState<ShotDirection | null>(null);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const { data: images } = useImages();
  const qc = useQueryClient();
  const toast = useToast();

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
  const write = () =>
    go('Writing the direction…', async () => {
      const d = await shotDirection({ brief, mode, format, sku });
      setDir(d);
      setPrompt(d.prompt);
    });
  const done = (a: Asset) => {
    qc.invalidateQueries({ queryKey: ['content-assets'] });
    qc.invalidateQueries({ queryKey: ['content-images'] });
    props.onDone(a, mode);
  };
  const make = (provider: ImageProvider) =>
    go('Making the picture… this can take a minute', async () => {
      const r = await makeShot({ prompt, mode, format, sku, refs: dir?.refs ?? [], provider });
      toast(`Made with ${r.model}`);
      done(r.asset);
    });
  const upload = (file: File | undefined) =>
    file &&
    go('Adding the picture…', async () => {
      done(await uploadAsset(file, { kind: mode === 'scene' ? 'scene' : 'photo', sku, label: 'Made in the free app', source: 'ai' }));
    });

  return (
    <Modal title="Make a picture" onClose={props.onClose} footer={<button className="btn" onClick={props.onClose}>Close</button>}>
      <div className="ct-shot">
        <div className="field">
          <label htmlFor="shot-brief">What should the picture show?</label>
          <textarea id="shot-brief" className="textarea" rows={3} value={brief} onChange={(e) => setBrief(e.target.value)} placeholder="Flaming Hot strips on a banana leaf, dried chillies, smoke, late-night light" />
        </div>
        <div className="field">
          <span className="field-label">Kind of picture</span>
          <div className="seg seg-wide" role="group" aria-label="Kind of picture">
            {SHOT_MODES.map((m) => (
              <button key={m} type="button" aria-pressed={mode === m} onClick={() => (setMode(m), setDir(null))}>
                {MODE_LABELS[m].label}
              </button>
            ))}
          </div>
          <span className="subtle">{MODE_LABELS[mode].hint}</span>
        </div>
        {!dir && (
          <button type="button" className="btn btn-primary" disabled={!!busy} onClick={write}>
            <Sparkles aria-hidden /> {busy ?? 'Write the direction'}
          </button>
        )}

        {dir && (
          <>
            <div className="field">
              <label htmlFor="shot-prompt">Direction for the image AI</label>
              <textarea id="shot-prompt" className="textarea ct-shot-prompt" rows={9} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
              <span className="subtle">{dir.notes}</span>
            </div>
            {dir.refs.length > 0 && (
              <div className="field">
                <span className="field-label">Pictures to attach</span>
                <div className="ct-shot-refs">
                  {dir.refs.map((id, i) => (
                    <a key={id} href={assetUrl(id)} download={`kochin-ref-${i + 1}`} title="Download">
                      <img src={assetUrl(id)} alt={mode === 'with_pack' && i === 0 ? 'The pack shot' : 'Brand photo'} />
                      <Download aria-hidden size={14} />
                    </a>
                  ))}
                </div>
              </div>
            )}

            <div className="ct-shot-make">
              <h3>Make it here</h3>
              {images?.providers.map((p) => {
                const full = p.used_today >= p.cap;
                return (
                  <div key={p.id} className="ct-provider">
                    <button type="button" className="btn btn-primary" disabled={!!busy || !p.ready || full || prompt.trim().length < 20} onClick={() => make(p.id)}>
                      {p.label}
                    </button>
                    <span className="subtle">{!p.ready ? 'Not connected' : `${p.used_today} of ${p.cap} today`}</span>
                  </div>
                );
              })}
              {busy && <p className="subtle">{busy}</p>}
            </div>

            <div className="ct-shot-make">
              <h3>Or make it free in the app</h3>
              <ol className="ct-shot-steps">
                <li>
                  <button type="button" className="link-btn" onClick={() => navigator.clipboard.writeText(prompt).then(() => toast('Direction copied'))}>
                    <Copy aria-hidden size={14} /> Copy the direction
                  </button>{' '}
                  and download the pictures above.
                </li>
                <li>
                  Open{' '}
                  <a href="https://gemini.google.com/app" target="_blank" rel="noreferrer">
                    Gemini
                  </a>{' '}
                  or{' '}
                  <a href="https://chatgpt.com/" target="_blank" rel="noreferrer">
                    ChatGPT
                  </a>
                  , attach the pictures, paste the direction and send.
                </li>
                <li>Download the picture it makes and add it here.</li>
              </ol>
              <label className={`btn${busy ? ' disabled' : ''}`}>
                <ImageUp aria-hidden /> Add the picture
                <input type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(e) => upload(e.target.files?.[0])} />
              </label>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
