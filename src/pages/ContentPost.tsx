import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ChevronLeft, ChevronRight, Copy, Download, Plus, ScanEye, Send, Share2, Sparkles, Trash2, X } from 'lucide-react';
import {
  CHANNEL_LABELS,
  FORMAT_CHANNELS,
  FORMAT_LABELS,
  FORMATS,
  LAYOUTS,
  LAYOUT_INFO,
  PILLARS,
  PILLAR_LABELS,
  TONES,
  blankSlide,
  checkCopy,
  fromIst,
  istDate,
  istTime,
  postCopyFields,
  type Format,
  type Post,
  type PostInput,
  type Slide,
  REVIEW_AREA_LABELS,
  type ReviewIssue,
} from '../../shared/content.ts';
import {
  publish,
  rewrite,
  savePost,
  schedule,
  setImages,
  statusShared,
  unschedule,
  uploadSlide,
  useAssets,
  useBrand,
  useContentStatus,
  useDeletePost,
  useDuplicatePost,
  usePost,
  usePostAction,
  useProducts,
  type PostWithBlockers,
  overrideReview,
  review,
} from '../content-api.ts';
import { loadArt, renderJpeg } from '../content/render.ts';
import { ChannelTags, SlideCanvas, StatusTag, useSlideContext } from '../components/ContentParts.tsx';
import { ShotMaker } from '../components/ShotMaker.tsx';
import { useToast } from '../components/Toast.tsx';

const toInput = (p: Post): PostInput => ({
  title: p.title,
  pillar: p.pillar,
  format: p.format,
  sku: p.sku,
  channels: p.channels,
  slides: p.slides,
  captions: p.captions,
  hashtags: p.hashtags,
  link: p.link,
  notes: p.notes,
  scheduled_at: p.scheduled_at,
  wa_broadcast: p.wa_broadcast,
});

export function ContentPostPage() {
  const id = Number(useParams().id);
  const { data: post, isLoading } = usePost(id);
  if (isLoading) return <div className="loading">Loading…</div>;
  if (!post) return <p className="empty">This post no longer exists. <Link to="/content">Back to the calendar</Link></p>;
  return <Editor key={post.id} post={post} />;
}

function Editor({ post }: { post: PostWithBlockers }) {
  const [draft, setDraft] = useState<PostInput>(() => toInput(post));
  const [dirty, setDirty] = useState(false);
  const [sel, setSel] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [shooting, setShooting] = useState(false);
  const ctx = useSlideContext();
  const { data: brand } = useBrand();
  const { data: status } = useContentStatus();
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const locked = post.status === 'published' || post.status === 'publishing';

  // Take the server's copy after a save or a rewrite, unless there are unsaved edits.
  useEffect(() => {
    if (!dirty) setDraft(toInput(post));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [post.updated_at]);

  const change = (patch: Partial<PostInput>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setDirty(true);
  };
  const setSlide = (i: number, patch: Partial<Slide>) => change({ slides: draft.slides.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  const slide = draft.slides[Math.min(sel, draft.slides.length - 1)];
  const price = ctx.priceOf(draft.sku);
  const neverSay = useMemo(() => (brand?.never_say ?? '').split('\n').map((s) => s.trim()).filter((s) => s && !/^any /i.test(s)), [brand]);
  const issues = useMemo(() => checkCopy(postCopyFields(draft), neverSay), [draft, neverSay]);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['content-post', post.id] });
    qc.invalidateQueries({ queryKey: ['content-posts'] });
  };

  /** Saves the words and design, then draws every slide and stores the images that will be posted. */
  async function saveAll(): Promise<Post> {
    setBusy('Saving…');
    try {
      const saved = await savePost(post.id, draft);
      setBusy('Making the images…');
      const ids: number[] = [];
      for (let i = 0; i < saved.slides.length; i++) {
        const art = await loadArt(saved.slides[i], { logoId: ctx.logoId, price: ctx.priceOf(saved.sku), index: i, count: saved.slides.length });
        ids.push(await uploadSlide(post.id, await renderJpeg(saved.slides[i], saved.format, art)));
      }
      const done = await setImages(post.id, ids);
      setDirty(false);
      refresh();
      return done;
    } finally {
      setBusy(null);
    }
  }
  /** check: run the brand check first when the post changed since the last one, and stop on a "stop". */
  const run = async (label: string, fn: () => Promise<unknown>, ok?: string, check = false) => {
    try {
      let p: Post = post;
      if (dirty || !post.renders_fresh) p = await saveAll();
      if (check && status?.ai_ready && !p.review_fresh) {
        setBusy('Checking it against the brand…');
        p = await review(post.id);
        refresh();
      }
      if (check && p.review_fresh && p.review?.verdict === 'stop' && !p.review.overridden) {
        toast('The brand check found problems that stop this post. See Brand check.');
        return;
      }
      setBusy(label);
      await fn();
      refresh();
      if (ok) toast(ok);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const setFormat = (f: Format) => {
    const slides = f === 'carousel' ? (draft.slides.length > 1 ? draft.slides : [draft.slides[0], { ...draft.slides[0], layout: 'facts' as const }]) : draft.slides.slice(0, 1);
    change({ format: f, slides, channels: draft.channels.filter((c) => FORMAT_CHANNELS[f].includes(c)) });
    setSel(0);
  };
  const moveSlide = (i: number, by: number) => {
    const s = [...draft.slides];
    [s[i], s[i + by]] = [s[i + by], s[i]];
    change({ slides: s });
    setSel(i + by);
  };

  const date = draft.scheduled_at ? istDate(draft.scheduled_at) : '';
  const time = draft.scheduled_at ? istTime(draft.scheduled_at) : brand?.post_time ?? '19:30';
  const errors = issues.filter((i) => i.level === 'error');

  return (
    <div className="ct-editor">
      {shooting && (
        <ShotMaker
          format={draft.format}
          sku={draft.sku}
          brief={slide.headline ? `A shot for the headline "${slide.headline.replace(/\s+/g, ' ')}"` : ''}
          onClose={() => setShooting(false)}
          onDone={(a, mode) => {
            // Both kinds leave the top third for the headline. A picture that already has the pack in it takes no pack on top.
            setSlide(sel, { photo_id: a.id, layout: 'scene', ...(mode === 'with_pack' ? { pack_id: null } : {}) });
            setShooting(false);
          }}
        />
      )}
      <Link to="/content" className="back-link">
        <ArrowLeft size={16} aria-hidden /> Content
      </Link>
      <div className="ct-editor-head">
        <input className="ct-title-input" value={draft.title} onChange={(e) => change({ title: e.target.value })} aria-label="Post name" disabled={locked} />
        <StatusTag status={post.status} />
        <span className="ct-spacer" />
        {busy && <span className="subtle">{busy}</span>}
        {!locked && (
          <button className="btn btn-primary" disabled={!!busy || (!dirty && post.renders_fresh)} onClick={() => saveAll().then(() => toast('Saved'), (e) => toast(e.message))}>
            {dirty || !post.renders_fresh ? 'Save' : 'Saved'}
          </button>
        )}
      </div>
      {post.notes && <p className="muted ct-why">{post.notes}</p>}

      <div className="ct-editor-grid">
        <div className="ct-preview-col">
          <div className="seg" role="group" aria-label="Format">
            {FORMATS.map((f) => (
              <button key={f} aria-pressed={draft.format === f} onClick={() => setFormat(f)} disabled={locked}>
                {FORMAT_LABELS[f]}
              </button>
            ))}
          </div>
          <SlideCanvas className={`ct-preview ct-preview-${draft.format}`} slide={slide} format={draft.format} index={sel} count={draft.slides.length} price={price} logoId={ctx.logoId} />
          {draft.format === 'carousel' && (
            <div className="ct-strip" role="list" aria-label="Slides">
              {draft.slides.map((s, i) => (
                <button key={i} role="listitem" className="ct-strip-item" aria-pressed={i === sel} onClick={() => setSel(i)} aria-label={`Slide ${i + 1}`}>
                  <SlideCanvas slide={s} format="carousel" index={i} count={draft.slides.length} price={price} logoId={ctx.logoId} thumb />
                </button>
              ))}
              {draft.slides.length < 6 && !locked && (
                <button className="ct-strip-add" onClick={() => (change({ slides: [...draft.slides, blankSlide({ tone: slide.tone, pack_id: slide.pack_id })] }), setSel(draft.slides.length))} aria-label="Add a slide">
                  <Plus size={20} />
                </button>
              )}
            </div>
          )}
          <Downloads post={post} fresh={post.renders_fresh && !dirty} />
        </div>

        <div className="ct-form-col">
          <section className="card">
            <div className="card-header">
              <h2>{draft.format === 'carousel' ? `Slide ${sel + 1}` : 'Design'}</h2>
              {draft.format === 'carousel' && !locked && (
                <span className="ct-slide-tools">
                  <button className="icon-btn" disabled={sel === 0} onClick={() => moveSlide(sel, -1)} aria-label="Move left">
                    <ChevronLeft size={16} />
                  </button>
                  <button className="icon-btn" disabled={sel === draft.slides.length - 1} onClick={() => moveSlide(sel, 1)} aria-label="Move right">
                    <ChevronRight size={16} />
                  </button>
                  <button
                    className="icon-btn"
                    disabled={draft.slides.length <= 2}
                    onClick={() => (change({ slides: draft.slides.filter((_, j) => j !== sel) }), setSel(Math.max(0, sel - 1)))}
                    aria-label="Remove this slide"
                  >
                    <X size={16} />
                  </button>
                </span>
              )}
            </div>
            <fieldset className="card-body ct-stack ct-fieldset" disabled={locked}>
              <div className="ct-layouts" role="radiogroup" aria-label="Layout">
                {LAYOUTS.map((l) => (
                  <button key={l} type="button" role="radio" aria-checked={slide.layout === l} className="ct-layout" title={LAYOUT_INFO[l].hint} onClick={() => setSlide(sel, { layout: l, heat: l === 'heat' ? slide.heat ?? 3 : slide.heat })}>
                    {LAYOUT_INFO[l].label}
                  </button>
                ))}
              </div>
              <div className="field">
                <label htmlFor="sl-head">{slide.layout === 'quote' ? 'Name' : 'Headline'}</label>
                <textarea id="sl-head" className="textarea ct-headline" rows={2} value={slide.headline} onChange={(e) => setSlide(sel, { headline: e.target.value })} />
              </div>
              <div className="field">
                <label htmlFor="sl-sub">{slide.layout === 'quote' ? 'Who they are' : 'Second line'}</label>
                <input id="sl-sub" className="input" value={slide.sub} onChange={(e) => setSlide(sel, { sub: e.target.value })} />
              </div>
              {(slide.layout === 'facts' || slide.layout === 'quote') && (
                <div className="field">
                  <label htmlFor="sl-body">{slide.layout === 'facts' ? 'Figures, one per line: value | label' : 'The quote, word for word'}</label>
                  <textarea id="sl-body" className="textarea" rows={4} value={slide.body} onChange={(e) => setSlide(sel, { body: e.target.value })} placeholder={slide.layout === 'facts' ? '24g | protein per serving\n6 months | shelf life, unopened' : ''} />
                </div>
              )}
              <div className="ct-row">
                <div className="field">
                  <span className="field-label">Background</span>
                  <div className="seg" role="group" aria-label="Background">
                    {TONES.map((t) => (
                      <button key={t} type="button" aria-pressed={slide.tone === t} onClick={() => setSlide(sel, { tone: t })}>
                        {t === 'black' ? 'Black' : t === 'red' ? 'Red' : 'White'}
                      </button>
                    ))}
                  </div>
                </div>
                {slide.layout === 'heat' && (
                  <div className="field">
                    <label htmlFor="sl-heat">Heat {slide.heat ?? 0} of 5</label>
                    <input id="sl-heat" type="range" min={0} max={5} value={slide.heat ?? 0} onChange={(e) => setSlide(sel, { heat: Number(e.target.value) })} />
                  </div>
                )}
                {slide.layout === 'offer' && (
                  <div className="field">
                    <label htmlFor="sl-code">Discount code</label>
                    <input id="sl-code" className="input" value={slide.code ?? ''} onChange={(e) => setSlide(sel, { code: e.target.value.toUpperCase() || null })} />
                  </div>
                )}
                {['ribbon'].includes(slide.layout) && price != null && (
                  <label className="check">
                    <input type="checkbox" checked={slide.show_price} onChange={(e) => setSlide(sel, { show_price: e.target.checked })} /> Show the price (₹{price})
                  </label>
                )}
              </div>
              {slide.layout !== 'photo' && slide.layout !== 'seal' && <Picker kind="pack" sku={draft.sku} value={slide.pack_id} onPick={(id) => setSlide(sel, { pack_id: id })} />}
              {(slide.layout === 'photo' || slide.layout === 'seal' || slide.layout === 'scene') && (
                <>
                  <Picker kind={slide.layout === 'scene' ? 'scene' : 'photo'} sku={draft.sku} value={slide.photo_id} onPick={(id) => setSlide(sel, { photo_id: id })} />
                  <button type="button" className="btn btn-sm ct-make-btn" onClick={() => setShooting(true)}>
                    <Sparkles aria-hidden /> Make a picture with AI
                  </button>
                </>
              )}
            </fieldset>
          </section>

          <Words draft={draft} change={change} issues={issues} locked={locked} post={post} dirty={dirty} saveAll={saveAll} setDraftFrom={(p) => (setDraft(toInput(p)), setDirty(false))} />

          <BrandCheck
            post={post}
            changed={dirty}
            aiReady={!!status?.ai_ready}
            busy={!!busy || locked}
            onCheck={() => run('Checking it against the brand…', () => review(post.id), 'Checked')}
            onOverride={() => confirm('Post it even though the brand check says it should stop?') && run('Saving…', () => overrideReview(post.id), 'You can post it now')}
            onSlide={(n) => setSel(n - 1)}
          />
          <section className="card">
            <div className="card-header">
              <h2>Post it</h2>
              <ChannelTags channels={post.channels} results={post.results} />
            </div>
            <fieldset className="card-body ct-stack ct-fieldset" disabled={locked || !!busy}>
              <div className="form-grid">
                <ProductSelect value={draft.sku} onChange={(sku) => change({ sku })} />
                <div className="field">
                  <label htmlFor="po-pillar">What it's about</label>
                  <select id="po-pillar" className="select" value={draft.pillar} onChange={(e) => change({ pillar: e.target.value as PostInput['pillar'] })}>
                    {PILLARS.map((p) => (
                      <option key={p} value={p}>
                        {PILLAR_LABELS[p]}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="po-date">Day</label>
                  <input id="po-date" className="input" type="date" value={date} onChange={(e) => change({ scheduled_at: e.target.value ? fromIst(e.target.value, time) : null })} />
                </div>
                <div className="field">
                  <label htmlFor="po-time">Time (India)</label>
                  <input id="po-time" className="input" type="time" value={time} disabled={!date} onChange={(e) => date && e.target.value && change({ scheduled_at: fromIst(date, e.target.value) })} />
                </div>
              </div>
              <div className="field">
                <span className="field-label">Where</span>
                <div className="check-row">
                  {FORMAT_CHANNELS[draft.format].map((c) => (
                    <label key={c} className="check">
                      <input type="checkbox" checked={draft.channels.includes(c)} onChange={() => change({ channels: draft.channels.includes(c) ? draft.channels.filter((x) => x !== c) : [...draft.channels, c] })} />{' '}
                      {CHANNEL_LABELS[c]}
                      {c === 'instagram' && draft.format === 'story' ? ' story' : ''}
                    </label>
                  ))}
                </div>
              </div>
              {draft.channels.includes('whatsapp') && (
                <label className="check">
                  <input type="checkbox" checked={draft.wa_broadcast} onChange={(e) => change({ wa_broadcast: e.target.checked })} /> Also send it to the {status?.whatsapp.opted_in ?? 0} customers who
                  agreed to WhatsApp offers
                </label>
              )}
              {post.blockers.length > 0 && !dirty && (
                <ul className="ct-blockers">
                  {post.blockers.map((b) => (
                    <li key={b}>{b}</li>
                  ))}
                </ul>
              )}
              <div className="ct-actions">
                {post.status === 'scheduled' ? (
                  <button type="button" className="btn" onClick={() => run('Unscheduling…', () => unschedule(post.id), 'Back to draft')}>
                    Back to draft
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!draft.scheduled_at || errors.length > 0 || !draft.channels.length}
                    onClick={() => run('Scheduling…', () => schedule(post.id, draft.scheduled_at!), 'Scheduled', true)}
                  >
                    Schedule for {date ? `${new Date(`${date}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' })}, ${time}` : 'a day'}
                  </button>
                )}
                <button
                  type="button"
                  className="btn"
                  disabled={errors.length > 0 || !draft.channels.length}
                  onClick={() => {
                    const where = draft.channels.filter((c) => c !== 'whatsapp' || draft.wa_broadcast).map((c) => (c === 'whatsapp' ? `WhatsApp (${status?.whatsapp.opted_in ?? 0} customers)` : CHANNEL_LABELS[c]));
                    if (where.length && confirm(`Post this now to ${where.join(', ')}?`)) void run('Posting…', () => publish(post.id), 'Posted', true);
                  }}
                >
                  <Send aria-hidden /> Post now
                </button>
              </div>
            </fieldset>
            <Results post={post} />
          </section>
          <div className="ct-danger">
            <DuplicateButton id={post.id} />
            <DeleteButton id={post.id} onDone={() => navigate('/content')} />
          </div>
        </div>
      </div>
    </div>
  );
}

function Words(props: {
  draft: PostInput;
  change: (p: Partial<PostInput>) => void;
  issues: ReturnType<typeof checkCopy>;
  locked: boolean;
  post: Post;
  dirty: boolean;
  saveAll: () => Promise<Post>;
  setDraftFrom: (p: Post) => void;
}) {
  const { draft, change, issues, locked, post } = props;
  const [note, setNote] = useState('');
  const toast = useToast();
  const write = usePostAction(async (instruction: string) => {
    if (props.dirty) await props.saveAll();
    return rewrite(post.id, instruction);
  });
  const caps = (k: keyof PostInput['captions'], v: string) => change({ captions: { ...draft.captions, [k]: v } });
  const issueList = (field: string) =>
    issues
      .filter((i) => i.field === field)
      .map((i) => (
        <li key={i.text} className={i.level === 'error' ? 'ct-issue-error' : 'ct-issue-warn'}>
          {i.text}
        </li>
      ));
  const slideIssues = issues.filter((i) => i.field.startsWith('slide'));

  return (
    <section className="card">
      <div className="card-header">
        <h2>Words</h2>
      </div>
      <fieldset className="card-body ct-stack ct-fieldset" disabled={locked}>
        {draft.format !== 'story' && (
          <div className="field">
            <label htmlFor="w-ig">
              Instagram caption <span className="subtle num">{draft.captions.instagram.length}/2200</span>
            </label>
            <textarea id="w-ig" className="textarea" rows={5} value={draft.captions.instagram} onChange={(e) => caps('instagram', e.target.value)} />
            <input className="input" value={draft.hashtags} onChange={(e) => change({ hashtags: e.target.value })} aria-label="Hashtags" placeholder="#kochinjerky #beefjerky" />
            <ul className="ct-issues">{issueList('instagram')}</ul>
          </div>
        )}
        {draft.format !== 'story' && (
          <div className="field">
            <label htmlFor="w-fb">Facebook post</label>
            <textarea id="w-fb" className="textarea" rows={3} value={draft.captions.facebook} onChange={(e) => caps('facebook', e.target.value)} />
            <ul className="ct-issues">{issueList('facebook')}</ul>
          </div>
        )}
        <div className="field">
          <label htmlFor="w-wa">
            WhatsApp text <span className="subtle num">{draft.captions.whatsapp.length}/600</span>
          </label>
          <textarea id="w-wa" className="textarea" rows={2} value={draft.captions.whatsapp} onChange={(e) => caps('whatsapp', e.target.value)} />
          <span className="subtle">Customers get it as "Hi Asha, …" under the image. Also the text to post with your Status.</span>
          <ul className="ct-issues">{issueList('whatsapp')}</ul>
        </div>
        {slideIssues.length > 0 && (
          <ul className="ct-issues">
            {slideIssues.map((i) => (
              <li key={i.field + i.text} className={i.level === 'error' ? 'ct-issue-error' : 'ct-issue-warn'}>
                {i.field}: {i.text}
              </li>
            ))}
          </ul>
        )}
        <form
          className="ct-rewrite"
          onSubmit={(e) => {
            e.preventDefault();
            write.mutate(note, { onSuccess: (p) => (props.setDraftFrom(p as Post), setNote(''), toast('Rewritten')), onError: (err) => toast(err.message) });
          }}
        >
          <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Ask Claude: shorter, more cheeky, push the Christmas code…" aria-label="What to change" />
          <button className="btn" type="submit" disabled={write.isPending}>
            <Sparkles aria-hidden /> {write.isPending ? 'Rewriting…' : 'Rewrite'}
          </button>
        </form>
      </fieldset>
    </section>
  );
}

const PICK_LABELS = { pack: 'Pack shot', photo: 'Photo', scene: 'Scene' } as const;
function Picker({ kind, sku, value, onPick }: { kind: 'pack' | 'photo' | 'scene'; sku: string | null; value: number | null; onPick: (id: number | null) => void }) {
  const { data } = useAssets(kind);
  // A scene can also be an AI picture with the pack already in it (stored with the photos).
  const { data: photos } = useAssets('photo');
  const list = useMemo(
    () => [...(data ?? []), ...(kind === 'scene' ? (photos ?? []).filter((p) => p.source === 'ai') : [])].sort((a, b) => Number(b.sku === sku) - Number(a.sku === sku)),
    [data, photos, kind, sku],
  );
  return (
    <div className="field">
      <span className="field-label">{PICK_LABELS[kind]}</span>
      <div className="ct-picker" role="radiogroup" aria-label={PICK_LABELS[kind]}>
        <button type="button" role="radio" aria-checked={value == null} className="ct-pick ct-pick-none" onClick={() => onPick(null)}>
          None
        </button>
        {list.map((a) => (
          <button key={a.id} type="button" role="radio" aria-checked={value === a.id} className={`ct-pick ct-pick-${kind}`} onClick={() => onPick(a.id)} title={a.label}>
            <img src={a.url} alt={a.label} loading="lazy" />
          </button>
        ))}
        {!list.length && (
          <span className="subtle">
            None in the library yet. <Link to="/content?tab=library">Add some</Link>
          </span>
        )}
      </div>
    </div>
  );
}

function ProductSelect({ value, onChange }: { value: string | null; onChange: (sku: string | null) => void }) {
  const { data } = useProducts();
  return (
    <div className="field">
      <label htmlFor="po-sku">Product</label>
      <select id="po-sku" className="select" value={value ?? ''} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">The brand, no one product</option>
        {data?.map((p) => (
          <option key={p.sku} value={p.sku}>
            {p.name}
          </option>
        ))}
      </select>
    </div>
  );
}

/** The posted images: download them, or share to WhatsApp Status from a phone. */
function Downloads({ post, fresh }: { post: PostWithBlockers; fresh: boolean }) {
  const toast = useToast();
  const mark = usePostAction(() => statusShared(post.id));
  if (!fresh || !post.render_urls.length) return <p className="subtle">Save to make the images for posting and downloading.</p>;
  const share = async () => {
    try {
      const files = await Promise.all(post.render_urls.map(async (u, i) => new File([await (await fetch(u)).blob()], `kochin-jerky-${post.id}-${i + 1}.jpg`, { type: 'image/jpeg' })));
      if (navigator.canShare?.({ files })) {
        await navigator.share({ files, text: post.captions.whatsapp });
        if (post.channels.includes('whatsapp') && confirm('Did you post it to your WhatsApp Status?')) mark.mutate(undefined);
      } else toast('Sharing works from a phone. Download the images instead.');
    } catch (e) {
      if ((e as Error).name !== 'AbortError') toast((e as Error).message);
    }
  };
  return (
    <div className="ct-downloads">
      {post.render_urls.map((u, i) => (
        <a key={u} className="btn btn-sm" href={u} download={`kochin-jerky-${post.id}-${i + 1}.jpg`}>
          <Download aria-hidden /> {post.render_urls.length > 1 ? `Slide ${i + 1}` : 'Download'}
        </a>
      ))}
      <button className="btn btn-sm" onClick={share}>
        <Share2 aria-hidden /> Share
      </button>
      <button className="btn btn-sm btn-ghost" onClick={() => navigator.clipboard.writeText(post.captions.whatsapp).then(() => toast('WhatsApp text copied'))}>
        <Copy aria-hidden /> Copy text
      </button>
    </div>
  );
}

function Results({ post }: { post: Post }) {
  const entries = Object.entries(post.results);
  if (!entries.length) return null;
  return (
    <div className="card-body ct-results">
      {entries.map(([c, r]) => (
        <p key={c} className={r!.ok ? 'good' : 'form-error'}>
          {CHANNEL_LABELS[c as keyof typeof CHANNEL_LABELS]}:{' '}
          {r!.ok ? (
            <>
              {r!.manual ? 'shared to Status' : r!.sent != null ? `queued for ${r!.sent} customers` : 'posted'} {new Date(r!.at).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}
              {r!.url && (
                <>
                  {' '}
                  <a href={r!.url} target="_blank" rel="noreferrer">
                    Open
                  </a>
                </>
              )}
            </>
          ) : (
            r!.error
          )}
        </p>
      ))}
    </div>
  );
}

function DuplicateButton({ id }: { id: number }) {
  const dup = useDuplicatePost();
  const navigate = useNavigate();
  return (
    <button className="btn btn-ghost btn-sm" onClick={() => dup.mutate(id, { onSuccess: (p) => navigate(`/content/${p.id}`) })} disabled={dup.isPending}>
      <Copy aria-hidden /> Duplicate
    </button>
  );
}

function DeleteButton({ id, onDone }: { id: number; onDone: () => void }) {
  const del = useDeletePost();
  const toast = useToast();
  return (
    <button
      className="btn btn-ghost btn-sm btn-danger"
      onClick={() => confirm('Delete this post? Anything already on Instagram or Facebook stays there.') && del.mutate(id, { onSuccess: onDone, onError: (e) => toast(e.message) })}
    >
      <Trash2 aria-hidden /> Delete
    </button>
  );
}

const VERDICT = { ready: 'Ready', fix: 'Worth fixing', stop: 'Stops it' } as const;

/** Claude's art-director check of the slides and words against the brand guide. */
function BrandCheck(props: {
  post: Post;
  changed: boolean;
  aiReady: boolean;
  busy: boolean;
  onCheck: () => void;
  onOverride: () => void;
  onSlide: (n: number) => void;
}) {
  const { post, changed, aiReady, busy } = props;
  const r = post.review;
  const current = !!r && post.review_fresh && !changed;
  const order = { stop: 0, fix: 1, tip: 2 } as const;
  const issues = r ? [...r.issues].sort((a, b) => order[a.severity] - order[b.severity]) : [];
  return (
    <section className="card ct-check">
      <div className="card-header">
        <h2>Brand check</h2>
        {r && current ? <span className={`badge ct-verdict-${r.verdict}`}>{r.overridden ? 'Posting anyway' : VERDICT[r.verdict]}</span> : <span className="subtle">{r ? 'Out of date' : 'Not checked'}</span>}
      </div>
      <div className="card-body ct-stack">
        {!aiReady ? (
          <p className="subtle">Set ANTHROPIC_API_KEY on the server to check posts against the brand guide.</p>
        ) : !r ? (
          <p className="subtle">Claude looks at every slide and the captions the way an art director checks a proof, against your brand guide. It runs by itself before a post is scheduled.</p>
        ) : (
          <>
            {!current && <p className="subtle">The post has changed since this check. Check it again before it goes out.</p>}
            <p className="ct-check-summary">{r.summary}</p>
            {issues.length > 0 && (
              <ul className="ct-check-issues">
                {issues.map((i, k) => (
                  <CheckIssue key={k} issue={i} onSlide={props.onSlide} />
                ))}
              </ul>
            )}
            {r.keep.length > 0 && (
              <div>
                <span className="field-label">Keep</span>
                <ul className="ct-check-keep">
                  {r.keep.map((k) => (
                    <li key={k}>{k}</li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
        {aiReady && (
          <div className="ct-actions">
            <button type="button" className="btn" disabled={busy} onClick={props.onCheck}>
              <ScanEye aria-hidden /> {r ? 'Check again' : 'Check it'}
            </button>
            {current && r.verdict === 'stop' && !r.overridden && (
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={props.onOverride}>
                Post anyway
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

function CheckIssue({ issue: i, onSlide }: { issue: ReviewIssue; onSlide: (n: number) => void }) {
  return (
    <li className={`ct-check-${i.severity}`}>
      <span className="ct-check-where">
        {i.severity === 'stop' ? 'Stops it' : i.severity === 'fix' ? 'Fix' : 'Tip'}, {REVIEW_AREA_LABELS[i.area].toLowerCase()}
        {i.slide != null && (
          <>
            {', '}
            <button type="button" className="link-btn" onClick={() => onSlide(i.slide!)}>
              slide {i.slide}
            </button>
          </>
        )}
      </span>
      <span>{i.problem}</span>
      <span className="ct-check-fix">{i.fix}</span>
    </li>
  );
}
