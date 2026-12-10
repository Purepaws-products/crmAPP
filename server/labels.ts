// What goes on a shipping label. The PDF itself is drawn in the browser (shared/label-pdf.ts).
import type { Db } from './db.ts';
import { getOrderRow } from './orders.ts';
import { stateName } from './audience.ts';
import { courierLabel } from './tracking.ts';
import type { OrderLabel } from '../shared/orders.ts';

/** Labels in the order asked for; ids that don't exist are left out. */
export function orderLabels(db: Db, ids: number[]): OrderLabel[] {
  const items = db.prepare("SELECT COALESCE(NULLIF(TRIM(sku), ''), name) AS sku, quantity FROM order_items WHERE order_id = ? ORDER BY id");
  return [...new Set(ids)].flatMap((id) => {
    const o = getOrderRow(db, id);
    if (!o) return [];
    return [
      {
        id: o.id,
        number: o.number,
        customer_name: o.customer_name,
        phone: o.phone ?? o.phone_raw,
        address_1: o.address_1,
        address_2: o.address_2,
        city: o.city,
        state: stateName(o.state),
        postcode: o.postcode,
        payment_status: o.payment_status,
        total: o.total,
        placed_at: o.placed_at,
        courier: courierLabel(o),
        awb: o.awb,
        items: items.all(id) as unknown as OrderLabel['items'],
      },
    ];
  });
}
