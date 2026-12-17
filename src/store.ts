import { DatabaseSync } from "node:sqlite";
import { invoiceTotals } from "./money";

export type Status = "draft" | "sent" | "paid" | "void";

export interface Client {
  id: number;
  name: string;
  email: string;
  address: string;
}

export interface Item {
  description: string;
  qtyMilli: number;
  unitCents: number;
}

export interface NewInvoice {
  clientId: number;
  issueDate: string;
  dueDate: string;
  taxBps: number;
  notes: string;
  items: Item[];
}

export interface Invoice extends NewInvoice {
  id: number;
  number: string;
  clientName: string;
  status: Status;
  paidAt: string | null;
  subtotal: number;
  tax: number;
  total: number;
  overdue: boolean;
}

export interface Summary {
  outstanding: number;
  overdue: number;
  paidThisMonth: number;
  openCount: number;
  overdueCount: number;
}

export class NotFoundError extends Error {}
export class ConflictError extends Error {}

// An invoice only moves forward: a paid or void invoice is final.
const TRANSITIONS: Record<Status, readonly Status[]> = {
  draft: ["sent", "void"],
  sent: ["paid", "void"],
  paid: [],
  void: [],
};

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS clients (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS invoices (
    id INTEGER PRIMARY KEY,
    number TEXT NOT NULL UNIQUE,
    client_id INTEGER NOT NULL REFERENCES clients (id),
    issue_date TEXT NOT NULL,
    due_date TEXT NOT NULL,
    tax_bps INTEGER NOT NULL CHECK (tax_bps BETWEEN 0 AND 10000),
    notes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'paid', 'void')),
    paid_at TEXT
  );
  CREATE TABLE IF NOT EXISTS items (
    invoice_id INTEGER NOT NULL REFERENCES invoices (id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    description TEXT NOT NULL,
    qty_milli INTEGER NOT NULL CHECK (qty_milli > 0),
    unit_cents INTEGER NOT NULL CHECK (unit_cents >= 0),
    PRIMARY KEY (invoice_id, position)
  );
  CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
  INSERT OR IGNORE INTO counters (name, value) VALUES ('invoice', 0);
`;

const INVOICE_QUERY = `
  SELECT i.id, i.number, i.client_id AS clientId, c.name AS clientName, i.issue_date AS issueDate,
         i.due_date AS dueDate, i.tax_bps AS taxBps, i.notes, i.status, i.paid_at AS paidAt
  FROM invoices i JOIN clients c ON c.id = i.client_id
`;

const ITEM_QUERY = "SELECT invoice_id AS invoiceId, description, qty_milli AS qtyMilli, unit_cents AS unitCents FROM items";

type InvoiceRow = Omit<Invoice, "items" | "subtotal" | "tax" | "total" | "overdue">;
type ItemRow = Item & { invoiceId: number };

function build(row: InvoiceRow, rows: readonly ItemRow[], today: string): Invoice {
  const items = rows.map(({ description, qtyMilli, unitCents }) => ({ description, qtyMilli, unitCents }));
  return {
    ...row,
    items,
    ...invoiceTotals(items, row.taxBps),
    overdue: row.status === "sent" && row.dueDate < today,
  };
}

// All database access. Dates are ISO strings (YYYY-MM-DD), which sort correctly as text.
export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA foreign_keys = ON");
    // The web app and the MCP server may share one file: wait for a lock instead of failing.
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(SCHEMA);
  }

  createClient(input: Omit<Client, "id">): Client {
    return this.db
      .prepare("INSERT INTO clients (name, email, address) VALUES (?, ?, ?) RETURNING id, name, email, address")
      .get(input.name, input.email, input.address) as unknown as Client;
  }

  listClients(): Client[] {
    return this.db
      .prepare("SELECT id, name, email, address FROM clients ORDER BY name COLLATE NOCASE")
      .all() as unknown as Client[];
  }

  getClient(id: number): Client {
    const client = this.db.prepare("SELECT id, name, email, address FROM clients WHERE id = ?").get(id);
    if (!client) throw new NotFoundError("client not found");
    return client as unknown as Client;
  }

  // The number, the invoice and its lines are written in one transaction,
  // so a failure part way through leaves no gap in the numbering.
  createInvoice(input: NewInvoice, today: string): Invoice {
    this.getClient(input.clientId);
    let id: number;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const counter = this.db
        .prepare("UPDATE counters SET value = value + 1 WHERE name = 'invoice' RETURNING value")
        .get() as { value: number };
      const number = `INV-${String(counter.value).padStart(4, "0")}`;
      const row = this.db
        .prepare(
          "INSERT INTO invoices (number, client_id, issue_date, due_date, tax_bps, notes) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
        )
        .get(number, input.clientId, input.issueDate, input.dueDate, input.taxBps, input.notes) as { id: number };
      id = row.id;
      const insert = this.db.prepare(
        "INSERT INTO items (invoice_id, position, description, qty_milli, unit_cents) VALUES (?, ?, ?, ?, ?)",
      );
      input.items.forEach((item, position) => {
        insert.run(id, position, item.description, item.qtyMilli, item.unitCents);
      });
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.getInvoice(id, today);
  }

  getInvoice(id: number, today: string): Invoice {
    const row = this.db.prepare(`${INVOICE_QUERY} WHERE i.id = ?`).get(id) as unknown as InvoiceRow | undefined;
    if (!row) throw new NotFoundError("invoice not found");
    const items = this.db.prepare(`${ITEM_QUERY} WHERE invoice_id = ? ORDER BY position`).all(id);
    return build(row, items as unknown as ItemRow[], today);
  }

  listInvoices(today: string): Invoice[] {
    const rows = this.db.prepare(`${INVOICE_QUERY} ORDER BY i.id DESC`).all() as unknown as InvoiceRow[];
    const items = this.db.prepare(`${ITEM_QUERY} ORDER BY invoice_id, position`).all() as unknown as ItemRow[];
    const byInvoice = new Map<number, ItemRow[]>();
    for (const item of items) {
      const list = byInvoice.get(item.invoiceId);
      if (list) list.push(item);
      else byInvoice.set(item.invoiceId, [item]);
    }
    return rows.map((row) => build(row, byInvoice.get(row.id) ?? [], today));
  }

  setStatus(id: number, status: Status, today: string): Invoice {
    const invoice = this.getInvoice(id, today);
    if (!TRANSITIONS[invoice.status].includes(status)) {
      throw new ConflictError(`a ${invoice.status} invoice cannot become ${status}`);
    }
    this.db
      .prepare("UPDATE invoices SET status = ?, paid_at = ? WHERE id = ?")
      .run(status, status === "paid" ? today : null, id);
    return this.getInvoice(id, today);
  }

  summary(today: string): Summary {
    const month = today.slice(0, 7);
    const summary: Summary = { outstanding: 0, overdue: 0, paidThisMonth: 0, openCount: 0, overdueCount: 0 };
    for (const invoice of this.listInvoices(today)) {
      if (invoice.status === "sent") {
        summary.outstanding += invoice.total;
        summary.openCount += 1;
        if (invoice.overdue) {
          summary.overdue += invoice.total;
          summary.overdueCount += 1;
        }
      } else if (invoice.status === "paid" && invoice.paidAt?.startsWith(month)) {
        summary.paidThisMonth += invoice.total;
      }
    }
    return summary;
  }

  close(): void {
    this.db.close();
  }
}
