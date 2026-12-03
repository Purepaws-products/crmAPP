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
}

export const MOVEMENT_REASONS = [
  'purchase', 'opening', 'adjustment', 'wastage', 'production_use', 'production_output',
  'order', 'dispatch', 'return', 'consignment',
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
  kind: 'low_stock' | 'out_of_stock' | 'expiring' | 'expired';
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
}

export interface BackupInfo {
  name: string;
  size: number;
  created_at: string;
}
