import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, NavLink, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Search, Send } from 'lucide-react';
import {
  useSocialChats,
  useSocialConnect,
  useSocialMarkRead,
  useSocialReply,
  useSocialSettings,
  useSocialStatus,
  useSocialThread,
  useSocialTry,
} from '../api.ts';
import { fmtRelative } from '../format.ts';
import { useToast } from '../components/Toast.tsx';
import { Switch } from '../components/Switch.tsx';
import { ChatMenuCard } from '../components/ChatMenuCard.tsx';
import {
  SOCIAL_CHANNEL_LABELS,
  SOCIAL_CHANNELS,
  SOCIAL_KIND_LABELS,
  SOCIAL_MAX_TEXT,
  type SocialChannel,
  type SocialConnectStep,
  type SocialMessage,
  type SocialSettings,
  type SocialStatus,
  type SocialThread,
  type SocialTry,
} from '../../shared/social.ts';

function SocialTabs() {
  const { data: s } = useSocialStatus();
  return (
    <div className="seg" role="tablist" aria-label="Instagram and Facebook">
      <NavLink end to="/social" className="seg-link" role="tab">
        Inbox{s?.counts.unread ? <span className="wa-unread num">{s.counts.unread}</span> : null}
      </NavLink>
      <NavLink to="/social/settings" className="seg-link" role="tab">
        Settings
      </NavLink>
    </div>
  );
}

const time = (iso: string) => new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
const shortWhen = (iso: string) => (new Date(iso).toDateString() === new Date().toDateString() ? time(iso) : fmtRelative(iso));
const dayLabel = (iso: string) => {
  const d = new Date(iso);
  if (d.toDateString() === new Date().toDateString()) return 'Today';
  if (d.toDateString() === new Date(Date.now() - 86_400_000).toDateString()) return 'Yesterday';
  return new Intl.DateTimeFormat('en-IN', { weekday: 'short', day: 'numeric', month: 'short' }).format(d);
};

function Header({ sub }: { sub: string }) {
  return (
    <div className="page-header">
      <div>
        <h1>Instagram &amp; Facebook</h1>
        <p className="muted page-sub">{sub}</p>
      </div>
      <SocialTabs />
    </div>
  );
}

// ---------- inbox ----------

export function SocialInbox() {
  const [params, setParams] = useSearchParams();
  const channel = params.get('channel') as SocialChannel | null;
  const user = params.get('chat');
  const [search, setSearch] = useState('');
  const { data: s } = useSocialStatus();
  const { data: chats, isLoading } = useSocialChats(search);
  const open = (c: SocialChannel | null, u: string | null) => setParams(c && u ? { channel: c, chat: u } : {}, { replace: !!user });
  const notConnected = s && (!s.connected_at || !s.last_webhook_at);

  return (
    <>
      <Header sub="Direct messages, answered with the shop link first and then the reply assistant" />
      {notConnected && (
        <div className="store-sync">
          <span>
            <strong>Instagram and Facebook messages aren't coming in yet.</strong>{' '}
            <span className="muted">
              <Link to="/social/settings">Finish setting up</Link>
            </span>
          </span>
        </div>
      )}
      <div className={`card wa-inbox${user ? ' has-chat' : ''}`}>
        <aside className="wa-list">
          <label className="wa-search">
            <Search size={16} aria-hidden />
            <input className="input" placeholder="Search" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search conversations" />
          </label>
          {isLoading && <p className="subtle wa-list-empty">Loading…</p>}
          {chats?.length === 0 && <p className="subtle wa-list-empty">{search ? 'No conversations match.' : 'No messages yet.'}</p>}
          <ul>
            {chats?.map((c) => {
              const active = c.channel === channel && c.user_id === user;
              return (
                <li key={`${c.channel}:${c.user_id}`}>
                  <button className={`wa-chat${active ? ' active' : ''}${c.unread ? ' unread' : ''}`} onClick={() => open(c.channel, c.user_id)}>
                    <span className="wa-chat-top">
                      <span className="wa-chat-name">
                        {c.name}
                        <span className="social-badge">{SOCIAL_CHANNEL_LABELS[c.channel]}</span>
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
              );
            })}
          </ul>
        </aside>
        <section className="wa-thread-pane">
          {channel && user ? <Thread channel={channel} userId={user} onBack={() => open(null, null)} /> : <div className="wa-placeholder subtle">Pick a conversation</div>}
        </section>
      </div>
    </>
  );
}

function Thread({ channel, userId, onBack }: { channel: SocialChannel; userId: string; onBack: () => void }) {
  const { data: t, isError } = useSocialThread(channel, userId);
  const markRead = useSocialMarkRead();
  const endRef = useRef<HTMLDivElement>(null);
  const lastId = t?.messages.at(-1)?.id;
  const seen = useRef<number | null>(null);

  useEffect(() => {
    if (!t || lastId == null || seen.current === lastId) return;
    seen.current = lastId;
    markRead.mutate({ channel, userId });
    endRef.current?.scrollIntoView({ block: 'end' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastId, channel, userId]);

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
          <div className="subtle">
            {SOCIAL_CHANNEL_LABELS[t.channel]}
            {t.username ? ` · @${t.username}` : ''}
          </div>
        </div>
        {t.channel === 'instagram' && t.username && (
          <a className="btn btn-sm" href={`https://instagram.com/${t.username}`} target="_blank" rel="noreferrer">
            Profile
          </a>
        )}
      </header>
      <div className="wa-messages">
        {t.messages.map((m) => {
          const day = dayLabel(m.at);
          const showDay = day !== lastDay;
          lastDay = day;
          return (
            <div key={m.id}>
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

const ATTACHMENT: Record<string, string> = {
  image: 'Photo',
  video: 'Video',
  audio: 'Voice note',
  file: 'File',
  share: 'Shared post',
  ig_reel: 'Reel',
  reel: 'Reel',
  story_mention: 'Mentioned you in their story',
  story_reply: 'Replied to your story',
  unsupported: 'A message type the app can’t show: open it in the Instagram or Messenger app',
};
const STATUS: Record<SocialMessage['status'], string> = { received: '', queued: 'Sending', sent: 'Sent', failed: 'Not sent' };

function Bubble({ m }: { m: SocialMessage }) {
  const label = SOCIAL_KIND_LABELS[m.kind];
  return (
    <div className={`wa-bubble ${m.direction}`}>
      {label && <div className="wa-bubble-label">{label}</div>}
      {m.attachment &&
        (m.attachment === 'image' && m.attachment_url ? (
          <a href={m.attachment_url} target="_blank" rel="noreferrer">
            <img className="wa-img" src={m.attachment_url} alt="Photo from the customer" loading="lazy" referrerPolicy="no-referrer" />
          </a>
        ) : m.attachment_url ? (
          <a className="wa-file" href={m.attachment_url} target="_blank" rel="noreferrer">
            {ATTACHMENT[m.attachment] ?? m.attachment}
          </a>
        ) : (
          <div className="wa-text subtle">{ATTACHMENT[m.attachment] ?? m.attachment}</div>
        ))}
      {m.text && <div className="wa-text">{m.text}</div>}
      <div className="wa-meta">
        {time(m.at)}
        {m.direction === 'out' && STATUS[m.status] && ` · ${STATUS[m.status]}`}
      </div>
      {m.error && m.status === 'failed' && <div className="wa-error">{m.error}</div>}
    </div>
  );
}

function Composer({ t }: { t: SocialThread }) {
  const [text, setText] = useState('');
  const reply = useSocialReply();
  const toast = useToast();
  const until = t.window_until ? new Date(t.window_until) : null;
  if (!until || until.getTime() <= Date.now())
    return (
      <div className="wa-closed subtle">
        It's been more than 24 hours since they last wrote, so {SOCIAL_CHANNEL_LABELS[t.channel]} doesn't allow a reply from here. Reply in the{' '}
        {t.channel === 'instagram' ? 'Instagram' : 'Meta Business Suite'} app, or wait for them to write again.
      </div>
    );
  const hours = Math.max(1, Math.round((until.getTime() - Date.now()) / 3_600_000));
  const send = () => {
    if (!text.trim() || reply.isPending) return;
    reply.mutate(
      { channel: t.channel, userId: t.user_id, text },
      {
        onSuccess: (th) => {
          setText('');
          const last = th.messages.at(-1);
          if (last?.status === 'failed') toast(last.error ?? 'Not sent');
        },
        onError: (e) => toast(e.message),
      },
    );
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
        maxLength={SOCIAL_MAX_TEXT[t.channel]}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send();
        }}
        aria-label="Reply"
      />
      <div className="wa-composer-foot">
        <span className="subtle">
          You can reply for {hours} more hour{hours === 1 ? '' : 's'}. The assistant stays out of this chat for 2 hours after you reply.
        </span>
        <button className="btn btn-primary" disabled={!text.trim() || reply.isPending}>
          <Send size={16} aria-hidden /> Send
        </button>
      </div>
    </form>
  );
}

// ---------- settings ----------

export function SocialSettingsPage() {
  const { data: s, isLoading } = useSocialStatus();
  return (
    <>
      <Header sub="Automatic replies to Instagram and Facebook Messenger direct messages" />
      {isLoading || !s ? (
        <div className="loading">Loading…</div>
      ) : (
        <>
          <Setup s={s} />
          <Replies s={s} />
          <ChatMenuCard channel="instagram" />
          <Log s={s} />
        </>
      )}
    </>
  );
}

function Setup({ s }: { s: SocialStatus }) {
  const connect = useSocialConnect();
  const toast = useToast();
  const ready = !!s.page_id && s.missing.length === 0;
  return (
    <section className="card wa-card">
      <div className="card-header">
        <h2>Connection</h2>
      </div>
      <ol className="wa-steps card-body">
        <li className={s.page_id ? 'done' : ''}>
          <strong>The page and Instagram account.</strong>{' '}
          {s.page_id ? (
            <>
              Facebook page <strong>{s.page_name}</strong>
              {s.instagram_name ? (
                <>
                  {' '}
                  and Instagram <strong>@{s.instagram_name}</strong>
                </>
              ) : (
                ' (no Instagram account linked to it)'
              )}
              , as chosen in <Link to="/content">Content</Link>.
            </>
          ) : (
            <>
              Choose the Facebook page in <Link to="/content">Content</Link> settings first.
            </>
          )}
        </li>
        <li className={s.missing.length === 0 ? 'done' : ''}>
          <strong>Permissions.</strong> The Meta token needs pages_messaging, pages_manage_metadata and instagram_manage_messages, and the CRM app needs Advanced
          Access to them (Meta's app review) to receive messages from customers. In the Instagram app, turn on Settings → Messages and story replies → Connected
          tools → Allow access to messages.
          {s.missing.length > 0 && <span className="wa-error"> Missing on the server: {s.missing.join(', ')}.</span>}
        </li>
        <li className={s.connected_at ? 'done' : ''}>
          <strong>Send messages to the CRM.</strong>{' '}
          <button
            className="btn btn-sm wa-step-btn"
            disabled={!ready || connect.isPending}
            onClick={() =>
              connect.mutate(undefined, {
                onSuccess: (st) => toast(st.connect?.steps.every((x) => x.ok) ? 'Connected with Meta' : 'Meta refused a step: see below'),
                onError: (e) => toast(e.message),
              })
            }
          >
            {connect.isPending ? 'Connecting…' : s.connected_at ? 'Connect again' : 'Connect'}
          </button>
          {!ready && <span className="subtle"> {!s.page_id ? 'Choose the Facebook page in Content first.' : `Missing on the server: ${s.missing.join(', ')}.`}</span>}
          {connect.error && <div className="wa-error">{connect.error.message}</div>}
          <ConnectSteps s={s} />
        </li>
        <li className={s.last_webhook_at ? 'done' : ''}>
          <strong>First message received.</strong>{' '}
          {s.last_webhook_at ? `Last one ${fmtRelative(s.last_webhook_at)}.` : 'Send a DM to the page or Instagram account from another account to check.'}
        </li>
      </ol>
      {s.blocked && <p className="subtle wa-foot">{s.blocked}</p>}
    </section>
  );
}

function Replies({ s }: { s: SocialStatus }) {
  const save = useSocialSettings();
  const toast = useToast();
  const set = (patch: Partial<SocialSettings>, msg: string) => save.mutate(patch, { onSuccess: () => toast(msg), onError: (e) => toast(e.message) });
  const row = (key: 'welcome_on' | 'bot_on' | 'ai_on', label: string, description: string, extra?: ReactNode) => (
    <li>
      <div className="wa-auto-text">
        <div className="wa-auto-label">{label}</div>
        <div className="subtle">{description}</div>
        {extra}
      </div>
      <Switch on={s.settings[key]} label={label} disabled={save.isPending} onChange={(on) => set({ [key]: on }, `${label} ${on ? 'on' : 'off'}`)} />
    </li>
  );
  return (
    <section className="card wa-card">
      <div className="card-header">
        <h2>Automatic replies</h2>
      </div>
      <ul className="wa-autos">
        {SOCIAL_CHANNELS.map((c) => (
          <li key={c}>
            <div className="wa-auto-text">
              <div className="wa-auto-label">{SOCIAL_CHANNEL_LABELS[c]}</div>
              <div className="subtle">Answer direct messages on {SOCIAL_CHANNEL_LABELS[c]}. When off, its messages still show in the inbox.</div>
            </div>
            <Switch
              on={s.settings[`${c}_on`]}
              label={SOCIAL_CHANNEL_LABELS[c]}
              disabled={save.isPending}
              onChange={(on) => set({ [`${c}_on`]: on }, `${SOCIAL_CHANNEL_LABELS[c]} replies ${on ? 'on' : 'off'}`)}
            />
          </li>
        ))}
        {row(
          'bot_on',
          'Chat menu',
          'Answers with buttons, without Claude: the welcome with the shop link, products and prices, order tracking (order number plus the last 4 digits of the phone), delivery charges, product questions, problems and bulk orders. Set it up under Chat menu below.',
        )}
        {row(
          'welcome_on',
          'Shop link first',
          'The shop link below is used by the chat menu too. With the menu off, this sends the welcome with the shop link to someone new (or back after 30 days).',
          <WelcomeFields s={s} />,
        )}
        {row(
          'ai_on',
          'Reply assistant (Claude)',
          'Optional, uses the Claude API. With the chat menu on, it only answers messages the menu doesn’t understand, when “Pass to Claude” is ticked under Chat menu. With the menu off, it answers every question.',
          <>
            {!s.ai_ready && <div className="wa-error">Needs a Claude API key (ANTHROPIC_API_KEY) on the server.</div>}
            <div className="subtle">
              To talk to a person: <strong>{s.contact.email}</strong> or <strong>{s.contact.phone}</strong>. Change these, and the team notes, in{' '}
              <Link to="/whatsapp/settings">WhatsApp settings</Link>.
            </div>
            <TryIt />
          </>,
        )}
      </ul>
    </section>
  );
}

function WelcomeFields({ s }: { s: SocialStatus }) {
  const save = useSocialSettings();
  const toast = useToast();
  const [edit, setEdit] = useState<{ shop_url?: string; welcome_text?: string }>({});
  const commit = (key: 'shop_url' | 'welcome_text') => {
    const v = edit[key];
    if (v == null || v === s.settings[key]) return setEdit({});
    save.mutate({ [key]: v }, { onSuccess: () => toast('Saved'), onError: (e) => toast(e.message), onSettled: () => setEdit({}) });
  };
  return (
    <>
      <label className="wa-setting subtle">
        Shop link
        <input
          className="input"
          type="url"
          placeholder="https://"
          value={edit.shop_url ?? s.settings.shop_url}
          onChange={(e) => setEdit({ ...edit, shop_url: e.target.value })}
          onBlur={() => commit('shop_url')}
        />
      </label>
      {!s.settings.shop_url && <div className="wa-error">Add the shop link: the welcome isn't sent without it.</div>}
      <label className="wa-setting wa-notes subtle">
        Welcome message. {'{name}'} becomes their first name and {'{link}'} the shop link (tagged so website orders from DMs show in Analytics).
        <textarea
          className="input"
          rows={5}
          maxLength={900}
          value={edit.welcome_text ?? s.settings.welcome_text}
          onChange={(e) => setEdit({ ...edit, welcome_text: e.target.value })}
          onBlur={() => commit('welcome_text')}
        />
      </label>
    </>
  );
}

const ACTION_TEXT: Record<SocialTry['action'], string> = {
  reply: 'Replies',
  handoff: 'Passes to the team, with the email and phone',
  contact: 'Gives the email and phone',
  none: 'Sends nothing more (the welcome is enough)',
};

function TryIt() {
  const ask = useSocialTry();
  const [message, setMessage] = useState('');
  const [channel, setChannel] = useState<SocialChannel>('instagram');
  return (
    <div className="wa-try">
      <div className="wa-auto-label">Try it</div>
      <div className="subtle">Write as a customer would, after they've had the welcome. Nothing is sent.</div>
      <textarea className="input" rows={2} maxLength={1000} placeholder="Is the beef jerky spicy? How much is delivery to Bangalore?" value={message} onChange={(e) => setMessage(e.target.value)} />
      <div className="wa-try-row">
        <select className="input" value={channel} onChange={(e) => setChannel(e.target.value as SocialChannel)} aria-label="Channel">
          {SOCIAL_CHANNELS.map((c) => (
            <option key={c} value={c}>
              {SOCIAL_CHANNEL_LABELS[c]}
            </option>
          ))}
        </select>
        <button className="btn" disabled={ask.isPending || !message.trim()} onClick={() => ask.mutate({ message, channel })}>
          {ask.isPending ? 'Thinking…' : 'Ask'}
        </button>
      </div>
      {ask.error && <div className="wa-error">{ask.error.message}</div>}
      {ask.data && (
        <div className="wa-try-answer">
          <div className="subtle">
            {ACTION_TEXT[ask.data.action]}
            {ask.data.handoff_reason ? ` · ${ask.data.handoff_reason}` : ''}
          </div>
          {ask.data.reply && <div className="wa-try-bubble">{ask.data.reply}</div>}
        </div>
      )}
    </div>
  );
}

const OUTCOME: Record<string, string> = { replied: 'Replied', handoff: 'To the team', none: 'No reply needed', error: 'Couldn’t answer', capped: 'Stopped (long chat)' };

function Log({ s }: { s: SocialStatus }) {
  if (!s.log.length) return null;
  return (
    <section className="card wa-card">
      <div className="card-header">
        <h2>Latest answers</h2>
      </div>
      <ul className="wa-autos">
        {s.log.map((r, i) => (
          <li key={i}>
            <div className="wa-auto-text">
              <div className="wa-auto-label">
                <Link to={`/social?channel=${r.channel}&chat=${encodeURIComponent(r.user_id)}`}>{r.name}</Link>
                <span className="social-badge">{SOCIAL_CHANNEL_LABELS[r.channel]}</span>
              </div>
              <div className="subtle">
                {OUTCOME[r.outcome] ?? r.outcome} · {fmtRelative(r.created_at)}
                {r.reason ? ` · ${r.reason}` : ''}
              </div>
              {r.reply && <div className="wa-try-bubble">{r.reply}</div>}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

const STEP_LABEL: Record<SocialConnectStep['key'], string> = {
  page_webhook: 'Facebook messages sent to the CRM',
  instagram_webhook: 'Instagram messages sent to the CRM',
  page_link: 'Page linked to the CRM app',
};

/** What happened the last time Connect was pressed, step by step, with Meta's reason for any refusal. */
function ConnectSteps({ s }: { s: SocialStatus }) {
  if (!s.connect) return null;
  return (
    <ul className="social-steps">
      {s.connect.steps.map((x) => (
        <li key={x.key}>
          <span className={x.ok ? 'social-ok' : 'social-bad'}>{x.ok ? '✓' : '✕'}</span> {STEP_LABEL[x.key]}
          {!x.ok && (
            <>
              <div className="wa-error">Meta said: {x.error}</div>
              {x.hint && <div className="subtle">{x.hint}</div>}
            </>
          )}
        </li>
      ))}
      <li className="subtle">Checked {fmtRelative(s.connect.at)}</li>
    </ul>
  );
}
