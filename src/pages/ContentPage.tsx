import { useMemo, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ChevronLeft, ChevronRight, Download, ImagePlus, Plus, Sparkles, Trash2 } from 'lucide-react';
import {
  ASSET_KIND_LABELS,
  UPLOAD_KINDS,
  type ImageProvider,
  type ImageSettings,
  type UploadKind,
  BRAND_COLOURS,
  CHANNELS,
  CHANNEL_LABELS,
  FORMAT_LABELS,
  istDate,
  istTime,
  type Asset,
  type BrandKit,
  type Channel,
  type Post,
} from '../../shared/content.ts';
import {
  useAssets,
  useImages,
  useSaveImageSettings,
  useBrand,
  useContentStatus,
  useCreatePost,
  useDeleteAsset,
  useImportStore,
  useMetaPages,
  usePlan,
  usePosts,
  useProducts,
  useSaveBrand,
  useSaveConnection,
  useUpdateAsset,
  useUploadAssets,
  useUploadVideo,
} from '../content-api.ts';
import { ChannelTags, PostThumb, StatusTag, useSlideContext } from '../components/ContentParts.tsx';
import { CharacterCast } from '../components/CharacterCast.tsx';
import { VideoTab } from './ContentVideo.tsx';
import { RunnerPage } from './ContentAuto.tsx';
import { Modal } from '../components/Modal.tsx';
import { useToast } from '../components/Toast.tsx';

type Tab = 'calendar' | 'video' | 'auto' | 'guide' | 'library' | 'settings';
const TAB_LABELS: Record<Tab, string> = { calendar: 'Calendar', video: 'Video', auto: 'Auto runner', guide: 'Brand guide', library: 'Library', settings: 'Settings' };
const DAY = 86_400_000;
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const dayLabel = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const today = () => istDate(new Date().toISOString());
const monday = (d: string) => addDays(d, -((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7));

export function ContentPage() {
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab) || 'calendar';
  const [planning, setPlanning] = useState(false);
  const create = useCreatePost();
  const navigate = useNavigate();
  const toast = useToast();

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Content</h1>
          <p className="page-sub muted">Plan, design and post to Instagram, Facebook and WhatsApp in the Kochin Jerky look</p>
        </div>
        <div className="header-actions">
          <button className="btn" onClick={() => create.mutate(undefined, { onSuccess: (p) => navigate(`/content/${p.id}`), onError: (e) => toast(e.message) })} disabled={create.isPending}>
            <Plus aria-hidden /> New post
          </button>
          <button className="btn btn-primary" onClick={() => setPlanning(true)}>
            <Sparkles aria-hidden /> Plan with Claude
          </button>
        </div>
      </div>
      <nav className="scope-tabs ct-tabs" aria-label="Content sections">
        {(['calendar', 'video', 'guide', 'library', 'settings'] as Tab[]).map((t) => (
          <button key={t} className="scope-tab" aria-current={tab === t ? 'page' : undefined} onClick={() => setParams(t === 'calendar' ? {} : { tab: t })}>
            {TAB_LABELS[t]}
          </button>
        ))}
      </nav>
      <SetupSteps />
      {tab === 'calendar' && <Calendar />}
      {tab === 'video' && <VideoTab />}
      {tab === 'auto' && <RunnerPage />}
      {tab === 'guide' && <BrandGuide />}
      {tab === 'library' && <Library />}
      {tab === 'settings' && <Settings />}
      {planning && <PlanModal onClose={() => setPlanning(false)} />}
    </>
  );
}

/** What's still missing before the studio can do its whole job. Hidden once everything is set. */
function SetupSteps() {
  const { data: s } = useContentStatus();
  if (!s) return null;
  const steps = [
    !s.assets && { text: 'Bring in the pack shots and food photos from the online store', to: '?tab=library' },
    !s.ai_ready && { text: 'Set ANTHROPIC_API_KEY on the server so Claude can plan and write posts' },
    !s.meta.ready && { text: 'Set META_SOCIAL_TOKEN on the server to post to Instagram and Facebook', to: '?tab=settings' },
    s.meta.ready && !s.meta.instagram_id && { text: 'Pick the Facebook page and Instagram account', to: '?tab=settings' },
    !s.public_url && { text: 'Set PUBLIC_URL on the server so Meta can fetch the images' },
  ].filter(Boolean) as { text: string; to?: string }[];
  if (!steps.length) return null;
  return (
    <div className="card ct-setup">
      <div className="card-body">
        <p className="field-label">To finish setting up</p>
        <ul>
          {steps.map((x) => (
            <li key={x.text}>{x.to ? <Link to={x.to}>{x.text}</Link> : x.text}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}

// ---------- calendar ----------

function Calendar() {
  const [start, setStart] = useState(() => monday(today()));
  const end = addDays(start, 27);
  const { data: posts, isLoading } = usePosts(start, end);
  const ctx = useSlideContext();
  const byDay = useMemo(() => {
    const m = new Map<string, Post[]>();
    for (const p of posts ?? []) {
      const d = p.scheduled_at ? istDate(p.scheduled_at) : 'none';
      m.set(d, [...(m.get(d) ?? []), p]);
    }
    return m;
  }, [posts]);
  const days = Array.from({ length: 28 }, (_, i) => addDays(start, i));
  const now = today();

  return (
    <div className="ct-calendar">
      <div className="toolbar ct-range">
        <button className="icon-btn" onClick={() => setStart(addDays(start, -28))} aria-label="Earlier">
          <ChevronLeft size={18} />
        </button>
        <span className="ct-range-label">
          {dayLabel(start)} – {dayLabel(end)}
        </span>
        <button className="icon-btn" onClick={() => setStart(addDays(start, 28))} aria-label="Later">
          <ChevronRight size={18} />
        </button>
        {start !== monday(now) && (
          <button className="btn btn-ghost btn-sm" onClick={() => setStart(monday(now))}>
            This week
          </button>
        )}
      </div>
      {isLoading && <div className="loading">Loading…</div>}
      {!!byDay.get('none')?.length && (
        <section className="ct-day ct-unplanned">
          <h2 className="ct-day-label">Not scheduled</h2>
          <div className="ct-day-posts">
            {byDay.get('none')!.map((p) => (
              <PostCard key={p.id} post={p} ctx={ctx} />
            ))}
          </div>
        </section>
      )}
      {days.map((d) => {
        const list = byDay.get(d) ?? [];
        if (!list.length && d < now) return null;
        return (
          <section key={d} className={`ct-day${d === now ? ' ct-today' : ''}${list.length ? '' : ' ct-empty-day'}`}>
            <h2 className="ct-day-label">
              {dayLabel(d)}
              {d === now && <span className="subtle"> today</span>}
            </h2>
            <div className="ct-day-posts">
              {list.map((p) => (
                <PostCard key={p.id} post={p} ctx={ctx} />
              ))}
            </div>
          </section>
        );
      })}
      {!isLoading && !posts?.length && <p className="empty">Nothing planned for these weeks. Plan a few weeks with Claude, or make a post yourself.</p>}
    </div>
  );
}

function PostCard({ post, ctx }: { post: Post; ctx: ReturnType<typeof useSlideContext> }) {
  return (
    <Link to={`/content/${post.id}`} className="ct-card">
      <PostThumb post={post} logoId={ctx.logoId} price={ctx.priceOf(post.sku)} />
      <span className="ct-card-text">
        <span className="ct-card-title">{post.title}</span>
        <span className="subtle">
          {post.scheduled_at ? istTime(post.scheduled_at) : 'No time'}, {FORMAT_LABELS[post.format].toLowerCase()}
          {post.slides.length > 1 ? `, ${post.slides.length} slides` : ''}
        </span>
        <span className="ct-card-foot">
          <ChannelTags channels={post.channels} results={post.results} />
          <StatusTag status={post.status} />
        </span>
      </span>
    </Link>
  );
}

// ---------- planner ----------

function PlanModal({ onClose }: { onClose: () => void }) {
  const { data: brand } = useBrand();
  const plan = usePlan();
  const toast = useToast();
  const [from, setFrom] = useState(addDays(today(), 1));
  const [weeks, setWeeks] = useState(2);
  const [perWeek, setPerWeek] = useState<number | null>(null);
  const [channels, setChannels] = useState<Channel[]>(['instagram', 'facebook']);
  const [carousels, setCarousels] = useState(true);
  const [stories, setStories] = useState(true);
  const [brief, setBrief] = useState('');
  const [summary, setSummary] = useState<string | null>(null);
  const per = perWeek ?? brand?.posts_per_week ?? 4;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    plan.mutate(
      { from, weeks, per_week: per, channels, stories, carousels, brief },
      { onSuccess: (r) => setSummary(`${r.posts.length} posts drafted. ${r.summary}`), onError: (err) => toast(err.message) },
    );
  };
  const toggle = (c: Channel) => setChannels((cs) => (cs.includes(c) ? cs.filter((x) => x !== c) : [...cs, c]));

  if (summary)
    return (
      <Modal title="Plan ready" onClose={onClose} footer={<button className="btn btn-primary" onClick={onClose}>See the calendar</button>}>
        <p>{summary}</p>
        <p className="subtle ct-gap">Every post is a draft. Open each one, check the words and images, then schedule it. Nothing goes out on its own.</p>
      </Modal>
    );

  return (
    <Modal
      title="Plan posts with Claude"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={plan.isPending}>
            Cancel
          </button>
          <button className="btn btn-primary" type="submit" form="ct-plan" disabled={plan.isPending || !channels.length}>
            {plan.isPending ? 'Planning…' : `Plan ${Math.round(per * weeks)} posts`}
          </button>
        </>
      }
    >
      <form id="ct-plan" className="ct-form" onSubmit={submit}>
        <div className="form-grid">
          <div className="field">
            <label htmlFor="pl-from">Starting</label>
            <input id="pl-from" className="input" type="date" value={from} min={today()} onChange={(e) => setFrom(e.target.value)} required />
          </div>
          <div className="field">
            <label htmlFor="pl-weeks">For</label>
            <select id="pl-weeks" className="select" value={weeks} onChange={(e) => setWeeks(Number(e.target.value))}>
              {[1, 2, 3, 4].map((w) => (
                <option key={w} value={w}>
                  {w} week{w > 1 ? 's' : ''}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="pl-per">Posts a week</label>
            <input id="pl-per" className="input" type="number" min={1} max={7} value={per} onChange={(e) => setPerWeek(Number(e.target.value))} />
          </div>
          <div className="field">
            <span className="field-label">Formats</span>
            <div className="check-row">
              <label className="check">
                <input type="checkbox" checked={carousels} onChange={(e) => setCarousels(e.target.checked)} /> Carousels
              </label>
              <label className="check">
                <input type="checkbox" checked={stories} onChange={(e) => setStories(e.target.checked)} /> Stories
              </label>
            </div>
          </div>
        </div>
        <div className="field">
          <span className="field-label">Post to</span>
          <div className="check-row">
            {CHANNELS.map((c) => (
              <label key={c} className="check">
                <input type="checkbox" checked={channels.includes(c)} onChange={() => toggle(c)} /> {CHANNEL_LABELS[c]}
              </label>
            ))}
          </div>
        </div>
        <div className="field">
          <label htmlFor="pl-brief">What should these weeks push?</label>
          <textarea
            id="pl-brief"
            className="textarea"
            rows={4}
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
            placeholder="Christmas gifting with the Ultimate Jerky Pack, code XMAS20 until 31 Dec. Ghost Jerky is nearly sold out."
          />
        </div>
        {plan.isPending && <p className="subtle">Claude is planning the weeks and writing every post. This takes a minute or two.</p>}
      </form>
    </Modal>
  );
}

// ---------- library ----------

function Library() {
  const [kind, setKind] = useState<UploadKind | 'video'>('pack');
  const uploadVid = useUploadVideo();
  const { data: assets, isLoading } = useAssets(kind);
  const { data: products } = useProducts();
  const importStore = useImportStore();
  const upload = useUploadAssets();
  const toast = useToast();
  const [sku, setSku] = useState('');

  return (
    <div className="ct-library">
      <div className="toolbar ct-lib-bar">
        <div className="seg" role="group" aria-label="Kind">
          {[...UPLOAD_KINDS, 'video' as const].map((k) => (
            <button key={k} aria-pressed={kind === k} onClick={() => setKind(k)}>
              {ASSET_KIND_LABELS[k]}
            </button>
          ))}
        </div>
        <span className="ct-spacer" />
        <button
          className="btn"
          disabled={importStore.isPending}
          onClick={() =>
            importStore.mutate(undefined, {
              onSuccess: (r) => toast(r.added ? `Added ${r.added} pictures from ${r.products} products` : 'Everything from the store is already here'),
              onError: (e) => toast(e.message),
            })
          }
        >
          <Download aria-hidden /> {importStore.isPending ? 'Bringing them in…' : 'Import from the store'}
        </button>
        {kind !== 'logo' && kind !== 'character' && (
          <select className="select" value={sku} onChange={(e) => setSku(e.target.value)} aria-label="Product for uploads">
            <option value="">Any product</option>
            {products?.map((p) => (
              <option key={p.sku} value={p.sku}>
                {p.name}
              </option>
            ))}
          </select>
        )}
        <label className={`btn btn-primary${upload.isPending || uploadVid.isPending ? ' disabled' : ''}`}>
          <ImagePlus aria-hidden /> {upload.isPending || uploadVid.isPending ? 'Uploading…' : 'Upload'}
          <input
            type="file"
            accept={kind === 'video' ? 'video/mp4,video/quicktime,video/webm' : 'image/png,image/jpeg,image/webp'}
            multiple
            hidden
            onChange={(e) => {
              const files = [...(e.target.files ?? [])];
              e.target.value = '';
              if (!files.length) return;
              if (kind === 'video') {
                (async () => {
                  for (const file of files) await uploadVid.mutateAsync({ file, to: { label: file.name.replace(/\.[a-z0-9]+$/i, ''), sku: sku || null } });
                })().catch((err: Error) => toast(err.message));
              } else upload.mutate({ files, kind, sku: sku || null }, { onError: (err) => toast(err.message) });
            }}
          />
        </label>
      </div>
      <p className="subtle ct-gap">
        {kind === 'pack'
          ? 'Pack shots on a plain white or see-through background are cut out automatically. A transparent PNG of the bare pack looks best.'
          : kind === 'photo'
            ? 'Food photos fill the Photo and Seal layouts. Dark, moody shots like the ones on the shop suit the brand.'
            : kind === 'video'
              ? 'Finished videos: clips made in Flow (uploaded from the Video tab) and your own vlogs, recipes and travel videos. MP4, MOV or WebM.'
              : kind === 'character'
              ? 'Reference sheets for the video characters, on plain white. Link them to a character in the Brand guide; the name is the label.'
              : 'The round seal goes on Ribbon, Photo and Seal layouts. A transparent PNG works best.'}
      </p>
      {isLoading && <div className="loading">Loading…</div>}
      {!isLoading && !assets?.length && <p className="empty">Nothing here yet. Import from the store, or upload your own.</p>}
      <div className="ct-assets">
        {assets?.map((a) => (
          <AssetTile key={a.id} asset={a} products={products ?? []} />
        ))}
      </div>
    </div>
  );
}

function AssetTile({ asset, products }: { asset: Asset; products: { sku: string; name: string }[] }) {
  const update = useUpdateAsset();
  const remove = useDeleteAsset();
  return (
    <figure className={`ct-asset ct-asset-${asset.kind}`}>
      {asset.kind === 'video' ? <video src={asset.url} controls preload="metadata" playsInline /> : <img src={asset.url} alt={asset.label} loading="lazy" />}
      <figcaption>
        <span className="ct-asset-label" title={asset.label}>
          {asset.label || 'Untitled'}
        </span>
        <span className="ct-asset-tools">
          {asset.kind !== 'logo' && asset.kind !== 'character' && (
            <select className="select ct-asset-sku" value={asset.sku ?? ''} onChange={(e) => update.mutate({ id: asset.id, sku: e.target.value || null })} aria-label="Product">
              <option value="">Any product</option>
              {products.map((p) => (
                <option key={p.sku} value={p.sku}>
                  {p.sku}
                </option>
              ))}
            </select>
          )}
          <button className="icon-btn" aria-label={`Delete ${asset.label}`} onClick={() => confirm('Delete this picture? Posts using it will show without it.') && remove.mutate(asset.id)}>
            <Trash2 size={16} />
          </button>
        </span>
      </figcaption>
    </figure>
  );
}

// ---------- settings ----------

function Settings() {
  const { data: status } = useContentStatus();
  return (
    <div className="ct-settings">
      <MetaCard />
      <ImagesCard />
      <div className="card">
        <div className="card-header">
          <h2>WhatsApp</h2>
        </div>
        <div className="card-body ct-stack">
          <p>
            Posts can go to the {status?.whatsapp.opted_in ?? 0} customers who agreed to offers on WhatsApp, as an image with its text. That needs the{' '}
            <code>{status?.whatsapp.template}</code> template approved by Meta: it is <strong>{status?.whatsapp.template_status ?? '…'}</strong>.
            {status?.whatsapp.template_status === 'missing' && (
              <>
                {' '}
                Submit it under <Link to="/whatsapp/settings">WhatsApp settings</Link>.
              </>
            )}
          </p>
          <p className="subtle">WhatsApp Status has no way in for apps: open the post on your phone and share the image to Status from there.</p>
        </div>
      </div>
      <div className="card">
        <div className="card-header">
          <h2>Posting on time</h2>
        </div>
        <div className="card-body ct-stack">
          <p>
            The CRM checks for due posts every minute while it's awake. Hostinger puts it to sleep after 5 quiet minutes, so a post can wait until someone opens the CRM. Posts more than 12
            hours late aren't sent; they come back for a new time.
          </p>
          <p>
            To keep it awake, add a cron job in hPanel (Advanced → Cron Jobs) that runs every 4 minutes:{' '}
            <code className="ct-code">curl -s -m 30 -o /dev/null {status?.public_url ?? 'https://your-crm-address'}/api/health</code>
          </p>
          <p className="subtle">Last check: {status?.checked_at ? new Date(status.checked_at).toLocaleString('en-IN') : 'not yet'}</p>
        </div>
      </div>
    </div>
  );
}

function MetaCard() {
  const { data: status } = useContentStatus();
  const ready = !!status?.meta.ready;
  const { data: pages, error, isLoading } = useMetaPages(ready);
  const save = useSaveConnection();
  const toast = useToast();
  return (
    <div className="card">
      <div className="card-header">
        <h2>Instagram and Facebook</h2>
      </div>
      <div className="card-body ct-stack">
        {!ready ? (
          <>
            <p>
              Set <code>META_SOCIAL_TOKEN</code> in hPanel's environment variables: a System User token from Meta Business settings with <code>pages_show_list</code>,{' '}
              <code>pages_read_engagement</code>, <code>pages_manage_posts</code>, <code>instagram_basic</code> and <code>instagram_content_publish</code>, with the Facebook page and the
              Instagram account assigned to that System User.
            </p>
            <p className="subtle">Without it the studio still plans and designs posts; you can download the images and post them yourself.</p>
          </>
        ) : (
          <>
            {isLoading && <p className="subtle">Asking Meta for your pages…</p>}
            {error && <p className="form-error">{error.message}</p>}
            {pages && !pages.length && <p>The token can't see any Facebook page. Assign the page to the System User in Meta Business settings.</p>}
            {pages && pages.length > 0 && (
              <div className="field">
                <label htmlFor="ct-page">Post as</label>
                <select
                  id="ct-page"
                  className="select"
                  value={status?.meta.page_id ?? ''}
                  onChange={(e) => {
                    const p = pages.find((x) => x.id === e.target.value);
                    save.mutate(
                      { page_id: p?.id ?? null, page_name: p?.name ?? null, instagram_id: p?.instagram_id ?? null, instagram_name: p?.instagram_name ?? null },
                      { onSuccess: () => toast('Saved'), onError: (err) => toast(err.message) },
                    );
                  }}
                >
                  <option value="">Pick a page</option>
                  {pages.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                      {p.instagram_name ? ` + @${p.instagram_name}` : ' (no Instagram linked)'}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {status?.meta.page_id && (
              <p className="subtle">
                Facebook: {status.meta.page_name}. Instagram: {status.meta.instagram_name ? `@${status.meta.instagram_name}` : 'not linked to this page'}.
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** The brand guide: what every planned post, drawn slide and brand check follows. */
function BrandGuide() {
  const { data } = useBrand();
  const [b, setB] = useState<BrandKit | null>(null);
  const save = useSaveBrand();
  const toast = useToast();
  const v = b ?? data;
  if (!v) return <div className="loading">Loading…</div>;
  const set = <K extends keyof BrandKit>(k: K, val: BrandKit[K]) => setB({ ...v, [k]: val });
  const area = (k: 'voice' | 'facts' | 'never_say' | 'quotes' | 'look' | 'type_rules' | 'video_rules', label: string, hint: string, rows: number) => (
    <div className="field">
      <label htmlFor={`bk-${k}`}>{label}</label>
      <textarea id={`bk-${k}`} className="textarea" rows={rows} value={v[k]} onChange={(e) => set(k, e.target.value)} />
      <span className="subtle">{hint}</span>
    </div>
  );
  return (
    <form
      className="ct-guide"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(v, { onSuccess: () => (setB(null), toast('Brand guide saved')), onError: (err) => toast(err.message) });
      }}
    >
      <div className="toolbar ct-guide-bar">
        <p className="subtle">Claude plans and writes from this guide, and checks every post against it before it goes out.</p>
        <span className="ct-spacer" />
        <button className="btn btn-primary" type="submit" disabled={!b || save.isPending}>
          {save.isPending ? 'Saving…' : 'Save the guide'}
        </button>
      </div>

      <section className="card">
        <div className="card-header">
          <h2>Colours</h2>
        </div>
        <ul className="card-body ct-swatches">
          {BRAND_COLOURS.map((c) => (
            <li key={c.hex} className="ct-swatch">
              <span className="ct-swatch-chip" style={{ background: c.hex }} />
              <span className="ct-swatch-name">
                {c.name} <span className="subtle">{c.hex}</span>
              </span>
              <span className="subtle">{c.role}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="card">
        <div className="card-header">
          <h2>Type</h2>
        </div>
        <div className="card-body ct-stack">
          <div className="ct-specimen" aria-label="Type specimen">
            <span className="ct-specimen-head">Tear into instinct</span>
            <span className="ct-specimen-sub">From Kochi, for India</span>
            <span className="ct-specimen-note subtle">Headlines in Bebas Neue, support lines in Barlow Condensed</span>
          </div>
          {area('type_rules', 'Type rules', 'One per line. The brand check holds every slide to these.', 8)}
        </div>
      </section>

      <section className="card">
        <div className="card-header">
          <h2>Look</h2>
        </div>
        <div className="card-body ct-stack">
          {area('look', 'How photos and slides should look', 'One per line: grounds, light, props, what never appears.', 8)}
          <Examples ids={v.examples} onChange={(ids) => set('examples', ids)} />
        </div>
      </section>

      <section className="card">
        <div className="card-header">
          <h2>Video</h2>
        </div>
        <div className="card-body ct-stack">
          {area('video_rules', 'House rules for video', 'One per line: motion style, frame, clip lengths, what never appears. Every video shot follows these.', 8)}
        </div>
      </section>

      <section className="card">
        <div className="card-header">
          <h2>Characters</h2>
        </div>
        <div className="card-body">
          <p className="subtle ct-gap">
            The cast of the cartoon shorts. Video tools forget between clips, so every shot repeats each character's description and carries their main sheet.
          </p>
          <CharacterCast value={v.characters} onChange={(cs) => set('characters', cs)} />
        </div>
      </section>

      <section className="card">
        <div className="card-header">
          <h2>Words</h2>
        </div>
        <div className="card-body ct-stack">
          {area('voice', 'How we sound', 'A few sentences on the tone.', 4)}
          {area('facts', 'Facts we can say', 'One per line. Nothing else gets claimed.', 7)}
          {area('never_say', 'Never say', 'One per line. The word check blocks these.', 3)}
          {area('quotes', 'Real quotes', 'One per line, as "quote — name, who they are". Only these are ever quoted.', 3)}
          <div className="form-grid">
            <div className="field">
              <label htmlFor="bk-tags">Hashtags on every post</label>
              <input id="bk-tags" className="input" value={v.hashtags} onChange={(e) => set('hashtags', e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="bk-link">Shop link</label>
              <input id="bk-link" className="input" value={v.link} onChange={(e) => set('link', e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="bk-per">Posts a week</label>
              <input id="bk-per" className="input" type="number" min={1} max={14} value={v.posts_per_week} onChange={(e) => set('posts_per_week', Number(e.target.value))} />
            </div>
            <div className="field">
              <label htmlFor="bk-time">Usual posting time</label>
              <input id="bk-time" className="input" type="time" value={v.post_time} onChange={(e) => set('post_time', e.target.value)} />
            </div>
          </div>
        </div>
      </section>
    </form>
  );
}

const MAX_EXAMPLES = 8;
/** Photos and finished post images the owner says look right. The brand check compares against them. */
function Examples({ ids, onChange }: { ids: number[]; onChange: (ids: number[]) => void }) {
  const { data: photos } = useAssets('photo');
  const { data: renders } = useAssets('render');
  const all = [...(renders ?? []), ...(photos ?? [])];
  const toggle = (id: number) => onChange(ids.includes(id) ? ids.filter((x) => x !== id) : ids.length < MAX_EXAMPLES ? [...ids, id] : ids);
  return (
    <div className="field">
      <span className="field-label">
        Examples that look right <span className="subtle">{ids.length} of {MAX_EXAMPLES}</span>
      </span>
      {all.length ? (
        <div className="ct-picker ct-examples" role="group" aria-label="Examples that look right">
          {all.map((a) => (
            <button key={a.id} type="button" className="ct-pick" aria-pressed={ids.includes(a.id)} title={a.label} onClick={() => toggle(a.id)}>
              <img src={a.url} alt={a.label} loading="lazy" />
            </button>
          ))}
        </div>
      ) : (
        <span className="subtle">No photos or finished posts yet. Import from the store in the Library first.</span>
      )}
      <span className="subtle">Pick your best posts and photos. The brand check compares each new post with the first four.</span>
    </div>
  );
}

/** The image services, in the order they're tried, with each day's limit. */
function ImagesCard() {
  const { data } = useImages();
  const save = useSaveImageSettings();
  const toast = useToast();
  const [draft, setDraft] = useState<ImageSettings | null>(null);
  if (!data) return null;
  const v = draft ?? data.settings;
  const info = (id: ImageProvider) => data.providers.find((p) => p.id === id)!;
  const move = (i: number, by: number) => {
    const order = [...v.order];
    [order[i], order[i + by]] = [order[i + by], order[i]];
    setDraft({ ...v, order });
  };
  return (
    <div className="card">
      <div className="card-header">
        <h2>Pictures with AI</h2>
        <button className="btn btn-primary btn-sm" disabled={!draft || save.isPending} onClick={() => save.mutate(v, { onSuccess: () => (setDraft(null), toast('Saved')), onError: (e) => toast(e.message) })}>
          Save
        </button>
      </div>
      <div className="card-body ct-stack">
        <p className="subtle">
          Tried in this order. When one is out of credit or reaches its daily limit, the next is used. Each picture is paid to Google or OpenAI; the free Gemini and ChatGPT apps still work from the
          same direction.
        </p>
        <ol className="ct-providers">
          {v.order.map((id, i) => {
            const p = info(id);
            return (
              <li key={id} className="ct-provider-row">
                <span className="ct-provider-name">
                  {p.label}
                  <span className="subtle">{p.ready ? `${p.model}, ${p.used_today} today` : id === 'gemini' ? 'Set GEMINI_API_KEY on the server' : 'Set OPENAI_API_KEY on the server'}</span>
                </span>
                <label className="ct-cap">
                  <span className="subtle">A day</span>
                  <input className="input" type="number" min={0} max={100} value={v.caps[id]} onChange={(e) => setDraft({ ...v, caps: { ...v.caps, [id]: Number(e.target.value) } })} />
                </label>
                <span className="ct-slide-tools">
                  <button type="button" className="icon-btn" disabled={i === 0} onClick={() => move(i, -1)} aria-label={`Try ${p.label} earlier`}>
                    <ChevronLeft size={16} style={{ transform: 'rotate(90deg)' }} />
                  </button>
                  <button type="button" className="icon-btn" disabled={i === v.order.length - 1} onClick={() => move(i, 1)} aria-label={`Try ${p.label} later`}>
                    <ChevronRight size={16} style={{ transform: 'rotate(90deg)' }} />
                  </button>
                </span>
              </li>
            );
          })}
        </ol>
      </div>
    </div>
  );
}
