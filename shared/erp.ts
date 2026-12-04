// ERP types shared by the API server and the web client.

export const ITEM_STAGES = ['pre_production', 'post_production', 'packing', 'finished'] as const;
export type ItemStage = (typeof ITEM_STAGES)[number];

export const ITEM_STAGE_LABELS: Record<ItemStage, string> = {
  pre_production: 'Pre-production',
  post_production: 'Post-production',
  packing: 'Packing',
  finished: 'Finished goods',
};

export const ITEM_STAGE_HINTS: Record<ItemStage, string> = {
  pre_production: 'Meat, spices and sauces used in recipes',
  post_production: 'Pouches, absorbers, labels and nitrogen used when packing a batch',
  packing: 'Courier covers, boxes and shipping labels used when dispatching orders',
  finished: 'Sellable jerky pouches and combo packs',
};

export const ITEM_CATEGORIES = [
  'meat', 'spice', 'additive', 'sauce',
  'pouch', 'preservation', 'label', 'gas',
  'courier', 'shipping_label', 'box', 'insert',
  'jerky', 'bundle',
] as const;
export type ItemCategory = (typeof ITEM_CATEGORIES)[number];

export const ITEM_CATEGORY_LABELS: Record<ItemCategory, string> = {
  meat: 'Meat',
  spice: 'Dry spice',
  additive: 'Additive',
  sauce: 'Sauce / liquid',
  pouch: 'Pouch',
  preservation: 'Preservation',
  label: 'Product label',
  gas: 'Gas',
  courier: 'Courier cover',
  shipping_label: 'Shipping label',
  box: 'Box',
  insert: 'Insert / sundry',
  jerky: 'Jerky',
  bundle: 'Combo pack',
};

export const UNITS = ['g', 'ml', 'pcs', 'cylinder', 'roll', 'labels', 'kg', 'l'] as const;
export type Unit = (typeof UNITS)[number];

export interface Item {
  id: number;
  sku: string;
  name: string;
  stage: ItemStage;
  category: ItemCategory;
  unit: string;
  purchase_unit: string;
  purchase_factor: number;
  reorder_level: number | null;
  unit_cost: number;
  regulated: boolean;
  cold_storage: boolean;
  shelf_life_days: number | null;
  pack_grams: number | null;
  sale_price: number | null;
  is_bundle: boolean;
  notes: string | null;
  active: boolean;
  created_at: string;
  updated_at: string;
}

export interface ItemSummary extends Item {
  on_hand: number;
  stock_value: number;
  lot_count: number;
  next_expiry: string | null;
  low: boolean;
  /** Bundles: how many could be made from component stock right now. */
  buildable?: number;
}

export interface StockLot {
  id: number;
  item_id: number;
  lot_code: string;
  quantity_received: number;
  quantity_remaining: number;
  unit_cost: number;
  received_at: string;
  expires_at: string | null;
  source: string;
  purchase_id: number | null;
  batch_id: number | null;
  /** Traceability: the batch that produced this lot, and batches this lot went into. */
  batch_code?: string | null;
  used_in?: LotUse[];
}

export const MOVEMENT_REASONS = [
  'purchase', 'opening', 'adjustment', 'wastage', 'production_use', 'production_output',
  'order', 'dispatch', 'return', 'consignment',
  'received', 'used', 'sample', 'count', 'undo',
] as const;
export type MovementReason = (typeof MOVEMENT_REASONS)[number];

export const MOVEMENT_LABELS: Record<MovementReason, string> = {
  purchase: 'Purchase',
  opening: 'Opening stock',
  adjustment: 'Count correction',
  wastage: 'Wastage',
  production_use: 'Used in production',
  production_output: 'Produced',
  order: 'Order',
  dispatch: 'Dispatch',
  return: 'Return',
  consignment: 'Store consignment',
  received: 'Stock added',
  used: 'Used',
  sample: 'Samples and gifts',
  count: 'Stock count',
  undo: 'Entry undone',
};

export interface StockMovement {
  id: number;
  item_id: number;
  lot_id: number | null;
  lot_code: string | null;
  change: number;
  reason: MovementReason;
  ref_type: string | null;
  ref_id: number | null;
  unit_cost: number | null;
  note: string | null;
  created_at: string;
}

export interface BundleComponent {
  component_id: number;
  sku: string;
  name: string;
  quantity: number;
}

export interface ItemDetail extends ItemSummary {
  lots: StockLot[];
  movements: StockMovement[];
  components: BundleComponent[];
  /** Bundles this item is part of. */
  used_in_bundles: { id: number; sku: string; name: string; quantity: number }[];
}

export interface Supplier {
  id: number;
  name: string;
  contact: string | null;
  phone: string | null;
  email: string | null;
  gstin: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  purchase_count?: number;
  total_spent?: number;
  last_purchase_at?: string | null;
}

export interface PurchaseLine {
  id: number;
  item_id: number;
  sku: string;
  name: string;
  purchase_unit: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  lot_id: number | null;
  lot_code: string | null;
  expires_at: string | null;
}

export interface Purchase {
  id: number;
  supplier_id: number | null;
  supplier_name: string | null;
  invoice_ref: string | null;
  purchased_at: string;
  notes: string | null;
  total: number;
  created_at: string;
  line_count: number;
  bill_count: number;
  lines?: PurchaseLine[];
  bills?: PurchaseBill[];
}

export interface PurchaseBill {
  id: number;
  purchase_id: number | null;
  original_name: string | null;
  mime: string;
  size: number;
  created_at: string;
}

export interface PurchaseInput {
  supplier_id: number | null;
  invoice_ref: string | null;
  purchased_at: string;
  notes: string | null;
  /** Uploaded bill photos/PDFs to attach. */
  bill_ids?: number[];
  lines: {
    item_id: number;
    quantity: number; // purchase units
    unit_price: number; // per purchase unit
    lot_code: string | null;
    expires_at: string | null;
  }[];
}

export type AdjustmentReason = 'opening' | 'adjustment' | 'wastage' | 'return';

export interface AdjustmentInput {
  /** Signed quantity in the item's base unit. */
  change: number;
  reason: AdjustmentReason;
  note: string | null;
  /** For additions: lot details. */
  lot_code?: string | null;
  expires_at?: string | null;
  unit_cost?: number | null; // per base unit
  /** For removals: take from this lot instead of first-expiring. */
  lot_id?: number | null;
}

export interface InventoryAlert {
  kind: 'low_stock' | 'out_of_stock' | 'expiring' | 'expired' | 'short_for_orders' | 'runs_out_soon' | 'count_gap';
  item_id: number;
  sku: string;
  name: string;
  stage: ItemStage;
  message: string;
  lot_id?: number;
  lot_code?: string;
  expires_at?: string;
  on_hand?: number;
  reorder_level?: number | null;
  unit?: string;
  /** count_gap: the staff entry to review. */
  entry_id?: number;
}

export interface BackupInfo {
  name: string;
  size: number;
  created_at: string;
}

// ---------- Phase 2: recipes and production batches ----------

export const RECIPE_BASES = ['per_kg_meat', 'per_pouch'] as const;
export type RecipeBasis = (typeof RECIPE_BASES)[number];

export interface RecipeLine {
  item_id: number;
  sku: string;
  name: string;
  unit: string;
  stage: ItemStage;
  basis: RecipeBasis;
  /** Base units per kg of raw meat, or per pouch. */
  quantity: number;
  unit_cost: number;
  on_hand: number;
  regulated: boolean;
}

export interface Recipe {
  id: number;
  product_id: number;
  product_sku: string;
  product_name: string;
  pack_grams: number | null;
  sale_price: number | null;
  meat_item_id: number | null;
  meat_name: string | null;
  meat_unit_cost: number;
  yield_pct: number | null;
  notes: string | null;
  lines: RecipeLine[];
  updated_at: string;
  /** At today's average costs. */
  est_cost_per_kg_meat: number;
  est_packaging_per_pouch: number;
  est_cost_per_pouch: number | null;
}

/** Finished products and whether each has a recipe. */
export interface RecipeSummary {
  product_id: number;
  product_sku: string;
  product_name: string;
  sale_price: number | null;
  pack_grams: number | null;
  recipe_id: number | null;
  line_count: number;
  yield_pct: number | null;
  est_cost_per_pouch: number | null;
  last_batch_cost_per_pouch: number | null;
}

export interface RecipeInput {
  meat_item_id: number | null;
  yield_pct: number | null;
  notes: string | null;
  lines: { item_id: number; basis: RecipeBasis; quantity: number }[];
}

export const BATCH_STATUSES = ['prep', 'marination', 'drying', 'packing', 'ready', 'cancelled'] as const;
export type BatchStatus = (typeof BATCH_STATUSES)[number];
export const BATCH_FLOW: BatchStatus[] = ['prep', 'marination', 'drying', 'packing', 'ready'];
export const BATCH_STATUS_LABELS: Record<BatchStatus, string> = {
  prep: 'Prep',
  marination: 'Marination',
  drying: 'Drying',
  packing: 'Packing',
  ready: 'Ready for sale',
  cancelled: 'Cancelled',
};

export interface Batch {
  id: number;
  code: string;
  product_id: number;
  product_sku: string;
  product_name: string;
  status: BatchStatus;
  raw_meat_g: number;
  expected_yield_pct: number | null;
  dried_g: number | null;
  pouches: number | null;
  started_at: string;
  packed_at: string | null;
  best_before: string | null;
  notes: string | null;
  ingredient_cost: number;
  packaging_cost: number;
  cost_per_pouch: number | null;
  sale_price: number | null;
  pack_grams: number | null;
  output_lot_id: number | null;
  created_at: string;
  updated_at: string;
}

export interface BatchInputLine {
  item_id: number;
  sku: string;
  name: string;
  unit: string;
  lot_id: number | null;
  lot_code: string | null;
  expires_at: string | null;
  quantity: number;
  unit_cost: number;
}

export interface BatchEvent {
  id: number;
  status: BatchStatus;
  note: string | null;
  created_at: string;
}

export interface BatchDetail extends Batch {
  ingredients: BatchInputLine[];
  packaging: BatchInputLine[];
  output_lot: StockLot | null;
  events: BatchEvent[];
}

export interface BatchStartInput {
  product_id: number;
  meat_item_id: number | null;
  raw_meat_g: number;
  started_at: string;
  notes: string | null;
  /** Everything used at the start, meat included, in base units. */
  ingredients: { item_id: number; quantity: number }[];
}

export interface BatchCompleteInput {
  pouches: number;
  dried_g: number | null;
  packed_at: string;
  best_before: string | null;
  packaging: { item_id: number; quantity: number }[];
}

export interface LotUse {
  batch_id: number;
  code: string;
  quantity: number;
}

// ---------- staff stock app ----------

export const STOCK_MODES = ['add', 'remove', 'count'] as const;
export type StockMode = (typeof STOCK_MODES)[number];

export const ADD_REASONS = ['received', 'return', 'other'] as const;
export const REMOVE_REASONS = ['used', 'wastage', 'sample', 'other'] as const;
export type AddReason = (typeof ADD_REASONS)[number];
export type RemoveReason = (typeof REMOVE_REASONS)[number];

export const STOCK_REASON_LABELS: Record<AddReason | RemoveReason, string> = {
  received: 'Received',
  return: 'Returned',
  used: 'Used',
  wastage: 'Damaged or spoilt',
  sample: 'Sample or gift',
  other: 'Other',
};

/** A count that differs from the app's figure by more than this share is flagged for review. */
export const COUNT_FLAG_SHARE = 0.1;

export interface StockEntryInput {
  item_id: number;
  mode: StockMode;
  /** Base units. For a count: how many are on the shelf. */
  quantity: number;
  reason?: AddReason | RemoveReason | null;
  note?: string | null;
  expires_at?: string | null;
  /** The staff name saved on the phone. */
  by: string;
}

export interface StockEntry {
  id: number;
  item_id: number;
  item_name: string;
  unit: string;
  mode: StockMode;
  quantity: number;
  /** What actually changed in stock (signed). */
  change: number;
  /** Counts: the app's figure before the count. */
  expected: number | null;
  reason: string | null;
  note: string | null;
  entered_by: string | null;
  flagged: boolean;
  reviewed_at: string | null;
  undone_at: string | null;
  undone_by: string | null;
  created_at: string;
  /** Can still be undone (recent, not undone, stock still there). */
  can_undo: boolean;
}

export interface StockRow {
  id: number;
  sku: string;
  name: string;
  stage: ItemStage;
  category: ItemCategory;
  unit: string;
  purchase_unit: string;
  purchase_factor: number;
  on_hand: number;
  /** Needed by orders that haven't shipped yet. */
  reserved: number;
  /** On hand minus reserved. */
  available: number;
  reorder_level: number | null;
  low: boolean;
  /** Average use per day over the last 30 days (orders, dispatch, production, staff "used"). */
  daily_use: number;
  /** Days of available stock at that rate; null without use. */
  days_left: number | null;
  next_expiry: string | null;
  last_count_at: string | null;
}

export interface StockOverview {
  items: StockRow[];
  alerts: InventoryAlert[];
  recent: StockEntry[];
  /** Flagged counts waiting for the owner to look at. */
  to_review: number;
}
