// Creative tests: the content studio makes the ads. Claude writes them, the browser draws each one
// with the real pack, an AI photo is made when a picture service is connected, and the finished
// ads land in the test for the owner to check. Nothing is created in Meta here.
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Sparkles } from 'lucide-react';
import type { AdTest, AdVariant } from '../../shared/ad-tests.ts';
import type { AdIdea } from '../../shared/ad-ideas.ts';
import { checkCopy } from '../../shared/content.ts';
import { adIdeas, makeShot, savePost, setImages, shotDirection, uploadSlide, useContentStatus, useImages, useProducts } from '../content-api.ts';
import { uploadAdImage, useAddVariant, useUpdateVariant } from '../api.ts';
import { loadArt, renderJpeg } from '../content/render.ts';
import { useSlideContext } from '../components/ContentParts.tsx';
import { useToast } from '../components/Toast.tsx';

const said = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function StudioAds({ t }: { t: AdTest }) {
  const status = useContentStatus().data;
  const products = useProducts().data ?? [];
  const images = useImages().data;
  const ctx = useSlideContext();
  const add = useAddVariant(t.id);
  const toast = useToast();
  const qc = useQueryClient();
  const room = 5 - t.variants.length;
  const [count, setCount] = useState(Math.min(3, room));
  const [sku, setSku] = useState('');
  const [brief, setBrief] = useState('');
  const [photos, setPhotos] = useState(false);
  const [step, setStep] = useState<string | null>(null);
  const [done, setDone] = useState<{ summary: string; notes: string[] } | null>(null);
  const canPhoto = !!images?.providers.some((p) => p.ready);
  const n = Math.min(count, room);

  /** Draws one idea, stores the picture in the studio and in Meta's library, and adds it to the test. */
  async function build(idea: AdIdea, i: number, total: number, notes: string[]) {
    const at = `${idea.label} (${i + 1} of ${total})`;
    let post = idea.post;
    if (photos && canPhoto && idea.shot) {
      try {
        setStep(`Making the photo for ${at}. This can take a minute…`);
        const d = await shotDirection(idea.shot);
        const { asset } = await makeShot({ mode: idea.shot.mode, format: idea.shot.format, sku: idea.shot.sku, prompt: d.prompt, refs: d.refs });
        post = await savePost(post.id, { ...post, slides: [{ ...post.slides[0], layout: 'scene', pack_id: idea.pack_id, photo_id: asset.id }] });
      } catch (e) {
        notes.push(`${idea.label}: no AI photo, so it uses a brand design instead. ${said(e)}`);
      }
    }
    setStep(`Drawing ${at}…`);
    const art = await loadArt(post.slides[0], { logoId: ctx.logoId, price: ctx.priceOf(post.sku), index: 0, count: 1 });
    const jpg = await renderJpeg(post.slides[0], post.format, art);
    const saved = await setImages(post.id, [await uploadSlide(post.id, jpg)]);
    setStep(`Sending ${at} to Meta's picture library…`);
    const img = await uploadAdImage(new File([jpg], `content-${post.id}.jpg`, { type: 'image/jpeg' }));
    await add.mutateAsync({
      label: idea.label,
      source: 'content',
      content_post_id: post.id,
      image_hash: img.hash,
      image_url: saved.render_urls[0] ?? img.url,
      post_id: null,
      primary_text: idea.primary_text,
      headline: idea.headline,
      description: idea.description,
      link: null,
    });
    notes.push(...idea.issues.map((x) => `${idea.label}: ${x}`));
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setDone(null);
    const notes: string[] = [];
    try {
      setStep('Claude is writing the ads. This takes about a minute…');
      const r = await adIdeas({ test_id: t.id, count: n, sku: sku || null, brief });
      for (const [i, idea] of r.ideas.entries()) {
        try {
          await build(idea, i, r.ideas.length, notes);
        } catch (err) {
          notes.push(`${idea.label}: couldn't be added (${said(err)}). Its design is saved in Content.`);
        }
      }
      setDone({ summary: r.summary, notes });
    } catch (err) {
      toast(said(err));
    } finally {
      for (const k of ['content-images', 'content-assets', 'content-posts']) qc.invalidateQueries({ queryKey: [k] });
      setStep(null);
    }
  };

  return (
    <div className="card">
      <div className="card-header"><h2><Sparkles aria-hidden style={{ width: 18, height: 18, verticalAlign: '-3px' }} /> Let the studio make the ads</h2></div>
      <div className="card-body">
        {done && (
          <div className="studio-done">
            <p><strong>Done.</strong> {done.summary} Check each one below before you create the test in Meta.</p>
            {done.notes.length > 0 && <ul className="warn">{done.notes.map((x) => <li key={x}>{x}</li>)}</ul>}
          </div>
        )}
        {status && !status.ai_ready ? (
          <p className="subtle">Writing ads needs the Claude key on the server (ANTHROPIC_API_KEY).</p>
        ) : (
          <form className="test-form" onSubmit={submit}>
            <label className="field">
              <span>How many ads</span>
              <select className="input" value={n} onChange={(e) => setCount(Number(e.target.value))} disabled={!!step}>
                {Array.from({ length: room }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}
              </select>
              <small className="subtle">Each one leads on a different reason to buy.</small>
            </label>
            <label className="field">
              <span>Product</span>
              <select className="input" value={sku} onChange={(e) => setSku(e.target.value)} disabled={!!step}>
                <option value="">Let Claude choose</option>
                {products.map((p) => <option key={p.sku} value={p.sku}>{p.name}</option>)}
              </select>
              {!products.length && <small className="warn">No products yet: press Import from the store in <Link to="/content">Content</Link>, Library.</small>}
            </label>
            <label className="field wide">
              <span>What should they be about? (optional)</span>
              <textarea className="input" rows={2} maxLength={1500} placeholder="Christmas gifting, push the spicy one…" value={brief} onChange={(e) => setBrief(e.target.value)} disabled={!!step} />
            </label>
            <div className="field wide">
              <label className="check">
                <input type="checkbox" checked={photos && canPhoto} disabled={!canPhoto || !!step} onChange={(e) => setPhotos(e.target.checked)} /> Make a new AI photo for each, behind the real pack
              </label>
              <small className="subtle">
                {canPhoto
                  ? `Uses ${images!.providers.filter((p) => p.ready).map((p) => `${p.label} (${Math.max(0, p.cap - p.used_today)} left today)`).join(', ')}. Each photo is charged to that account.`
                  : 'Connect Gemini or OpenAI on the server to use this. Without it, ads use your own pack shots, photos and brand designs.'}
              </small>
            </div>
            <div className="btn-row wide">
              <button className="btn btn-primary" type="submit" disabled={!!step || !ctx.ready || !status}><Sparkles aria-hidden /> {step ? 'Working…' : `Make ${n} ad${n === 1 ? '' : 's'}`}</button>
              {step && <span className="subtle" role="status">{step} Keep this page open.</span>}
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

/** A draft creative's words: readable at a glance, editable until it is in Meta. */
export function VariantWords({ t, v }: { t: AdTest; v: AdVariant }) {
  const save = useUpdateVariant(t.id);
  const toast = useToast();
  const [edit, setEdit] = useState<null | { label: string; primary_text: string; headline: string; description: string }>(null);
  const issues = checkCopy({ 'Main text': v.primary_text, Headline: v.headline });
  if (!edit)
    return (
      <>
        <span className="variant-text">{v.primary_text}</span>
        {v.description && <span className="subtle">{v.description}</span>}
        {issues.map((i) => <span key={i.field + i.text} className="subtle warn">{i.field}: {i.text}</span>)}
        <span className="btn-row">
          <button type="button" className="link-btn" onClick={() => setEdit({ label: v.label, primary_text: v.primary_text, headline: v.headline, description: v.description ?? '' })}>Edit words</button>
          {v.content_post_id && <Link to={`/content/${v.content_post_id}`}>Open design</Link>}
        </span>
      </>
    );
  const set = (k: keyof typeof edit, x: string) => setEdit({ ...edit, [k]: x });
  return (
    <form
      className="variant-edit"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate({ variant: v.id, words: { ...edit, description: edit.description.trim() || null } }, { onSuccess: () => setEdit(null), onError: (err) => toast(err.message) });
      }}
    >
      <input className="input" aria-label="Name" required maxLength={60} value={edit.label} onChange={(e) => set('label', e.target.value)} />
      <textarea className="input" aria-label="Main text" required rows={4} maxLength={2000} value={edit.primary_text} onChange={(e) => set('primary_text', e.target.value)} />
      <input className="input" aria-label="Headline" required maxLength={255} value={edit.headline} onChange={(e) => set('headline', e.target.value)} />
      <input className="input" aria-label="Description" maxLength={255} placeholder="Description (optional)" value={edit.description} onChange={(e) => set('description', e.target.value)} />
      <span className="btn-row">
        <button className="btn btn-sm btn-primary" disabled={save.isPending}>Save</button>
        <button type="button" className="btn btn-sm" onClick={() => setEdit(null)}>Cancel</button>
      </span>
    </form>
  );
}
