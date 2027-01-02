// WhatsApp messaging: automations, the message templates they use, and API shapes.
// Business-initiated WhatsApp messages must use a template approved by Meta. The texts below are what
// to submit in the WhatsApp partner's dashboard; the {{n}} variables are filled in by the app.

export const WA_AUTOMATIONS = ['order_updates', 'payment_reminder', 'lead_followup', 'reorder_reminder', 'payment_failed', 'cart_reminder', 'menu_bot', 'tracking_reply', 'ai_reply'] as const;
export type WaAutomation = (typeof WA_AUTOMATIONS)[number];

export type WaCategory = 'utility' | 'marketing';

export interface WaTemplateSpec {
  name: string;
  category: WaCategory;
  purpose: string;
  body: string;
  /** Sample values for each {{n}}, needed when submitting the template. */
  sample: string[];
  /** A "Stop promotions" quick-reply button (marketing templates). */
  stop_button?: boolean;
  /** An image above the text (sent with each message; a sample is uploaded when submitting). */
  header?: 'image';
}

export const WA_TEMPLATES: WaTemplateSpec[] = [
  {
    name: 'kj_order_confirmed',
    category: 'utility',
    purpose: 'Order confirmed',
    body: "Hi {{1}}, thanks for your order {{2}} with Kochin Jerky Company. Your order: {{3}}. Total {{4}}. We'll message you here when it ships.",
    sample: ['Asha', '#4821', '2× Original Smoked Beef Jerky', '₹600'],
  },
  {
    name: 'kj_order_packing',
    category: 'utility',
    purpose: 'Order being packed',
    body: "Hi {{1}}, thank you for your order {{2}} with Kochin Jerky Company. We've received it and our team is packing it now: {{3}}.\n\nWe'll send you the tracking details as soon as it ships. Reply here if you need anything.",
    sample: ['Asha', '#4821', '2× Original Smoked Beef Jerky'],
  },
  {
    name: 'kj_order_shipped',
    category: 'utility',
    purpose: 'Order shipped',
    body: 'Hi {{1}}, your order {{2}} is on its way with {{3}}.\n\nTracking number:\n{{4}}\n\nTrack it here: {{5}}\n\nThank you for ordering from Kochin Jerky Company.',
    sample: ['Asha', '#4821', 'Delhivery', '1234567890', 'https://www.delhivery.com/track/package/1234567890'],
  },
  {
    name: 'kj_out_for_delivery',
    category: 'utility',
    purpose: 'Out for delivery',
    body: 'Hi {{1}}, your Kochin Jerky order {{2}} is out for delivery today. Please keep your phone close for the courier.',
    sample: ['Asha', '#4821'],
  },
  {
    name: 'kj_order_delivered',
    category: 'utility',
    purpose: 'Order delivered',
    body: "Hi {{1}}, your order {{2}} has been delivered. If anything isn't right, reply to this message and we'll sort it out.",
    sample: ['Asha', '#4821'],
  },
  {
    name: 'kj_ndr_alert',
    category: 'utility',
    purpose: 'Delivery failed',
    body: "Hi {{1}}, the courier couldn't deliver your order {{2}} ({{3}}). Reply to this message with a good time or a corrected address and we'll arrange another attempt.",
    sample: ['Asha', '#4821', 'Delhivery'],
  },
  {
    name: 'kj_payment_reminder',
    category: 'utility',
    purpose: 'Payment reminder',
    body: "Hi {{1}}, your order {{2}} for {{3}} is still waiting for payment. Reply to this message if you need help completing it, and we'll ship as soon as it's paid.",
    sample: ['Asha', '#4821', '₹600'],
  },
  {
    name: 'kj_payment_failed',
    category: 'utility',
    purpose: 'Failed payment follow-up',
    body: "Hi {{1}}, the payment for your order {{2}} of {{3}} didn't go through, so we haven't shipped it. Reply here if you'd like help, or order again on our website.",
    sample: ['Asha', '#4821', '₹600'],
  },
  {
    name: 'kj_cart_reminder',
    category: 'marketing',
    purpose: 'Unfinished checkout reminder',
    body: "Hi {{1}}, you started an order at Kochin Jerky Company and didn't finish it. You can complete it at kochinjerkycompany.com/checkout whenever you like. Reply STOP to get no more reminders.",
    sample: ['Asha'],
  },
  {
    name: 'kj_lead_followup',
    category: 'utility',
    purpose: 'New lead follow-up',
    body: "Hi {{1}}, thanks for getting in touch with Kochin Jerky Company. Reply here with any questions about our jerky, bulk orders or gifting and we'll get back to you.",
    sample: ['Asha'],
  },
  {
    name: 'kj_reorder_reminder',
    category: 'marketing',
    purpose: 'Reorder reminder',
    body: "Hi {{1}}, it's been a while since your last Kochin Jerky order. Restock your favourites at kochinjerkycompany.com/store, or reply here to order on WhatsApp.",
    sample: ['Asha'],
    stop_button: true,
  },
  {
    name: 'kj_post_image',
    category: 'marketing',
    purpose: 'Content studio post (image + text)',
    body: 'Hi {{1}}, {{2}}\n\nOrder at kochinjerkycompany.com/store or reply here to order on WhatsApp.',
    sample: ['Asha', 'Flaming Hot Beef is back in stock: smoky beef, a serious chilli kick and 24 g protein a serving.'],
    stop_button: true,
    header: 'image',
  },
  {
    name: 'kj_ads_weekly_report',
    category: 'utility',
    purpose: 'Weekly ads report (to the owner)',
    body: 'Kochin Jerky ads, {{1}}: spent {{2}}, {{3}} store orders, {{4}} per order (goal {{5}}).\n\nBest ad: {{6}}\nWorst ad: {{7}}\n\nTo do: {{8}}\n\nSent by your Kochin Jerky CRM.',
    sample: ['1 Dec – 7 Dec', '₹3,500', '9', '₹389', '₹40', 'Kochikaar video (₹35/order)', 'Founder story (₹900 spent)', 'Pause "Founder story": ₹900 spent with no orders.'],
  },
  {
    name: 'kj_morning_summary',
    category: 'utility',
    purpose: 'Morning summary (to the owner)',
    body: 'Good morning! Your Kochin Jerky summary.\n\nYesterday: {{1}}\nTo pack: {{2}}\nShipped without an AWB: {{3}}\nAd money: {{4}}\nRaw materials: {{5}}\nNeeds a look: {{6}}\n\nSent by your Kochin Jerky CRM.',
    sample: ['3 orders, ₹1,450', '4 orders, 9 packs (5 Flaming Hot, 4 Original)', 'none', 'Meta ₹1,200 left, about 6 days: add funds', 'Pouches (4 days left)', '1 error in the Error log'],
  },
  {
    name: 'kj_invoice_reminder',
    category: 'utility',
    purpose: 'Unpaid invoice reminder (to shops)',
    body: 'Hi {{1}}, a reminder from Kochin Jerky Company: invoice {{2}} for {{3}} was due on {{4}}. Please arrange the payment, or reply here if it is already paid. Thank you!',
    sample: ['Fresh Mart', 'KJ-2026-014', '₹4,800', '15 Dec 2026'],
  },
  {
    name: 'kj_ads_alert',
    category: 'utility',
    purpose: 'Ad overspend alert (to the owner)',
    body: 'Ad alert for Kochin Jerky: "{{1}}". {{2}} Consider pausing it in Ads Manager. Details: {{3}}. Sent by your Kochin Jerky CRM.',
    sample: ['Kochikaar video', '₹400 spent in the last 14 days with no store orders.', 'https://crm.example.com/marketing'],
  },
];

/** Order events and the template each one sends. */
export const ORDER_EVENT_TEMPLATES: Record<string, string> = {
  order_confirmed: 'kj_order_confirmed',
  order_packing: 'kj_order_packing',
  order_shipped: 'kj_order_shipped',
  out_for_delivery: 'kj_out_for_delivery',
  order_delivered: 'kj_order_delivered',
  ndr_alert: 'kj_ndr_alert',
};

export const WA_AUTOMATION_INFO: Record<WaAutomation, { label: string; description: string; templates: string[] }> = {
  menu_bot: {
    label: 'Chat menu',
    description:
      'Answers customer messages with buttons, without Claude: products and prices, order tracking, delivery charges, product questions, problems with an order and bulk orders. Problems are collected in the chat and marked “Needs you”. The team’s phone is offered last, only in working hours',
    templates: [],
  },
  order_updates: {
    label: 'Order updates',
    description: 'Confirmed, being packed, shipped with tracking, out for delivery, delivered, and failed delivery. Parcel updates only go once the order has an AWB',
    templates: ['kj_order_confirmed', 'kj_order_packing', 'kj_order_shipped', 'kj_out_for_delivery', 'kj_order_delivered', 'kj_ndr_alert'],
  },
  payment_reminder: {
    label: 'Payment reminders',
    description: 'Once per order, when a new order is still waiting for payment',
    templates: ['kj_payment_reminder'],
  },
  payment_failed: {
    label: 'Failed payments',
    description: 'Once, when a website payment fails and the buyer hasn’t ordered again: from 30 minutes to 3 days after, between 9 am and 9 pm',
    templates: ['kj_payment_failed'],
  },
  cart_reminder: {
    label: 'Unfinished checkouts',
    description: 'Once, to buyers who ticked the reminder box at checkout and didn’t finish. Needs the Kochin Jerky plugin on the store. At most one a week per person',
    templates: ['kj_cart_reminder'],
  },
  lead_followup: {
    label: 'New lead follow-up',
    description: 'Once, after a lead with a mobile number is added in the app',
    templates: ['kj_lead_followup'],
  },
  reorder_reminder: {
    label: 'Reorder reminders',
    description: 'When a customer usually runs out: from the gap between their own past orders (or the days set here for someone with one order). Once per order, only to customers who agreed to offers. Replying “reorder” in the chat puts their last order in the cart',
    templates: ['kj_reorder_reminder'],
  },
  tracking_reply: {
    label: 'Tracking replies',
    description: 'When a customer asks where their order is, reply with its status, courier, tracking number and link. At most once every 6 hours per customer',
    templates: [],
  },
  ai_reply: {
    label: 'Reply assistant (Claude)',
    description:
      'Optional, uses the Claude API. With the chat menu on, it only answers messages the menu doesn’t understand (when “Pass to Claude” is ticked in the chat menu settings). Claude answers customer questions about products, prices, delivery and their orders, and sends the shop menu when they want to buy. Complaints, refunds and anything it isn’t sure of are passed to the team and marked “Needs you” in the inbox. It stays quiet for 2 hours after the team replies in a chat',
    templates: [],
  },
};

export const WA_EVENT_LABELS: Record<string, string> = {
  order_confirmed: 'Order confirmed',
  order_packing: 'Being packed',
  order_shipped: 'Order shipped',
  out_for_delivery: 'Out for delivery',
  order_delivered: 'Order delivered',
  ndr_alert: 'Delivery failed alert',
  payment_reminder: 'Payment reminder',
  payment_failed: 'Failed payment',
  cart_reminder: 'Unfinished checkout',
  lead_followup: 'Lead follow-up',
  reorder_reminder: 'Reorder reminder',
  owner_summary: 'Morning summary',
  invoice_reminder: 'Invoice reminder',
  chat_order: 'Chat order',
  broadcast: 'Offer',
  reply: 'Reply',
  opt_out_reply: 'Opt-out confirmation',
  tracking_reply: 'Tracking reply',
  ai_reply: 'Assistant',
  menu_bot: 'Chat menu',
  ai_contact: 'Contact card',
  shop_catalog: 'Shop link',
  shop_address: 'Address request',
  shop_pay: 'Payment request',
  shop_paid: 'Payment received',
  shop_text: 'Shop message',
};

export type WaMessageStatus = 'logged' | 'queued' | 'skipped' | 'sent' | 'delivered' | 'read' | 'failed';

export const WA_STATUS_LABELS: Record<WaMessageStatus, string> = {
  logged: 'Prepared, not sent',
  queued: 'Waiting to send',
  skipped: 'Skipped',
  sent: 'Sent',
  delivered: 'Delivered',
  read: 'Read',
  failed: 'Failed',
};

export type WaTemplateState = 'approved' | 'pending' | 'rejected' | 'paused' | 'missing';

export interface WaTemplateInfo {
  name: string;
  language: string;
  category: string;
  status: WaTemplateState;
  body: string;
  /** Number of {{n}} variables in the body. */
  variables: number;
}

export interface WaSettings {
  payment_reminder_hours: number;
  lead_followup_hours: number;
  reorder_days: number;
  /** Facts for the reply assistant: hours, returns policy, storage, bulk orders… */
  assistant_notes: string;
  /** How customers reach a person when the chat can't help: shown by the assistant with a contact card. */
  contact_phone: string;
  contact_email: string;
}

export interface WaStatus {
  provider: '360dialog' | 'meta';
  /** Meta directly: the app can submit templates and register its webhook itself. */
  can_submit_templates: boolean;
  configured: boolean;
  missing: string[];
  blocked: string | null;
  webhook_url: string | null;
  last_webhook_at: string | null;
  automations: Record<WaAutomation, boolean>;
  settings: WaSettings;
  /** Every template the provider has, plus any the app needs that are missing. */
  templates: WaTemplateInfo[];
  templates_checked_at: string | null;
  templates_error: string | null;
  counts: { sent_24h: number; failed_24h: number; queued: number; opted_in: number; opted_out: number; unread: number };
}

export interface WaMessage {
  id: number;
  event: string;
  category: WaCategory;
  phone: string | null;
  name: string | null;
  status: WaMessageStatus;
  error: string | null;
  created_at: string;
  sent_at: string | null;
  order_id: number | null;
  order_number: string | null;
  lead_id: number | null;
}

export interface WaContact {
  phone: string;
  name: string | null;
  opt_in_at: string | null;
  opt_in_source: string | null;
  opted_out_at: string | null;
  marketing_opted_out_at: string | null;
  last_inbound_at: string | null;
}

export type WaParam = { type: 'first_name' } | { type: 'text'; value: string };

export const WA_AUDIENCES = ['opted_in', 'lapsed'] as const;
export type WaAudience = (typeof WA_AUDIENCES)[number];

export interface WaBroadcastInput {
  template: string;
  language: string;
  params: WaParam[];
  audience: WaAudience;
  /** For 'lapsed': no order in this many days. */
  days?: number;
}

export interface WaBroadcast {
  id: number;
  template: string;
  audience: WaAudience;
  days: number | null;
  recipients: number;
  created_at: string;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
}

// ---------- inbox ----------

/** WhatsApp lets a business reply freely for 24 hours after the customer's last message. */
export const REPLY_WINDOW_HOURS = 24;

export interface WaChat {
  phone: string;
  name: string;
  last_at: string;
  preview: string;
  /** Who sent the last message. */
  last_in: boolean;
  unread: number;
  /** The reply assistant passed this chat to the team, and nobody has replied since. */
  needs_team: string | null;
}

export interface WaChatMessage {
  key: string;
  direction: 'in' | 'out';
  text: string;
  /** Automated message type, e.g. "Order shipped"; null for replies typed by the team and customer messages. */
  label: string | null;
  status: WaMessageStatus | null;
  error: string | null;
  at: string;
  media: { id: string; type: string; mime: string | null; filename: string | null } | null;
}

export interface WaThread {
  phone: string;
  name: string;
  profile_name: string | null;
  /** Until when a free-form reply is allowed; null if the customer never wrote. */
  window_until: string | null;
  opted_out: boolean;
  orders: { id: number; number: string; stage: string; total: number; placed_at: string }[];
  lead_id: number | null;
  messages: WaChatMessage[];
  /** The customer's latest WhatsApp shop cart, if any. */
  cart: WaCart | null;
  /** The shop is on, so the team can send the shop link. */
  shop_on: boolean;
}

// ---------- WhatsApp shop: catalog, cart and payment in the chat ----------

export type WaCartStatus = 'awaiting_address' | 'awaiting_payment' | 'paid' | 'needs_help' | 'expired' | 'replaced';

export const WA_CART_LABELS: Record<WaCartStatus, string> = {
  awaiting_address: 'Waiting for address',
  awaiting_payment: 'Waiting for payment',
  paid: 'Paid',
  needs_help: 'Needs the team',
  expired: 'Expired',
  replaced: 'Replaced by a newer cart',
};

export interface WaCartLine {
  item_id: number;
  sku: string;
  /** The product id in the WhatsApp catalog, echoed back in the payment request. */
  retailer_id?: string;
  name: string;
  quantity: number;
  unit_price: number;
}

export interface WaCart {
  id: number;
  phone: string;
  name: string;
  status: WaCartStatus;
  lines: WaCartLine[];
  subtotal: number;
  shipping: number | null;
  total: number | null;
  /** Why the team needs to step in (needs_help). */
  problem: string | null;
  order_id: number | null;
  order_number: string | null;
  created_at: string;
  paid_at: string | null;
}

export interface WaShopSyncResult {
  at: string;
  products: number;
  errors: string[];
}

export interface WaShopStatus {
  on: boolean;
  catalog_id: string | null;
  pay_config: string | null;
  /** What is missing before the shop can be switched on. */
  missing: string[];
  last_sync: WaShopSyncResult | null;
  /** Products the shop sells: finished items with a SKU and a price. */
  products: { sku: string; name: string; price: number }[];
  /** Delivery charges read from the online store. */
  shipping: { checked_at: string | null; zones: number; error: string | null };
  carts: WaCart[];
  /** Paid WhatsApp orders copied to the website for packing and shipping. */
  store_push: { on: boolean; waiting: number; stuck: number; error: string | null };
}
