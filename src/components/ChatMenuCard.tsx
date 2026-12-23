import { useEffect, useMemo, useState } from 'react';
import { Plus, RotateCcw, Send, Trash2 } from 'lucide-react';
import { useBot, useBotSave, useBotTry } from '../api.ts';
import { useToast } from './Toast.tsx';
import { BOT_CHANNELS, type BotChannel, type BotContent, type BotFaq, type BotMessage } from '../../shared/bot.ts';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const CHANNEL_LABEL: Record<BotChannel, string> = { whatsapp: 'WhatsApp', instagram: 'Instagram', facebook: 'Facebook' };

/** The chat menu's words, the team's hours and the product questions, shared by WhatsApp, Instagram and Facebook. */
export function ChatMenuCard({ channel }: { channel: BotChannel }) {
  const { data: s } = useBot();
  const save = useBotSave();
  const toast = useToast();
  const [draft, setDraft] = useState<BotContent | null>(null);
  useEffect(() => {
    if (s && !draft) setDraft(s.content);
  }, [s, draft]);
  if (!s || !draft) return null;
  const dirty = JSON.stringify(draft) !== JSON.stringify(s.content);
  const set = (patch: Partial<BotContent>) => setDraft({ ...draft, ...patch });
  const setFaq = (i: number, patch: Partial<BotFaq>) => set({ faqs: draft.faqs.map((f, j) => (j === i ? { ...f, ...patch } : f)) });

  return (
    <section className="card wa-card">
      <div className="card-header">
        <h2>Chat menu</h2>
      </div>
      <div className="card-body bot-card">
        <p className="subtle">
          Answers WhatsApp, Instagram and Facebook messages with buttons, without Claude: products and prices, order tracking, delivery charges, your product
          questions, problems with an order (collected in the chat and marked “Needs you”) and bulk orders. These settings are shared by all three.
        </p>

        <label className="wa-setting wa-notes subtle">
          Welcome message for someone new. {'{name}'} becomes their first name and {'{link}'} the shop link.
          <textarea className="input" rows={4} maxLength={900} value={draft.welcome} onChange={(e) => set({ welcome: e.target.value })} />
        </label>

        <div className="bot-hours">
          <div className="wa-auto-label">When the team takes calls (India time)</div>
          <div className="subtle">
            Only then does the menu offer the call option ({s.contact_phone}), and only under “Something else”. Out of hours customers leave a message here
            or email {s.contact_email}. Now: {s.open_now ? 'open' : 'closed'}.
          </div>
          <div className="bot-days">
            {DAYS.map((d, i) => (
              <label key={d} className="bot-day">
                <input
                  type="checkbox"
                  checked={draft.hours.days.includes(i)}
                  onChange={(e) =>
                    set({ hours: { ...draft.hours, days: e.target.checked ? [...draft.hours.days, i].sort() : draft.hours.days.filter((x) => x !== i) } })
                  }
                />
                {d}
              </label>
            ))}
            <input className="input input-time" type="time" value={draft.hours.start} onChange={(e) => set({ hours: { ...draft.hours, start: e.target.value } })} aria-label="From" />
            <span className="subtle">to</span>
            <input className="input input-time" type="time" value={draft.hours.end} onChange={(e) => set({ hours: { ...draft.hours, end: e.target.value } })} aria-label="Until" />
          </div>
        </div>

        <label className="wa-setting wa-notes subtle">
          Shown with the delivery charges (the charges come from the website)
          <textarea className="input" rows={2} maxLength={900} value={draft.delivery_note} onChange={(e) => set({ delivery_note: e.target.value })} />
        </label>
        <label className="wa-setting wa-notes subtle">
          Bulk and gifting: what the customer is asked to send
          <textarea className="input" rows={2} maxLength={900} value={draft.bulk_text} onChange={(e) => set({ bulk_text: e.target.value })} />
        </label>

        <div className="bot-faqs">
          <div className="wa-auto-label">Product questions</div>
          <div className="subtle">Each is a button (20 characters at most). Typed messages containing a keyword get the answer too.</div>
          {draft.faqs.map((f, i) => (
            <div key={f.id} className="bot-faq">
              <input className="input" maxLength={20} placeholder="Question (button)" value={f.question} onChange={(e) => setFaq(i, { question: e.target.value })} />
              <textarea className="input" rows={2} maxLength={900} placeholder="Answer" value={f.answer} onChange={(e) => setFaq(i, { answer: e.target.value })} />
              <input className="input" placeholder="Keywords, comma separated" value={f.keywords} onChange={(e) => setFaq(i, { keywords: e.target.value })} />
              <button className="icon-btn" onClick={() => set({ faqs: draft.faqs.filter((_, j) => j !== i) })} aria-label={`Remove ${f.question}`}>
                <Trash2 size={16} aria-hidden />
              </button>
            </div>
          ))}
          {draft.faqs.length < 9 && (
            <button className="btn btn-sm" onClick={() => set({ faqs: [...draft.faqs, { id: Math.random().toString(36).slice(2, 8), question: '', answer: '', keywords: '' }] })}>
              <Plus size={16} aria-hidden /> Add a question
            </button>
          )}
        </div>

        <label className="bot-check subtle">
          <input type="checkbox" checked={draft.claude_fallback} onChange={(e) => set({ claude_fallback: e.target.checked })} />
          Pass messages the menu doesn’t understand to the Claude reply assistant (only when that is switched on; uses the Claude API)
        </label>

        <div className="bot-save">
          <button
            className="btn btn-primary"
            disabled={!dirty || save.isPending}
            onClick={() => save.mutate(draft, { onSuccess: (n) => (setDraft(n.content), toast('Chat menu saved')), onError: (e) => toast(e.message) })}
          >
            {save.isPending ? 'Saving…' : 'Save'}
          </button>
          {dirty && (
            <button className="btn" onClick={() => setDraft(s.content)}>
              Undo changes
            </button>
          )}
        </div>

        <TryMenu initial={channel} />
      </div>
    </section>
  );
}

interface Line {
  from: 'you' | 'bot';
  text: string;
  m?: BotMessage;
  note?: string;
}

/** A test chat with the menu. Nothing is sent to anyone. */
function TryMenu({ initial }: { initial: BotChannel }) {
  const run = useBotTry();
  const [channel, setChannel] = useState<BotChannel>(initial);
  const [phone, setPhone] = useState('');
  const [text, setText] = useState('');
  const [lines, setLines] = useState<Line[]>([]);
  const key = useMemo(() => `try-${Math.random().toString(36).slice(2, 10)}`, []);
  const [fresh, setFresh] = useState(true);

  const send = (input: { text?: string; payload?: string; label: string }) => {
    setLines((l) => [...l, { from: 'you', text: input.label }]);
    run.mutate(
      { key, channel, text: input.text ?? null, payload: input.payload ?? null, phone: phone.trim() || null, reset: fresh },
      {
        onSuccess: (r) => {
          setFresh(false);
          const notes = [r.handoff ? `Marked “Needs you”: ${r.handoff}` : null, r.to_claude ? 'Passed to the Claude assistant' : null, r.silent && !r.to_claude ? 'No reply (left to the team)' : null].filter(
            Boolean,
          ) as string[];
          setLines((l) => [...l, ...r.messages.map((m): Line => ({ from: 'bot', text: m.text, m })), ...notes.map((n): Line => ({ from: 'bot', text: '', note: n }))]);
        },
        onError: (e) => setLines((l) => [...l, { from: 'bot', text: '', note: e.message }]),
      },
    );
  };
  const reset = () => {
    setLines([]);
    setFresh(true);
  };

  return (
    <div className="wa-try bot-try">
      <div className="wa-auto-label">Try it</div>
      <div className="subtle">Chat with the menu as a customer would and tap its buttons. Nothing is sent. On WhatsApp, add a customer’s number to see their orders.</div>
      <div className="wa-try-row">
        <select
          className="input"
          value={channel}
          onChange={(e) => {
            setChannel(e.target.value as BotChannel);
            reset();
          }}
          aria-label="Channel"
        >
          {BOT_CHANNELS.map((c) => (
            <option key={c} value={c}>
              {CHANNEL_LABEL[c]}
            </option>
          ))}
        </select>
        {channel === 'whatsapp' && <input className="input" type="tel" placeholder="Customer’s number (optional)" value={phone} onChange={(e) => setPhone(e.target.value)} />}
        <button className="btn" onClick={reset} aria-label="Start again">
          <RotateCcw size={16} aria-hidden /> Start again
        </button>
      </div>
      <div className="bot-chat">
        {lines.length === 0 && <div className="subtle">Say hi to start.</div>}
        {lines.map((l, i) =>
          l.note ? (
            <div key={i} className="subtle bot-note">
              {l.note}
            </div>
          ) : (
            <div key={i} className={`wa-bubble ${l.from === 'you' ? 'in' : 'out'}`}>
              {l.m?.catalog && <div className="wa-bubble-label">With the View catalog button</div>}
              <div className="wa-text">{l.text}</div>
              {l.m?.link && (
                <a className="bot-link" href={l.m.link.url} target="_blank" rel="noreferrer">
                  {l.m.link.title}
                </a>
              )}
              {l.m?.buttons && (
                <div className="bot-buttons">
                  {l.m.buttons.map((b) => (
                    <button key={b.id} className="btn btn-sm" disabled={run.isPending} onClick={() => send({ payload: b.id, label: b.title })}>
                      {b.title}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ),
        )}
      </div>
      <form
        className="wa-try-row"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) send({ text, label: text });
          setText('');
        }}
      >
        <input className="input" placeholder="Type as a customer: hi, where is my order, delivery charges…" value={text} onChange={(e) => setText(e.target.value)} />
        <button className="btn" disabled={run.isPending || !text.trim()}>
          <Send size={16} aria-hidden /> Send
        </button>
      </form>
    </div>
  );
}
