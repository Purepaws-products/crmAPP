// Orders: one pipeline (New → Shipped → Delivered) for website and offline orders.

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

export const ORDER_STAGES = ['new', 'shipped', 'delivered', 'cancelled'] as const;
export type OrderStage = (typeof ORDER_STAGES)[number];
export const BOARD_STAGES: OrderStage[] = ['new', 'shipped', 'delivered'];
export const ORDER_STAGE_LABELS: Record<OrderStage, string> = {
  new: 'New',
  shipped: 'Shipped',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
};

export const PAYMENT_STATUSES = ['paid', 'pending', 'cod', 'credit', 'refunded'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];
export const PAYMENT_LABELS: Record<PaymentStatus, string> = {
  paid: 'Paid',
  pending: 'Payment pending',
  cod: 'COD',
  credit: 'B2B credit',
  refunded: 'Refunded',
};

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

export const NOTIFICATION_EVENTS = ['order_confirmed', 'order_shipped', 'out_for_delivery', 'order_delivered', 'ndr_alert'] as const;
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
  woo_status: string | null;
  total: number;
  currency: string;
  courier: Courier | null;
  courier_name: string | null;
  awb: string | null;
  tracking_url: string | null;
  history_only: boolean;
  stock_status: 'ok' | 'short' | null;
  placed_at: string;
  shipped_at: string | null;
  delivered_at: string | null;
  delivered_by: string | null;
  items: OrderItem[];
  /** Batch codes: planned (first-expiry-first-out) while New, actually used once shipped. */
  batches: string[];
  /** New orders: whether stock on record covers this order after older New orders. */
  stock_ready: boolean | null;
  /** Where the order came from outside the app: woocommerce | zoho_invoice. */
  external_source: string | null;
  /** The source's own reference (Zoho: the invoice's reference number). */
  external_ref: string | null;
  /** Moved back from Delivered: no automatic delivery for this order. */
  auto_deliver_off: boolean;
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
  status: 'logged' | 'queued' | 'skipped' | 'sent' | 'failed';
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
  orders_new: number;
  orders_payment_pending: number;
  orders_shipped: number;
  orders_exceptions: number;
  inventory_alerts: number;
  batches_open: number;
  leads_new_week: number;
}
