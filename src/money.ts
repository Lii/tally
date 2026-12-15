// Money is held as integer cents, quantities as integer thousandths and tax
// rates as basis points, so totals never pick up floating point error.

export interface Totals {
  subtotal: number;
  tax: number;
  total: number;
}

// "12.5" -> 1250. Also used for percentages: "8.25" -> 825 basis points.
export function parseMoney(input: string): number {
  const match = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(input.trim());
  if (!match) throw new RangeError("must be an amount like 12.50");
  return Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
}

// "1.5" -> 1500 thousandths.
export function parseQuantity(input: string): number {
  const match = /^(\d{1,7})(?:\.(\d{1,3}))?$/.exec(input.trim());
  if (!match) throw new RangeError("must be a quantity like 1 or 2.5");
  return Number(match[1]) * 1000 + Number((match[2] ?? "").padEnd(3, "0"));
}

export function formatMoney(cents: number, currency = "USD"): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(cents / 100);
}

export function formatQuantity(milli: number): string {
  return String(milli / 1000);
}

export function formatPercent(bps: number): string {
  return `${bps / 100}%`;
}

// Each line is rounded to the cent on its own, the way it prints on the invoice.
export function lineTotal(qtyMilli: number, unitCents: number): number {
  return Math.round((qtyMilli * unitCents) / 1000);
}

export function invoiceTotals(lines: readonly { qtyMilli: number; unitCents: number }[], taxBps: number): Totals {
  const subtotal = lines.reduce((sum, line) => sum + lineTotal(line.qtyMilli, line.unitCents), 0);
  const tax = Math.round((subtotal * taxBps) / 10000);
  return { subtotal, tax, total: subtotal + tax };
}
