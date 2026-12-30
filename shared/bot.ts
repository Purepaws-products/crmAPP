// The chat menu bot: answers WhatsApp, Instagram and Facebook messages with buttons, without Claude.

export const BOT_CHANNELS = ['whatsapp', 'instagram', 'facebook'] as const;
export type BotChannel = (typeof BOT_CHANNELS)[number];

export interface BotFaq {
  id: string;
  question: string; // the button (20 characters show on every app)
  answer: string;
  /** Words that bring this answer when typed, comma separated. */
  keywords: string;
}

export interface BotContent {
  /** The first message to someone new. {name} = first name, {link} = shop link. */
  welcome: string;
  /** When the team can take calls, India time. days: 0 = Sunday … 6 = Saturday. */
  hours: { days: number[]; start: string; end: string };
  /** Shown with the delivery charges. */
  delivery_note: string;
  /** Bulk, corporate and gifting orders. */
  bulk_text: string;
  faqs: BotFaq[];
  /** Pass messages the menu doesn't understand to the Claude assistant (when it is switched on). */
  claude_fallback: boolean;
}

export const DEFAULT_BOT_CONTENT: BotContent = {
  welcome:
    "Hi{name}! 👋 Welcome to Kochin Jerky Company.\n\nShop online: {link}\n\nHow can we help? Pick an option below, or just type your question.",
  hours: { days: [1, 2, 3, 4, 5, 6], start: '09:00', end: '17:00' },
  delivery_note: "We ship across India from Kochi. You'll get the tracking link here as soon as your order ships.",
  bulk_text:
    'We do bulk, corporate and gifting orders. Send us the products, quantities, delivery city and date you need, and our team will reply here with a quote.',
  faqs: [
    {
      id: 'shelf',
      question: 'How long it keeps',
      answer: 'Unopened packs keep for up to 6 months. Check the best-before date on the pack. Once opened, reseal it and finish within a few days.',
      keywords: 'shelf life, expiry, expire, best before, how long, how many days, fresh',
    },
    {
      id: 'storage',
      question: 'How to store it',
      answer: 'Keep it in a cool, dry place away from sunlight. No need to refrigerate unopened packs.',
      keywords: 'store, storage, fridge, refrigerate, room temperature',
    },
    {
      id: 'ready',
      question: 'Is it ready to eat?',
      answer: 'Yes! Our jerky is fully cooked and ready to eat straight from the pack.',
      keywords: 'ready to eat, cook, cooked, heat, raw',
    },
    {
      id: 'pay',
      question: 'How to pay',
      answer: 'Pay online by UPI or card when you place the order, on our website or with the "Pay now" link in this chat.',
      keywords: 'pay, payment, upi, card, gpay, phonepe, paytm, how to pay',
    },
    {
      id: 'cod',
      question: 'Cash on delivery?',
      answer: "Sorry, we don't offer cash on delivery. All orders are paid online by UPI or card before we ship.",
      keywords: 'cod, cash on delivery, cash, pay on delivery, pay later',
    },
    {
      id: 'howorder',
      question: 'How to order',
      answer: 'Tap Order here in the menu to order in this chat, or order on our website. You pay online and we ship across India.',
      keywords: 'how to order, place order, order online, buy',
    },
    {
      id: 'ship',
      question: 'When will it ship?',
      answer: "We ship paid orders from Kochi and send the tracking link here as soon as it's booked. Tap Track my order any time to see where it is.",
      keywords: 'when ship, dispatch, when will i get, how many days, delivery time',
    },
  ],
  claude_fallback: false,
};

export interface BotButton {
  id: string;
  title: string;
  description?: string;
}

/** One message from the bot, before it is shaped for WhatsApp, Instagram or Messenger. */
export interface BotMessage {
  text: string;
  /** Choices to tap (WhatsApp: up to 3 buttons, else a list; Instagram and Messenger: quick replies). */
  buttons?: BotButton[];
  /** A button that opens a web page. */
  link?: { title: string; url: string };
  /** WhatsApp only: the shop catalog with its "View catalog" button. */
  catalog?: boolean;
  /** With catalog: show only these SKUs. */
  products?: string[];
}

export interface BotStatus {
  content: BotContent;
  open_now: boolean;
  /** "Monday to Saturday, 9 am to 5 pm". */
  hours_text: string;
  contact_phone: string;
  contact_email: string;
}

export interface BotTryResult {
  messages: BotMessage[];
  /** Why the team should look, when the bot handed over. */
  handoff: string | null;
  /** The message went to the Claude assistant instead. */
  to_claude: boolean;
  /** Nothing was sent (for example while a case is open and the team is handling it). */
  silent: boolean;
}
