// Shops that buy wholesale. See server/b2b.ts. Rupees throughout.

export interface B2bInvoiceDue {
  doc_id: number;
  number: string;
  party_id: number;
  party: string;
  phone: string | null;
  date: string;
  due_date: string;
  total: number;
  owed: number;
  days_overdue: number;
  reminded: number;
  last_reminded: string | null;
}

export interface B2bShop {
  party_id: number;
  name: string;
  phone: string | null;
  email: string | null;
  /** Has its own B2B settings saved. */
  is_shop: boolean;
  credit_limit: number | null;
  /** SKU → price per pack. */
  prices: Record<string, number>;
  reminders: boolean;
  owed: number;
  overdue: number;
  oldest_overdue_days: number;
  invoices: B2bInvoiceDue[];
}

export interface B2bShopInput {
  credit_limit: number | null;
  prices: Record<string, number>;
  reminders: boolean;
}
