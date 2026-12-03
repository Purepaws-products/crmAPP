import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { PackagePlus, Paperclip, Pencil, Plus, Trash2 } from 'lucide-react';
import type { Supplier } from '../../shared/erp.ts';
import { useAttachBills, useDeleteSupplier, usePurchase, usePurchases, useSuppliers } from '../api.ts';
import { BillPicker } from '../components/BillPicker.tsx';
import { fmtCurrency, fmtDate, fmtNumber, fmtPrice } from '../format.ts';
import { Modal } from '../components/Modal.tsx';
import { SupplierFormModal } from '../components/ErpParts.tsx';
import { useToast } from '../components/Toast.tsx';

export function PurchasesPage() {
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'suppliers' ? 'suppliers' : 'purchases';
  const openId = Number(params.get('open')) || null;
  const setOpen = (id: number | null) => {
    const next = new URLSearchParams(params);
    if (id) next.set('open', String(id));
    else next.delete('open');
    setParams(next, { replace: true });
  };

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Purchases</h1>
          <p className="muted page-sub">Stock coming in from suppliers. Each delivery becomes a lot with its own expiry and cost.</p>
        </div>
        <div className="header-actions">
          <Link className="btn btn-primary" to="/purchases/new"><PackagePlus aria-hidden /> Record purchase</Link>
        </div>
      </div>

      <div className="toolbar">
        <div className="seg" role="tablist" aria-label="View">
          <button role="tab" aria-selected={tab === 'purchases'} aria-pressed={tab === 'purchases'} onClick={() => setParams({}, { replace: true })}>Purchases</button>
          <button role="tab" aria-selected={tab === 'suppliers'} aria-pressed={tab === 'suppliers'} onClick={() => setParams({ tab: 'suppliers' }, { replace: true })}>Suppliers</button>
        </div>
      </div>

      {tab === 'purchases' ? <PurchaseList onOpen={setOpen} /> : <SupplierList />}
      {openId && <PurchaseModal id={openId} onClose={() => setOpen(null)} />}
    </>
  );
}

function PurchaseList({ onOpen }: { onOpen: (id: number) => void }) {
  const { data: purchases, isLoading, isError } = usePurchases();
  const month = new Date().toISOString().slice(0, 7);
  const thisMonth = (purchases ?? []).filter((p) => p.purchased_at.startsWith(month)).reduce((s, p) => s + p.total, 0);

  return (
    <>
      {!!purchases?.length && (
        <div className="stat-group" style={{ marginBottom: 24 }}>
          <div><span className="stat-value num">{fmtCurrency(thisMonth)}</span><span className="stat-label">Spent this month</span></div>
          <div><span className="stat-value num">{fmtNumber(purchases.length)}</span><span className="stat-label">Purchases recorded</span></div>
        </div>
      )}
      <div className="card">
        {isLoading && <div className="loading">Loading purchases…</div>}
        {isError && <div className="empty">Purchases couldn't be loaded. Refresh to try again.</div>}
        {purchases?.length === 0 && (
          <div className="empty">
            <p>No purchases yet. Record the next delivery to start tracking stock and costs.</p>
            <Link className="btn" to="/purchases/new" style={{ marginTop: 12 }}>Record a purchase</Link>
          </div>
        )}
        {!!purchases?.length && (
          <div className="table-wrap">
            <table className="table table-click">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Supplier</th>
                  <th className="hide-sm">Invoice</th>
                  <th className="right hide-sm">Items</th>
                  <th className="right">Total</th>
                </tr>
              </thead>
              <tbody>
                {purchases.map((p) => (
                  <tr key={p.id} onClick={() => onOpen(p.id)}>
                    <td>{fmtDate(p.purchased_at)}</td>
                    <td>
                      <button className="link-btn cell-primary" onClick={(e) => { e.stopPropagation(); onOpen(p.id); }}>{p.supplier_name ?? 'No supplier'}</button>
                    </td>
                    <td className="hide-sm num">
                      {p.invoice_ref ?? '–'}
                      {p.bill_count > 0 && <Paperclip className="clip" aria-label={`${p.bill_count} bill ${p.bill_count === 1 ? 'copy' : 'copies'}`} />}
                    </td>
                    <td className="right num hide-sm">{p.line_count}</td>
                    <td className="right num">{fmtCurrency(p.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}

function PurchaseModal({ id, onClose }: { id: number; onClose: () => void }) {
  const { data: p } = usePurchase(id);
  const attach = useAttachBills();
  const toast = useToast();
  return (
    <Modal title={p ? `${p.supplier_name ?? 'Purchase'} · ${fmtDate(p.purchased_at)}` : 'Purchase'} onClose={onClose}>
      {!p ? (
        <div className="loading">Loading…</div>
      ) : (
        <>
          <p className="subtle" style={{ marginTop: 0 }}>
            {p.invoice_ref ? `Invoice ${p.invoice_ref} · ` : ''}Total {fmtCurrency(p.total)}
          </p>
          {p.notes && <p>{p.notes}</p>}
          <div className="modal-section">
            <h3 className="field-label">Bill</h3>
            <BillPicker
              bills={p.bills ?? []}
              onAdd={(b) => attach.mutate({ purchaseId: p.id, ids: [b.id] }, { onError: (e) => toast(e.message) })}
            />
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Item</th>
                  <th className="right">Qty</th>
                  <th className="right hide-sm">Price</th>
                  <th className="right">Total</th>
                </tr>
              </thead>
              <tbody>
                {p.lines?.map((l) => (
                  <tr key={l.id}>
                    <td>
                      <Link to={`/inventory/${l.item_id}`} className="cell-primary">{l.name}</Link>
                      <div className="cell-secondary">
                        Lot {l.lot_code ?? '–'}{l.expires_at ? ` · expires ${fmtDate(l.expires_at)}` : ''}
                      </div>
                    </td>
                    <td className="right num">{fmtNumber(l.quantity)} {l.purchase_unit}</td>
                    <td className="right num hide-sm">{fmtPrice(l.unit_price)}</td>
                    <td className="right num">{fmtCurrency(l.line_total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Modal>
  );
}

function SupplierList() {
  const { data: suppliers, isLoading } = useSuppliers();
  const del = useDeleteSupplier();
  const toast = useToast();
  const [editing, setEditing] = useState<Supplier | 'new' | null>(null);

  return (
    <>
      <div className="card">
        <div className="card-header">
          <h2>Suppliers</h2>
          <button className="btn btn-sm" onClick={() => setEditing('new')}><Plus aria-hidden /> New supplier</button>
        </div>
        {isLoading && <div className="loading">Loading suppliers…</div>}
        {suppliers?.length === 0 && (
          <div className="card-body"><p className="subtle" style={{ margin: 0 }}>No suppliers yet. Add the businesses you buy meat, spices and packaging from.</p></div>
        )}
        {!!suppliers?.length && (
          <div className="table-wrap" style={{ marginTop: 4 }}>
            <table className="table">
              <thead>
                <tr>
                  <th>Supplier</th>
                  <th className="hide-sm">Phone</th>
                  <th className="right hide-sm">Purchases</th>
                  <th className="right">Spent</th>
                  <th className="hide-sm">Last bought</th>
                  <th><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {suppliers.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <button className="link-btn cell-primary" onClick={() => setEditing(s)}>{s.name}</button>
                      <div className="cell-secondary">{[s.contact, s.gstin && `GSTIN ${s.gstin}`].filter(Boolean).join(' · ') || ' '}</div>
                    </td>
                    <td className="hide-sm">{s.phone ? <a href={`tel:${s.phone}`}>{s.phone}</a> : '–'}</td>
                    <td className="right num hide-sm">{fmtNumber(s.purchase_count ?? 0)}</td>
                    <td className="right num">{fmtCurrency(s.total_spent ?? 0)}</td>
                    <td className="hide-sm">{fmtDate(s.last_purchase_at ?? null)}</td>
                    <td className="right nowrap">
                      <button className="icon-btn" aria-label={`Edit ${s.name}`} onClick={() => setEditing(s)}><Pencil size={16} /></button>
                      {!s.purchase_count && (
                        <button
                          className="icon-btn"
                          aria-label={`Delete ${s.name}`}
                          onClick={() => {
                            if (confirm(`Delete ${s.name}?`)) del.mutate(s.id, { onSuccess: () => toast('Supplier deleted'), onError: (e) => toast(e.message) });
                          }}
                        >
                          <Trash2 size={16} />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {editing && <SupplierFormModal supplier={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} />}
    </>
  );
}
