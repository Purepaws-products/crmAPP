// When each raw material (meat, spices, pouches, boxes) runs out at the rate it is being used, and a
// draft purchase order for what to buy now, grouped by the supplier it was last bought from.
//
// The rate is the faster of the last 14 days and the last 60 days, so a busy fortnight shows up
// straight away. "Order now" when it runs out within the supplier lead time; "soon" within a week
// after that. The order covers `cover_days` of use.
import { getSetting, setSetting, type Db } from './db.ts';
import type { MaterialForecast, MaterialLine, MaterialSettings, DraftPo } from '../shared/material-forecast.ts';

const DAY = 86_400_000;
const USE = "('production_use', 'used', 'wastage', 'dispatch', 'order', 'sample')";
const DEFAULTS: MaterialSettings = { lead_days: 7, cover_days: 30 };

export function materialSettings(db: Db): MaterialSettings {
  try {
    return { ...DEFAULTS, ...JSON.parse(getSetting(db, 'material_forecast') || '{}') };
  } catch {
    return { ...DEFAULTS };
  }
}
export function saveMaterialSettings(db: Db, s: MaterialSettings) {
  setSetting(db, 'material_forecast', JSON.stringify(s));
  return materialSettings(db);
}

const fmt = (n: number) => (n >= 100 ? Math.round(n).toLocaleString('en-IN') : String(Math.round(n * 10) / 10));

export function materialForecast(db: Db, now = new Date()): MaterialForecast {
  const s = materialSettings(db);
  const iso = (days: number) => new Date(now.getTime() - days * DAY).toISOString();
  const items = db
    .prepare(
      `SELECT i.id, i.sku, i.name, i.stage, i.unit, i.purchase_unit, i.purchase_factor, i.reorder_level,
              COALESCE((SELECT SUM(quantity_remaining) FROM stock_lots l WHERE l.item_id = i.id), 0) on_hand,
              COALESCE((SELECT -SUM(change) FROM stock_movements m WHERE m.item_id = i.id AND m.change < 0 AND m.reason IN ${USE} AND m.created_at >= ?), 0) used14,
              COALESCE((SELECT -SUM(change) FROM stock_movements m WHERE m.item_id = i.id AND m.change < 0 AND m.reason IN ${USE} AND m.created_at >= ?), 0) used60
       FROM items i WHERE i.active = 1 AND i.stage IN ('pre_production', 'post_production', 'packing') AND i.is_bundle = 0`,
    )
    .all(iso(14), iso(60)) as {
    id: number;
    sku: string;
    name: string;
    stage: string;
    unit: string;
    purchase_unit: string;
    purchase_factor: number;
    reorder_level: number | null;
    on_hand: number;
    used14: number;
    used60: number;
  }[];
  const last = db.prepare(
    `SELECT p.supplier_id, s.name supplier, s.phone, pl.unit_price FROM purchase_lines pl JOIN purchases p ON p.id = pl.purchase_id
     LEFT JOIN suppliers s ON s.id = p.supplier_id WHERE pl.item_id = ? ORDER BY p.purchased_at DESC, pl.id DESC LIMIT 1`,
  );
  const lines: MaterialLine[] = [];
  for (const it of items) {
    const perDay = Math.max(it.used14 / 14, it.used60 / 60);
    if (perDay <= 0 && !(it.reorder_level != null && it.on_hand <= it.reorder_level)) continue;
    const daysLeft = perDay > 0 ? it.on_hand / perDay : null;
    const status: MaterialLine['status'] =
      it.on_hand <= 0
        ? 'out'
        : daysLeft != null && daysLeft <= s.lead_days
          ? 'order_now'
          : daysLeft != null && daysLeft <= s.lead_days + 7
            ? 'soon'
            : it.reorder_level != null && it.on_hand <= it.reorder_level
              ? 'soon'
              : 'ok';
    const needBase = Math.max(0, perDay * (s.cover_days + s.lead_days) - it.on_hand, it.reorder_level != null && status !== 'ok' ? it.reorder_level * 2 - it.on_hand : 0);
    const factor = it.purchase_factor > 0 ? it.purchase_factor : 1;
    const buy = status === 'ok' ? 0 : Math.ceil(needBase / factor);
    const l = last.get(it.id) as { supplier_id: number | null; supplier: string | null; phone: string | null; unit_price: number } | undefined;
    lines.push({
      item_id: it.id,
      sku: it.sku,
      name: it.name,
      unit: it.unit,
      on_hand: Math.round(it.on_hand * 100) / 100,
      per_day: Math.round(perDay * 100) / 100,
      days_left: daysLeft == null ? null : Math.floor(daysLeft),
      runs_out: daysLeft == null ? null : new Date(now.getTime() + daysLeft * DAY).toISOString().slice(0, 10),
      status,
      buy_qty: buy,
      buy_unit: it.purchase_unit,
      supplier_id: l?.supplier_id ?? null,
      supplier: l?.supplier ?? null,
      last_price: l?.unit_price ?? null,
    });
  }
  const rank = { out: 0, order_now: 1, soon: 2, ok: 3 };
  lines.sort((a, b) => rank[a.status] - rank[b.status] || (a.days_left ?? 1e9) - (b.days_left ?? 1e9));

  // Draft orders, one per supplier.
  const groups = new Map<string, DraftPo>();
  const phones = new Map(
    (db.prepare('SELECT id, phone FROM suppliers').all() as { id: number; phone: string | null }[]).map((x) => [x.id, x.phone]),
  );
  for (const l of lines.filter((x) => x.buy_qty > 0)) {
    const k = String(l.supplier_id ?? 'none');
    const g = groups.get(k) ?? { supplier_id: l.supplier_id, supplier: l.supplier, phone: l.supplier_id ? (phones.get(l.supplier_id) ?? null) : null, lines: [], estimate: 0, text: '' };
    g.lines.push({ item_id: l.item_id, name: l.name, qty: l.buy_qty, unit: l.buy_unit, price: l.last_price });
    g.estimate += (l.last_price ?? 0) * l.buy_qty;
    groups.set(k, g);
  }
  const pos = [...groups.values()].map((g) => ({
    ...g,
    estimate: Math.round(g.estimate),
    text: [
      `Purchase order from Kochin Jerky Company${g.supplier ? ` to ${g.supplier}` : ''}`,
      '',
      ...g.lines.map((x) => `• ${x.name}: ${fmt(x.qty)} ${x.unit}`),
      '',
      'Please confirm the price and delivery date. Thank you.',
    ].join('\n'),
  }));
  return { settings: s, lines, orders: pos };
}
