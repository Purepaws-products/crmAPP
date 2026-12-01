import { useState } from 'react';
import { Plus } from 'lucide-react';
import { useCreateLead } from '../api.ts';
import { Modal } from './Modal.tsx';
import { LeadForm } from './LeadForm.tsx';
import { useToast } from './Toast.tsx';
import { useOpenLead } from './LeadDrawer.tsx';

export function NewLeadButton() {
  const [open, setOpen] = useState(false);
  const create = useCreateLead();
  const toast = useToast();
  const openLead = useOpenLead();

  return (
    <>
      <button className="btn btn-primary" onClick={() => setOpen(true)}>
        <Plus size={16} aria-hidden /> New lead
      </button>
      {open && (
        <Modal
          title="New lead"
          onClose={() => setOpen(false)}
          footer={
            <>
              <button className="btn" onClick={() => setOpen(false)}>Cancel</button>
              <button className="btn btn-primary" type="submit" form="new-lead" disabled={create.isPending}>
                {create.isPending ? 'Saving…' : 'Create lead'}
              </button>
            </>
          }
        >
          <LeadForm
            formId="new-lead"
            onSubmit={async (input) => {
              const lead = await create.mutateAsync(input);
              setOpen(false);
              toast(`Created ${lead.first_name} ${lead.last_name}`);
              openLead(lead.id);
            }}
          />
        </Modal>
      )}
    </>
  );
}
