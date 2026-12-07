import { ACCOUNT_TYPES, type Account, type AccountType } from '../../shared/accounts.ts';

const TYPE_LABEL: Record<AccountType, string> = { asset: 'Assets', liability: 'Liabilities', equity: 'Equity', income: 'Income', expense: 'Expenses' };

/** Account picker grouped by type. `value` is the account id as a string ('' = none). */
export function AccountSelect({ value, onChange, accounts, placeholder = 'Account…', exclude }: {
  value: string;
  onChange: (v: string) => void;
  accounts: Account[];
  placeholder?: string;
  exclude?: number;
}) {
  return (
    <select className="input" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{placeholder}</option>
      {ACCOUNT_TYPES.map((t) => (
        <optgroup key={t} label={TYPE_LABEL[t]}>
          {accounts.filter((a) => a.type === t && !a.archived && a.id !== exclude).map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
        </optgroup>
      ))}
    </select>
  );
}
