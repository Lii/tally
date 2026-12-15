import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createApp } from "../src/server";
import { Store, type Client, type Invoice, type Summary } from "../src/store";

// The clock is pinned so "overdue" and "paid this month" are deterministic.
const TODAY = "2026-03-15";
const store = new Store(":memory:");
const server = createApp(store, { businessName: "Acme Studio", now: () => new Date(`${TODAY}T12:00:00Z`) });
let base = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
  store.close();
});

async function call<T>(path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const response = await fetch(base + path, body === undefined ? undefined : {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, data: (await response.json()) as T };
}

type Problem = { error: string; fields?: Record<string, string> };

const ITEMS = [
  { description: "Design", quantity: "1.5", unitPrice: "120.00" },
  { description: "Hosting", quantity: "3", unitPrice: "9.99" },
];

async function newClient(name = "Northwind"): Promise<Client> {
  return (await call<Client>("/api/clients", { name, email: "billing@example.com", address: "1 Main St\nSpringfield" })).data;
}

async function newInvoice(clientId: number, overrides: Record<string, unknown> = {}): Promise<Invoice> {
  const result = await call<Invoice>("/api/invoices", {
    clientId,
    issueDate: "2026-03-01",
    dueDate: "2026-03-31",
    taxRate: "8.25",
    items: ITEMS,
    ...overrides,
  });
  assert.equal(result.status, 201);
  return result.data;
}

test("serves the web page", async () => {
  const response = await fetch(base);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /<title>tally<\/title>/);
});

test("rejects a client without a name or with a bad email", async () => {
  const missing = await call<Problem>("/api/clients", {});
  assert.equal(missing.status, 400);
  assert.equal(missing.data.fields?.name, "is required");
  const email = await call<Problem>("/api/clients", { name: "X", email: "nope" });
  assert.equal(email.data.fields?.email, "must be an email address");
});

test("creates an invoice with exact totals and a sequential number", async () => {
  const client = await newClient();
  const first = await newInvoice(client.id);
  assert.equal(first.number, "INV-0001");
  assert.equal(first.status, "draft");
  assert.equal(first.clientName, "Northwind");
  assert.deepEqual([first.subtotal, first.tax, first.total], [20997, 1732, 22729]);
  assert.deepEqual(first.items[0], { description: "Design", qtyMilli: 1500, unitCents: 12000 });
  const second = await newInvoice(client.id);
  assert.equal(second.number, "INV-0002");
});

test("reports every invalid field at once", async () => {
  const client = await newClient("Validation Co");
  const result = await call<Problem>("/api/invoices", {
    clientId: client.id,
    issueDate: "2026-03-10",
    dueDate: "2026-03-01",
    taxRate: "250",
    items: [{ description: "", quantity: "abc", unitPrice: "-1" }, { description: "Free", quantity: "0", unitPrice: "1" }],
  });
  assert.equal(result.status, 400);
  assert.deepEqual(Object.keys(result.data.fields ?? {}).sort(), [
    "dueDate",
    "items[0].description",
    "items[0].quantity",
    "items[0].unitPrice",
    "items[1].quantity",
    "taxRate",
  ]);
  const empty = await call<Problem>("/api/invoices", { clientId: client.id, issueDate: "2026-02-30", dueDate: "2026-03-01", items: [] });
  assert.equal(empty.data.fields?.items, "must have between 1 and 100 lines");
  assert.equal(empty.data.fields?.issueDate, "must be a date like 2026-01-31");
});

test("a failed invoice does not use up a number", async () => {
  const before = (await call<Invoice[]>("/api/invoices")).data.length;
  const missing = await call<Problem>("/api/invoices", { clientId: 9999, issueDate: "2026-03-01", dueDate: "2026-03-31", items: ITEMS });
  assert.equal(missing.status, 404);
  const client = await newClient("Sequence Co");
  const next = await newInvoice(client.id);
  assert.equal(next.number, `INV-${String(before + 1).padStart(4, "0")}`);
});

test("status only moves forward", async () => {
  const client = await newClient("Status Co");
  const invoice = await newInvoice(client.id);
  const path = `/api/invoices/${invoice.id}/status`;
  assert.equal((await call<Problem>(path, { status: "paid" })).status, 409);
  assert.equal((await call<Problem>(path, { status: "shipped" })).status, 400);
  assert.equal((await call<Invoice>(path, { status: "sent" })).data.status, "sent");
  const paid = (await call<Invoice>(path, { status: "paid" })).data;
  assert.equal(paid.status, "paid");
  assert.equal(paid.paidAt, TODAY);
  assert.equal((await call<Problem>(path, { status: "void" })).status, 409);
  assert.equal((await call<Problem>("/api/invoices/9999/status", { status: "sent" })).status, 404);
});

test("flags overdue invoices and totals them in the summary", async () => {
  const client = await newClient("Late Co");
  const late = await newInvoice(client.id, { issueDate: "2026-02-01", dueDate: "2026-03-01" });
  const current = await newInvoice(client.id, { dueDate: TODAY });
  for (const invoice of [late, current]) await call(`/api/invoices/${invoice.id}/status`, { status: "sent" });

  const invoices = (await call<Invoice[]>("/api/invoices")).data;
  assert.equal(invoices.find((invoice) => invoice.id === late.id)?.overdue, true);
  assert.equal(invoices.find((invoice) => invoice.id === current.id)?.overdue, false);

  const sum = (list: Invoice[]): number => list.reduce((total, invoice) => total + invoice.total, 0);
  const sent = invoices.filter((invoice) => invoice.status === "sent");
  const summary = (await call<Summary & { currency: string; businessName: string }>("/api/summary")).data;
  assert.equal(summary.outstanding, sum(sent));
  assert.equal(summary.openCount, sent.length);
  assert.equal(summary.overdue, late.total);
  assert.equal(summary.overdueCount, 1);
  assert.equal(summary.paidThisMonth, sum(invoices.filter((invoice) => invoice.status === "paid")));
  assert.equal(summary.currency, "USD");
  assert.equal(summary.businessName, "Acme Studio");
});

test("the printable invoice escapes everything a user typed", async () => {
  const client = await newClient("<script>alert(1)</script>");
  const invoice = await newInvoice(client.id, {
    notes: "Thanks & <b>regards</b>",
    items: [{ description: "<img src=x onerror=alert(1)>", quantity: "1", unitPrice: "10" }],
  });
  const response = await fetch(`${base}/invoices/${invoice.id}/print`);
  const page = await response.text();
  assert.equal(response.status, 200);
  assert.ok(page.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(page.includes("&lt;img src=x onerror=alert(1)&gt;"));
  assert.ok(page.includes("Thanks &amp; &lt;b&gt;regards&lt;/b&gt;"));
  assert.ok(!page.includes("<script>"));
  assert.ok(!page.includes("<img"));
  assert.ok(page.includes(invoice.number));
  assert.ok(page.includes("Acme Studio"));
  assert.ok(page.includes("$10.83"));
});

test("unknown routes and wrong methods", async () => {
  assert.equal((await call<Problem>("/api/nope")).status, 404);
  assert.equal((await call<Problem>("/api/invoices/abc")).status, 404);
  assert.equal((await call<Problem>("/api/summary", {})).status, 405);
  const response = await fetch(`${base}/api/clients`, { method: "POST", body: "not json" });
  assert.equal(response.status, 400);
});
