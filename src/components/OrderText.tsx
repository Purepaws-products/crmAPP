/**
 * Renders an activity description, turning a store order reference ("Order #1043: ₹1,250 (completed)")
 * into a ticket stub followed by the rest of the text. Anything else is shown as-is.
 */
const ORDER_RE = /^Order #(\S+?):\s*(.*)$/;

export function OrderText({ text }: { text: string }) {
  const m = ORDER_RE.exec(text);
  if (!m) return <>{text}</>;
  return (
    <>
      <span className="ticket" aria-label={`Order ${m[1]}`}>#{m[1]}</span>
      {m[2]}
    </>
  );
}
