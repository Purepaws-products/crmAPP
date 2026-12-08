import { useEffect, useRef } from 'react';
import { CHANNEL_LABELS, POST_STATUS_LABELS, SIZE, type Channel, type Format, type Post, type PostStatus, type Slide } from '../../shared/content.ts';
import { drawSlide, fontsReady, loadArt } from '../content/render.ts';
import { useAssets, useProducts } from '../content-api.ts';

/** The seal from the library, if there is one, and product prices: what every slide needs to draw. */
export function useSlideContext() {
  const { data: logos } = useAssets('logo');
  const { data: products } = useProducts();
  const priceOf = (sku: string | null) => products?.find((p) => p.sku === sku)?.price ?? null;
  return { logoId: logos?.[0]?.id ?? null, priceOf, ready: !!logos && !!products };
}

let scratch: HTMLCanvasElement | null = null;

interface SlideCanvasProps {
  slide: Slide;
  format: Format;
  index?: number;
  count?: number;
  price: number | null;
  logoId: number | null;
  /** Draw small (calendar cards) instead of at full size. */
  thumb?: boolean;
  className?: string;
}

/** A slide drawn live, exactly as it will be posted. */
export function SlideCanvas({ slide, format, index = 0, count = 1, price, logoId, thumb = false, className }: SlideCanvasProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const key = JSON.stringify([slide, format, index, count, price, logoId, thumb]);
  useEffect(() => {
    let live = true;
    void (async () => {
      const art = await loadArt(slide, { logoId, price, index, count });
      await fontsReady();
      const c = ref.current;
      if (!live || !c) return;
      if (!thumb) {
        drawSlide(c, slide, format, art);
        return;
      }
      scratch ??= document.createElement('canvas');
      drawSlide(scratch, slide, format, art);
      c.width = 270;
      c.height = Math.round((270 * SIZE[format].h) / SIZE[format].w);
      const x = c.getContext('2d')!;
      x.imageSmoothingQuality = 'high';
      x.drawImage(scratch, 0, 0, c.width, c.height);
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return <canvas ref={ref} className={className} role="img" aria-label={slide.headline || 'Slide'} />;
}

export function PostThumb({ post, logoId, price }: { post: Post; logoId: number | null; price: number | null }) {
  if (post.renders_fresh && post.render_urls[0]) return <img className={`ct-thumb ct-thumb-${post.format}`} src={post.render_urls[0]} alt="" loading="lazy" />;
  return <SlideCanvas className={`ct-thumb ct-thumb-${post.format}`} slide={post.slides[0]} format={post.format} count={post.slides.length} price={price} logoId={logoId} thumb />;
}

const SHORT: Record<Channel, string> = { instagram: 'IG', facebook: 'FB', whatsapp: 'WA' };
export function ChannelTags({ channels, results }: { channels: Channel[]; results?: Post['results'] }) {
  return (
    <span className="ct-channels">
      {channels.map((c) => {
        const r = results?.[c];
        return (
          <span key={c} className={`ct-channel${r ? (r.ok ? ' ok' : ' bad') : ''}`} title={`${CHANNEL_LABELS[c]}${r ? (r.ok ? ': posted' : `: ${r.error}`) : ''}`}>
            {SHORT[c]}
          </span>
        );
      })}
    </span>
  );
}

export function StatusTag({ status }: { status: PostStatus }) {
  return <span className={`badge ct-status-${status}`}>{POST_STATUS_LABELS[status]}</span>;
}
