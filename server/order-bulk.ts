// One action on many selected orders. Each order goes through the same rules as a single move;
// the ones that can't are left alone and listed with the reason.
import type { Db } from './db.ts';
import { HttpError } from './http.ts';
import { cancelOrder, getOrderRow, moveOrder } from './orders.ts';
import { markManualDispatch } from './manual-dispatch.ts';
import { setPacked } from './packing.ts';
import { ORDER_STAGE_LABELS, isUnshipped, type BulkAction, type BulkResult } from '../shared/orders.ts';

export function bulkOrders(db: Db, ids: number[], action: BulkAction): BulkResult {
  const done: number[] = [];
  const skipped: BulkResult['skipped'] = [];
  for (const id of new Set(ids)) {
    const o = getOrderRow(db, id);
    if (!o) continue;
    const skip = (reason: string) => skipped.push({ id, number: o.number, reason });
    if (o.stage === action) {
      skip(`Already ${ORDER_STAGE_LABELS[o.stage]}`);
      continue;
    }
    try {
      if (action === 'cancelled') cancelOrder(db, id, null, 'app');
      else if (action === 'packed') {
        if (!isUnshipped(o.stage)) {
          skip(`Already ${ORDER_STAGE_LABELS[o.stage]}`);
          continue;
        }
        setPacked(db, [id], true);
      } else if (action === 'shipped' && isUnshipped(o.stage)) {
        // Same as "handed to the courier": no AWB needed, and nothing is sent about the parcel without one.
        const [refused] = markManualDispatch(db, [id]).skipped;
        if (refused) {
          skip(refused.reason);
          continue;
        }
      } else if (action === 'delivered' && isUnshipped(o.stage)) {
        skip('Not shipped yet');
        continue;
      } else moveOrder(db, id, action, 'app');
      done.push(id);
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      skip(err.message);
    }
  }
  return { done, skipped };
}
