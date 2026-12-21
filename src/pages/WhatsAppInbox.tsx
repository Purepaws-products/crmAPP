import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, useSearchParams } from 'react-router-dom';
import { ArrowLeft, FileText, Mic, Phone, Search, Send, ShoppingBag } from 'lucide-react';
import { useWaChats, useWaMarkRead, useWaReply, useWaSendShop, useWaStatus, useWaThread } from '../api.ts';
import { fmtCurrency, fmtRelative } from '../format.ts';
import { useToast } from '../components/Toast.tsx';
import { WA_CART_LABELS, WA_STATUS_LABELS, type WaChatMessage, type WaThread } from '../../shared/whatsapp.ts';
import { ORDER_STAGE_LABELS, type OrderStage } from '../../shared/orders.ts';

/** Inbox / Settings switch shown at the top of both WhatsApp screens. */
export function WaTabs() {
  const { data: s } = useWaStatus();
  return (
    <div className="seg" role="tablist" aria-label="WhatsApp">
      <NavLink end to="/whatsapp" className="seg-link" role="tab">
        Inbox{s?.counts.unread ? <span className="wa-unread num">{s.counts.unread}</span> : null}
      </NavLink>
      <NavLink to="/whatsapp/settings" className="seg-link" role="tab">
        Settings
      </NavLink>
    </div>
  );
}

const dayLabel = (iso: string) => {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return new Intl.DateTimeFormat('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' }).format(d);
};
const time = (iso: string) => new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
const shortWhen = (iso: string) => (new Date(iso).toDateString() === new Date().toDateString() ? time(iso) : fmtRelative(iso));

export function WhatsAppInbox() {
  const [params, setParams] = useSearchParams();
  const chat = params.get('chat');
  const [search, setSearch] = useState('');
  const { data: s } = useWaStatus();
  const { data: chats, isLoading } = useWaChats(search);
  const open = (phone: string | null) => setParams(phone ? { chat: phone } : {}, { replace: !!chat });

  return (
    <>
      <div className="page-header">
        <div>
          <h1>WhatsApp</h1>
          <p className="muted page-sub">Replies from customers to your automatic messages</p>
        </div>
        <WaTabs />
      </div>

      {s && !s.configured && (
        <div className="store-sync">
          <span>
            <strong>WhatsApp isn't connected yet.</strong>{' '}
            <span className="muted">
              Customer replies will show up here once it is. <Link to="/whatsapp/settings">Finish setting up</Link>
            </span>
          </span>
        </div>
      )}

      <div className={`card wa-inbox${chat ? ' has-chat' : ''}`}>
        <aside className="wa-list">
          <label className="wa-search">
            <Search size={16} aria-hidden />
            <input className="input" placeholder="Search" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search conversations" />
          </label>
          {isLoading && <p className="subtle wa-list-empty">Loading…</p>}
          {chats?.length === 0 && <p className="subtle wa-list-empty">{search ? 'No conversations match.' : 'No messages from customers yet.'}</p>}
          <ul>
            {chats?.map((c) => (
              <li key={c.phone}>
                <button className={`wa-chat${c.phone === chat ? ' active' : ''}${c.unread ? ' unread' : ''}`} onClick={() => open(c.phone)}>
                  <span className="wa-chat-top">
                    <span className="wa-chat-name">
                      {c.name}
                      {c.needs_team && (
                        <span className="wa-needs" title={c.needs_team}>
                          Needs you
                        </span>
                      )}
                    </span>
                    <span className="wa-chat-time">{shortWhen(c.last_at)}</span>
                  </span>
                  <span className="wa-chat-bottom">
                    <span className="wa-chat-preview">{c.preview}</span>
                    {c.unread > 0 && <span className="wa-unread num">{c.unread}</span>}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </aside>
        <section className="wa-thread-pane">
          {chat ? <Thread phone={chat} onBack={() => open(null)} /> : <div className="wa-placeholder subtle">Pick a conversation</div>}
        </section>
      </div>
    </>
  );
}

function Thread({ phone, onBack }: { phone: string; onBack: () => void }) {
  const { data: t, isError } = useWaThread(phone);
  const markRead = useWaMarkRead();
  const endRef = useRef<HTMLDivElement>(null);
  const lastKey = t?.messages.at(-1)?.key;
  const unreadIn = useRef<string | null>(null);

  // Mark the chat read when it's opened, and again when new messages arrive while it's open.
  useEffect(() => {
    if (!t || !lastKey || unreadIn.current === lastKey) return;
    unreadIn.current = lastKey;
    markRead.mutate(t.phone);
    endRef.current?.scrollIntoView({ block: 'end' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastKey, t?.phone]);

  if (isError) return <div className="wa-placeholder subtle">This conversation couldn't be loaded.</div>;
  if (!t) return <div className="wa-placeholder subtle">Loading…</div>;

  let lastDay = '';
  return (
    <>
      <header className="wa-thread-head">
        <button className="icon-btn wa-back" onClick={onBack} aria-label="Back to conversations">
          <ArrowLeft size={18} aria-hidden />
        </button>
        <div className="wa-thread-who">
          <div className="wa-chat-name">{t.name}</div>
          <div className="subtle num">
            {t.phone}
            {t.profile_name && t.profile_name !== t.name ? ` · ${t.profile_name} on WhatsApp` : ''}
          </div>
        </div>
        <a className="icon-btn" href={`tel:${t.phone}`} aria-label={`Call ${t.name}`}>
          <Phone size={18} aria-hidden />
        </a>
      </header>
      {t.orders.length > 0 && (
        <div className="wa-orders">
          {t.orders.map((o) => (
            <Link key={o.id} to={`/orders?order=${o.id}`} className="wa-order">
              <span className="ticket">{o.number}</span>
              <span className="subtle">
                {fmtCurrency(o.total)} · {ORDER_STAGE_LABELS[o.stage as OrderStage] ?? o.stage} · {fmtRelative(o.placed_at)}
              </span>
            </Link>
          ))}
        </div>
      )}
      {t.cart && ['awaiting_address', 'awaiting_payment', 'needs_help'].includes(t.cart.status) && (
        <div className="wa-cart">
          <div>
            <strong>Shop cart · {WA_CART_LABELS[t.cart.status]}</strong>
            <div className="subtle">
              {t.cart.lines.map((l) => `${l.quantity}× ${l.name}`).join(', ')} · {fmtCurrency(t.cart.total ?? t.cart.subtotal)}
              {t.cart.shipping != null ? ` incl. ${t.cart.shipping ? fmtCurrency(t.cart.shipping) : 'free'} delivery` : ''}
            </div>
            {t.cart.problem && <div className="wa-error">{t.cart.problem}</div>}
          </div>
          {t.cart.order_id && (
            <Link to={`/orders?order=${t.cart.order_id}`} className="ticket">
              {t.cart.order_number}
            </Link>
          )}
        </div>
      )}
      <div className="wa-messages">
        {t.messages.map((m) => {
          const day = dayLabel(m.at);
          const showDay = day !== lastDay;
          lastDay = day;
          return (
            <div key={m.key}>
              {showDay && <div className="wa-day subtle">{day}</div>}
              <Bubble m={m} />
            </div>
          );
        })}
        <div ref={endRef} />
      </div>
      <Composer t={t} />
    </>
  );
}

function Bubble({ m }: { m: WaChatMessage }) {
  const src = m.media?.id ? `/api/whatsapp/media/${encodeURIComponent(m.media.id)}` : null;
  return (
    <div className={`wa-bubble ${m.direction}`}>
      {m.label && <div className="wa-bubble-label">{m.label}</div>}
      {m.media &&
        (m.media.type === 'image' || m.media.type === 'sticker'
          ? src && (
              <a href={src} target="_blank" rel="noreferrer">
                <img className="wa-img" src={src} alt={m.text || 'Photo from the customer'} loading="lazy" />
              </a>
            )
          : src && (
              <a className="wa-file" href={src} target="_blank" rel="noreferrer">
                {m.media.type === 'audio' ? <Mic size={16} aria-hidden /> : <FileText size={16} aria-hidden />}
                {m.media.filename ?? (m.media.type === 'audio' ? 'Voice note' : m.media.type === 'video' ? 'Video' : 'Document')}
              </a>
            ))}
      {m.text && <div className="wa-text">{m.text}</div>}
      <div className="wa-meta">
        {time(m.at)}
        {m.direction === 'out' && m.status && ` · ${WA_STATUS_LABELS[m.status]}`}
      </div>
      {m.error && m.status === 'failed' && <div className="wa-error">{m.error}</div>}
    </div>
  );
}

function Composer({ t }: { t: WaThread }) {
  const [text, setText] = useState('');
  const reply = useWaReply();
  const shop = useWaSendShop();
  const toast = useToast();
  const until = t.window_until ? new Date(t.window_until) : null;
  const open = !!until && until.getTime() > Date.now();

  if (!open)
    return (
      <div className="wa-closed subtle">
        {t.window_until
          ? "It's been more than 24 hours since they last wrote, so WhatsApp only allows approved templates. Call them, or wait for them to message again."
          : "They haven't written to you, so WhatsApp only allows approved templates."}
      </div>
    );

  const hours = Math.max(1, Math.round((until!.getTime() - Date.now()) / 3_600_000));
  const send = () => {
    if (!text.trim() || reply.isPending) return;
    reply.mutate({ phone: t.phone, text }, { onSuccess: () => setText(''), onError: (e) => toast(e.message) });
  };
  return (
    <form
      className="wa-composer"
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
    >
      <textarea
        className="textarea"
        rows={2}
        placeholder="Write a reply"
        value={text}
        maxLength={4096}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send();
        }}
        aria-label="Reply"
      />
      <div className="wa-composer-foot">
        <span className="subtle">You can reply for {hours} more hour{hours === 1 ? '' : 's'}</span>
        {t.shop_on && (
          <button
            type="button"
            className="btn"
            disabled={shop.isPending}
            onClick={() => shop.mutate(t.phone, { onSuccess: () => toast('Menu sent'), onError: (e) => toast(e.message) })}
          >
            <ShoppingBag size={16} aria-hidden /> Send menu
          </button>
        )}
        <button className="btn btn-primary" disabled={!text.trim() || reply.isPending}>
          <Send size={16} aria-hidden /> Send
        </button>
      </div>
    </form>
  );
}
