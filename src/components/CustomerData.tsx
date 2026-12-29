// A customer's data request: download what is held about them, or erase who they are.
import { useState } from 'react';
import { erasePreview, erasePerson, exportPerson } from '../api.ts';

export function CustomerData({ leadId, onErased }: { leadId: number; onErased: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (job: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await job();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work');
    } finally {
      setBusy(false);
    }
  };
  const download = () =>
    run(async () => {
      const data = await exportPerson(leadId);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      a.download = `customer-${leadId}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
    });
  const erase = () =>
    run(async () => {
      const p = await erasePreview(leadId);
      const ok = window.confirm(
        `Erase this person for good?\n\nNames: ${p.names.join(', ') || '–'}\nEmails: ${p.emails.join(', ') || '–'}\nPhones: ${p.phones.join(', ') || '–'}\nOrders: ${p.orders}\n\n` +
          'Names, contact details, addresses and messages are removed. Order amounts and accounts stay. This cannot be undone. Also erase them in WooCommerce.',
      );
      if (!ok) return;
      await erasePerson(leadId);
      onErased();
    });
  return (
    <section>
      <div className="section-title">Customer's data</div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button className="btn btn-sm" onClick={download} disabled={busy}>
          Download
        </button>
        <button className="btn btn-sm btn-danger" onClick={erase} disabled={busy}>
          Erase
        </button>
      </div>
      {error && <p className="form-error">{error}</p>}
    </section>
  );
}
