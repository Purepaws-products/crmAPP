// Orders: one pipeline (New → Packing → Shipped → Delivered) for website and offline orders.

export const ORDER_CHANNELS = ['website', 'whatsapp', 'offline_retail', 'direct'] as const;
export type OrderChannel = (typeof ORDER_CHANNELS)[number];
export const OFFLINE_CHANNELS = ['whatsapp', 'offline_retail', 'direct'] as const;
export type OfflineChannel = (typeof OFFLINE_CHANNELS)[number];
export const CHANNEL_LABELS: Record<OrderChannel, string> = {
  website: 'Website',
  whatsapp: 'WhatsApp',
  offline_retail: 'B2B retail',
  direct: 'Direct',
};

export const ORDER_STAGES = ['new', 'packing', 'shipped', 'delivered', 'cancelled'] as const;
export type OrderStage = (typeof ORDER_STAGES)[number];
export const BOARD_STAGES: OrderStage[] = ['new', 'packing', 'shipped', 'delivered'];
/** Still with us: waiting (New) or being packed. */
export const isUnshipped = (stage: string) => stage === 'new' || stage === 'packing';

/**
 * A usable AWB or courier reference number: 8–25 letters and digits (spaces and hyphens ignored) with at
 * least 6 digits, not one character repeated, and not the customer's own mobile number. No message that
 * says a parcel has moved goes to a customer without one.
 */
export function validAwb(awb: string | null | undefined, phone?: string | null) {
  const s = (awb ?? '').replace(/[\s-]/g, '');
  if (!/^[A-Za-z0-9]{8,25}$/.test(s) || (s.match(/\d/g)?.length ?? 0) < 6 || /^(.)\1+$/.test(s)) return false;
  const mobile = (phone ?? '').replace(/\D/g, '').slice(-10);
  return mobile.length !== 10 || (s !== mobile && s !== `91${mobile}`);
}
export const ORDER_STAGE_LABELS: Record<OrderStage, string> = {
  new: 'New',
  packing: 'Packing',
  shipped: 'Shipped',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
};

export const PAYMENT_STATUSES = ['paid', 'pending', 'cod', 'credit', 'refunded', 'unpaid'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];
export const PAYMENT_LABELS: Record<PaymentStatus, string> = {
  paid: 'Paid',
  pending: 'Payment pending',
  cod: 'COD',
  credit: 'B2B credit',
  refunded: 'Refunded',
  unpaid: 'Not paid',
};

/** Payment statuses that count as money received (or due on delivery / on credit). */
export const NOT_SALE_PAYMENTS = ['refunded', 'pending', 'unpaid'] as const;

export const COURIERS = ['shiprocket', 'nimbuspost', 'other'] as const;
export type Courier = (typeof COURIERS)[number];
export const COURIER_LABELS: Record<Courier, string> = {
  shiprocket: 'Shiprocket',
  nimbuspost: 'Nimbuspost',
  other: 'Other courier',
};

export type OrderException = 'ndr' | 'rto';
export const EXCEPTION_LABELS: Record<OrderException, string> = {
  ndr: 'NDR: delivery failed',
  rto: 'RTO: returning to us',
};

export const NOTIFICATION_EVENTS = ['order_confirmed', 'order_packing', 'order_shipped', 'out_for_delivery', 'order_delivered', 'ndr_alert'] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

/** Hours after shipping when an order counts as delivered if nothing else says so. */
export const AUTO_DELIVER_HOURS = 96;

/** Indian mobile numbers to +91XXXXXXXXXX. Returns null for anything that isn't a valid mobile. */
export function normalizeIndianPhone(raw: string | null | undefined): string | null {
  let d = (raw ?? '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 13 && d.startsWith('091')) d = d.slice(3);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? `+91${d}` : null;
}

export interface OrderItem {
  id: number;
  item_id: number | null;
  sku: string;
  name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
}

export interface OrderCard {
  id: number;
  channel: OrderChannel;
  number: string;
  lead_id: number | null;
  customer_name: string;
  phone: string | null;
  city: string | null;
  stage: OrderStage;
  exception: OrderException | null;
  payment_status: PaymentStatus;
  payment_method: string | null;
  /** Proof of payment from the store: the Razorpay payment id, or the UPI ref the customer entered. */
  payment_ref: string | null;
  woo_status: string | null;
  total: number;
  currency: string;
  courier: Courier | null;
  courier_name: string | null;
  awb: string | null;
  tracking_url: string | null;
  /** A photo of the courier slip was added. */
  has_slip: boolean;
  /** Handed to a courier counter by hand: the AWB comes later from the receipt. */
  manual_dispatch: boolean;
  /** The courier's latest status text, from Shiprocket, Nimbuspost or a courier webhook. */
  carrier_status: string | null;
  carrier_status_at: string | null;
  history_only: boolean;
  stock_status: 'ok' | 'short' | null;
  placed_at: string;
  shipped_at: string | null;
  delivered_at: string | null;
  delivered_by: string | null;
  items: OrderItem[];
  /** Batch codes: planned (first-expiry-first-out) while New, actually used once shipped. */
  batches: string[];
  /** Unshipped orders: whether stock on record covers this order after the ones ahead of it. */
  stock_ready: boolean | null;
  /** Where the order came from outside the app: woocommerce | zoho_invoice. */
  external_source: string | null;
  /** The source's own reference (Zoho: the invoice's reference number). */
  external_ref: string | null;
  /** Moved back from Delivered: no automatic delivery for this order. */
  auto_deliver_off: boolean;
  /** Ticked off on the packing list, and not changed since. */
  packed: boolean;
}

export interface ManualDispatchResult {
  shipped: string[];
  skipped: { number: string; reason: string }[];
}

/** What can be done to several selected orders at once: move to a stage, or mark packed. */
export const BULK_ACTIONS = ['new', 'packing', 'packed', 'shipped', 'delivered', 'cancelled'] as const;
export type BulkAction = (typeof BULK_ACTIONS)[number];

export interface BulkResult {
  /** Order ids the action was applied to. */
  done: number[];
  skipped: { id: number; number: string; reason: string }[];
}

/** An order an AWB from a receipt may belong to. */
export interface AwbOption {
  order_id: number;
  number: string;
  customer_name: string;
  city: string | null;
  score: number;
  /** What matched: pincode, phone, name, order number, city. */
  why: string[];
  /** Still in New or Packing: saving an AWB moves it to Shipped first. */
  unshipped?: boolean;
}

export interface AwbMatch extends AwbOption {
  awb: string;
  courier: string | null;
}

export interface AwbMatchResult {
  /** Matched for sure and saved: the customers have been told. */
  saved: AwbMatch[];
  /** Not sure: pick the order by hand. */
  check: { awb: string; courier: string | null; text: string; options: AwbOption[] }[];
  /** AWBs already on an order. */
  already: string[];
  /** Shipped orders still without an AWB, to pick from. */
  waiting: AwbOption[];
}

/** One parcel read from a receipt photo by Claude. */
export interface AwbSlip {
  awb: string;
  /** Claude could read every character. */
  awb_clear: boolean;
  /** The AWB fits the courier's pattern (and India Post's check digit). */
  format_ok: boolean;
  format_note: string | null;
  courier: string | null;
  /** The receiver, never the sender. */
  name: string | null;
  phone: string | null;
  pincode: string | null;
  city: string | null;
  order_ref: string | null;
  /** What the courier charged for this parcel, when printed. */
  amount?: number | null;
  /** The photo it came from, held on the server for 30 minutes to attach to the order. */
  photo: string | null;
}

export interface AwbSlipResult {
  /** Saved: `told` is null when the customer gets the WhatsApp and email, else why not. */
  saved: (AwbMatch & { told: string | null })[];
  check: { slip: AwbSlip; reason: string; options: AwbOption[] }[];
  already: { awb: string; number: string }[];
  waiting: AwbOption[];
}

export interface OrderEvent {
  id: number;
  kind: string;
  note: string | null;
  source: string;
  created_at: string;
}

export interface OrderNotification {
  id: number;
  event: NotificationEvent;
  phone: string | null;
  status: 'logged' | 'queued' | 'skipped' | 'sent' | 'delivered' | 'read' | 'failed';
  payload: unknown;
  error: string | null;
  created_at: string;
}

export interface OrderAllocation {
  sku: string;
  name: string;
  lot_code: string | null;
  quantity: number;
  unit: string;
  reason: string;
}

export interface OrderDetail extends OrderCard {
  email: string | null;
  phone_raw: string | null;
  address_1: string | null;
  address_2: string | null;
  state: string | null;
  postcode: string | null;
  notes: string | null;
  cancelled_at: string | null;
  events: OrderEvent[];
  notifications: OrderNotification[];
  /** Stock actually taken (after shipping). */
  allocations: OrderAllocation[];
  woo_pending: number;
  /** The customer's tracking page, once the order has shipped. */
  tracking_page: string | null;
  emails: OrderEmailRecord[];
}

/** What a printed shipping label shows. */
export interface OrderLabel {
  id: number;
  number: string;
  customer_name: string;
  phone: string | null;
  address_1: string | null;
  address_2: string | null;
  city: string | null;
  state: string | null;
  postcode: string | null;
  payment_status: PaymentStatus;
  total: number;
  placed_at: string;
  courier: string | null;
  awb: string | null;
  /** SKUs only; an item saved without one shows its name. */
  items: { sku: string; quantity: number }[];
}

export interface OrderEmailRecord {
  id: number;
  event: 'order_packing' | 'order_shipped' | 'out_for_delivery' | 'ndr_alert';
  to_email: string | null;
  status: 'logged' | 'queued' | 'skipped' | 'sent' | 'failed';
  error: string | null;
  created_at: string;
  sent_at: string | null;
}

export interface OrderBoard {
  orders: OrderCard[];
  cancelled: number;
}

export interface ShipPlanLine {
  item_id: number;
  sku: string;
  name: string;
  quantity: number;
  on_hand: number;
  unit: string;
  lots: string[];
}

export interface ShipPlan {
  goods: ShipPlanLine[];
  packing: ShipPlanLine[];
  untracked: string[];
}

export interface ShipInput {
  courier: Courier;
  courier_name: string | null;
  awb: string | null;
  tracking_url: string | null;
  packing?: { item_id: number; quantity: number }[];
}

export interface OfflineOrderInput {
  channel: OfflineChannel;
  customer_name: string;
  phone: string | null;
  email: string | null;
  address_1: string | null;
  address_2: string | null;
  city: string | null;
  state: string | null;
  postcode: string | null;
  payment_status: PaymentStatus;
  notes: string | null;
  lead_id: number | null;
  items: { item_id: number; quantity: number; unit_price: number }[];
}

export interface OrderSettings {
  webhook_url: string | null;
  woo_connected: boolean;
  woo_write: 'unknown' | 'ok' | 'denied';
  woo_write_checked_at: string | null;
  woo_pending: number;
  whatsapp_enabled: boolean;
  auto_deliver_hours: number;
  go_live: string | null;
  zoho: ZohoStatus;
}

export const isZoho = (o: { external_source: string | null }) => !!o.external_source?.startsWith('zoho');

export interface ZohoSyncResult {
  at: string;
  created: number;
  updated: number;
  /** More records are waiting; the next sync continues. */
  more: boolean;
  error: string | null;
}

export interface ZohoStatus {
  connected: boolean;
  /** Settings missing on the server, when not connected. */
  missing: string[];
  blocked: string | null;
  last: ZohoSyncResult | null;
}

export interface HomeStats {
  wa_unread: number;
  orders_new: number;
  orders_payment_pending: number;
  orders_shipped: number;
  orders_exceptions: number;
  inventory_alerts: number;
  batches_open: number;
  leads_new_week: number;
}

// ---------- online / offline views ----------

export const ORDER_SCOPES = ['all', 'online', 'offline'] as const;
export type OrderScope = (typeof ORDER_SCOPES)[number];
export const SCOPE_LABELS: Record<OrderScope, string> = { all: 'All orders', online: 'Online', offline: 'Offline' };
/** Online = the website store. Offline = Zoho Books invoices, WhatsApp, B2B retail and direct orders. */
export const inScope = (scope: OrderScope, channel: OrderChannel) =>
  scope === 'all' || (scope === 'online') === (channel === 'website');

/** Where a sale came from, for reporting: Zoho Books invoices are told apart from B2B orders entered in the app. */
export const SALES_SOURCES = ['website', 'zoho', 'offline_retail', 'whatsapp', 'direct'] as const;
export type SalesSource = (typeof SALES_SOURCES)[number];
export const SALES_SOURCE_LABELS: Record<SalesSource, string> = {
  website: 'Website store',
  zoho: 'Zoho Books invoices',
  offline_retail: 'B2B retail (in the app)',
  whatsapp: 'WhatsApp',
  direct: 'Direct',
};

export interface OrderListRow {
  id: number;
  number: string;
  channel: OrderChannel;
  external_source: string | null;
  customer_name: string;
  city: string | null;
  stage: OrderStage;
  payment_status: PaymentStatus;
  total: number;
  placed_at: string;
  history_only: boolean;
  items: string;
}

export interface OrderListPage {
  rows: OrderListRow[];
  total: number;
  page: number;
  page_size: number;
}

export interface SalesTotals {
  revenue: number;
  orders: number;
  /** Average order value. */
  aov: number | null;
  customers: number;
  /** Customers with more than one order in the period. */
  repeat_customers: number;
}

export interface SalesAnalytics {
  /** Last 12 months, oldest first; revenue and orders by online/offline. */
  months: { month: string; online: number; offline: number; online_orders: number; offline_orders: number }[];
  /** Per scope: the last 12 months, this month and last month. */
  totals: Record<OrderScope, { year: SalesTotals; this_month: SalesTotals; last_month: SalesTotals }>;
  sources: { source: SalesSource; revenue: number; orders: number }[];
  products: Record<OrderScope, { name: string; sku: string; quantity: number; revenue: number }[]>;
  customers: Record<OrderScope, { name: string; orders: number; revenue: number; online: boolean }[]>;
  /** Offline orders with no line items (Zoho invoices imported as history), so missing from the product list. */
  offline_without_items: number;
  first_order_at: string | null;
}

// ---------- quarters ----------
// Calendar quarters: Q1 is January to March. A quarter's key is its first month, e.g. '2026-10'.

export interface QuarterTotals extends SalesTotals {
  /** Customers whose first ever order falls in the quarter. */
  new_customers: number;
}

export interface QuarterlySales {
  quarter: string;
  /** Every quarter with sales, plus the current one, newest first. */
  quarters: string[];
  /** The current quarter, still running. */
  in_progress: boolean;
  /** Days of the quarter gone and in all, for a quarter still running. */
  days_done: number;
  days_total: number;
  /** The eight quarters ending with this one, oldest first. */
  trend: { quarter: string; online: number; offline: number; online_orders: number; offline_orders: number }[];
  /** The quarter's three months. */
  months: SalesAnalytics['months'];
  /** Per scope: this quarter, the one before, and the same quarter a year earlier. */
  totals: Record<OrderScope, { now: QuarterTotals; prev: QuarterTotals; year_ago: QuarterTotals }>;
  sources: SalesAnalytics['sources'];
  products: SalesAnalytics['products'];
  customers: SalesAnalytics['customers'];
  offline_without_items: number;
}

/** The first month of the quarter holding a 'YYYY-MM' month. */
export const quarterOf = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return `${y}-${String(Math.floor((m - 1) / 3) * 3 + 1).padStart(2, '0')}`;
};

export const addMonths = (month: string, n: number) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 'Q4 2026' for '2026-10'. */
export function quarterLabel(q: string) {
  const [y, m] = q.split('-').map(Number);
  return `Q${(m - 1) / 3 + 1} ${y}`;
}

/** 'Oct–Dec 2026' for '2026-10'. */
export function quarterMonths(q: string) {
  const [y, m] = q.split('-').map(Number);
  return `${SHORT_MONTHS[m - 1]}–${SHORT_MONTHS[m + 1]} ${y}`;
}
