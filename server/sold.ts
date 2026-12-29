// One definition of a sale, used by every report: paid or on B2B credit and not cancelled,
// or cash on delivery once it has been delivered.
export const sold = (alias = '') => {
  const a = alias ? `${alias}.` : '';
  return `(${a}stage != 'cancelled' AND (${a}payment_status IN ('paid', 'credit') OR (${a}payment_status = 'cod' AND ${a}stage = 'delivered')))`;
};
