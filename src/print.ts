import { formatMoney, formatPercent, formatQuantity, lineTotal } from "./money";
import type { Client, Invoice } from "./store";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

// Everything that came from a user goes through this before it reaches the page.
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

function multiline(text: string): string {
  return escapeHtml(text).replace(/\r?\n/g, "<br>");
}

// A standalone page that prints cleanly on one sheet.
export function renderInvoice(invoice: Invoice, client: Client, businessName: string, currency: string): string {
  const money = (cents: number): string => escapeHtml(formatMoney(cents, currency));
  const rows = invoice.items
    .map(
      (item) => `
      <tr>
        <td>${escapeHtml(item.description)}</td>
        <td class="num">${formatQuantity(item.qtyMilli)}</td>
        <td class="num">${money(item.unitCents)}</td>
        <td class="num">${money(lineTotal(item.qtyMilli, item.unitCents))}</td>
      </tr>`,
    )
    .join("");
  const status = invoice.overdue ? "overdue" : invoice.status;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(invoice.number)} - ${escapeHtml(businessName)}</title>
<style>
  body { font: 15px/1.5 system-ui, "Segoe UI", sans-serif; color: #1c1b19; margin: 0; background: #f4f2ec; }
  .sheet { max-width: 760px; margin: 32px auto; background: #fff; padding: 56px; border: 1px solid #e3dfd3; }
  header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 40px; }
  h1 { font: 600 28px/1.2 Georgia, serif; margin: 0; }
  .number { font: 600 20px/1.2 Georgia, serif; color: #8a6a22; text-align: right; }
  .status { text-transform: uppercase; letter-spacing: .1em; font-size: 12px; color: #6b675d; text-align: right; }
  .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin-bottom: 32px; }
  .label { text-transform: uppercase; letter-spacing: .08em; font-size: 11px; color: #6b675d; margin-bottom: 4px; }
  table { width: 100%; border-collapse: collapse; }
  th { text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: .08em; color: #6b675d; }
  th, td { padding: 10px 6px; border-bottom: 1px solid #e3dfd3; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .totals { margin: 20px 0 0 auto; width: 280px; }
  .totals td { border: 0; padding: 4px 6px; }
  .totals .total td { border-top: 2px solid #1c1b19; font-weight: 700; font-size: 17px; padding-top: 10px; }
  .notes { margin-top: 36px; color: #4a4740; }
  @media print { body { background: #fff; } .sheet { margin: 0; border: 0; padding: 0; max-width: none; } }
</style>
</head>
<body>
<div class="sheet">
  <header>
    <h1>${escapeHtml(businessName)}</h1>
    <div>
      <div class="number">${escapeHtml(invoice.number)}</div>
      <div class="status">${escapeHtml(status)}</div>
    </div>
  </header>
  <div class="meta">
    <div>
      <div class="label">Billed to</div>
      <strong>${escapeHtml(client.name)}</strong><br>
      ${multiline(client.address)}${client.address && client.email ? "<br>" : ""}${escapeHtml(client.email)}
    </div>
    <div>
      <div class="label">Issued</div>${escapeHtml(invoice.issueDate)}
      <div class="label" style="margin-top: 12px">Due</div>${escapeHtml(invoice.dueDate)}
    </div>
  </div>
  <table>
    <thead><tr><th>Description</th><th class="num">Qty</th><th class="num">Unit price</th><th class="num">Amount</th></tr></thead>
    <tbody>${rows}
    </tbody>
  </table>
  <table class="totals">
    <tr><td>Subtotal</td><td class="num">${money(invoice.subtotal)}</td></tr>
    <tr><td>Tax (${formatPercent(invoice.taxBps)})</td><td class="num">${money(invoice.tax)}</td></tr>
    <tr class="total"><td>Total</td><td class="num">${money(invoice.total)}</td></tr>
  </table>
  ${invoice.notes ? `<p class="notes">${multiline(invoice.notes)}</p>` : ""}
</div>
</body>
</html>
`;
}
