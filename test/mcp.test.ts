import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { after, test } from "node:test";
import { createMcpHandler, INVALID_PARAMS, INVALID_REQUEST, METHOD_NOT_FOUND } from "../src/mcp";
import { Store } from "../src/store";

const TODAY = "2026-03-15";
const store = new Store(":memory:");
const handle = createMcpHandler(store, { now: () => new Date(`${TODAY}T12:00:00Z`) });
after(() => store.close());

type Result = {
  content: { type: string; text: string }[];
  structuredContent: Record<string, any>;
  isError?: boolean;
};

let nextId = 1;
function request(method: string, params?: unknown) {
  return handle({ jsonrpc: "2.0", id: nextId++, method, params }) as Record<string, any>;
}

function call(name: string, args: Record<string, unknown> = {}): Result {
  const reply = request("tools/call", { name, arguments: args });
  assert.equal(reply.error, undefined, JSON.stringify(reply.error));
  return reply.result as Result;
}

test("initialize agrees a protocol version and advertises tools", () => {
  const known = request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  assert.equal(known.result.protocolVersion, "2025-03-26");
  assert.deepEqual(known.result.capabilities, { tools: { listChanged: false } });
  assert.equal(known.result.serverInfo.name, "tally");

  const unknown = request("initialize", { protocolVersion: "1999-01-01" });
  assert.equal(unknown.result.protocolVersion, "2025-06-18");
});

test("notifications get no reply, and ping gets an empty one", () => {
  assert.equal(handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  assert.deepEqual(request("ping").result, {});
});

test("tools/list describes every tool with a closed JSON schema and honest hints", () => {
  const { tools } = request("tools/list").result as { tools: Record<string, any>[] };
  assert.deepEqual(tools.map((t) => t.name), [
    "get_summary", "list_clients", "create_client", "list_invoices", "get_invoice", "create_invoice", "set_invoice_status",
  ]);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(typeof tool.description, "string");
    assert.equal("run" in tool, false);
  }
  const hint = (name: string) => tools.find((t) => t.name === name)!.annotations;
  assert.equal(hint("list_invoices").readOnlyHint, true);
  assert.equal(hint("set_invoice_status").destructiveHint, true);
});

test("an assistant can add a client, draft, send and get paid", () => {
  const { client } = call("create_client", { name: "Northwind", email: "ap@northwind.test" }).structuredContent;
  assert.match(call("list_clients").content[0].text, /Northwind <ap@northwind\.test>/);

  // Numbers where strings are expected are accepted; dates default sensibly.
  const drafted = call("create_invoice", {
    clientId: client.id,
    taxRate: 10,
    items: [{ description: "Design", quantity: 1.5, unitPrice: "120.00" }, { description: "Hosting", quantity: "3", unitPrice: 9.99 }],
  });
  const invoice = drafted.structuredContent.invoice;
  assert.equal(invoice.number, "INV-0001");
  assert.equal(invoice.issueDate, TODAY);
  assert.equal(invoice.dueDate, "2026-04-14");
  assert.equal(invoice.total, 23097); // (18000 + 2997) * 1.10, rounded to the cent
  assert.match(drafted.content[0].text, /total \$230\.97/);

  assert.equal(call("set_invoice_status", { id: invoice.id, status: "sent" }).structuredContent.invoice.status, "sent");
  assert.match(call("get_summary").content[0].text, /Outstanding \$230\.97 across 1 invoice/);
  assert.equal(call("set_invoice_status", { id: invoice.id, status: "paid" }).structuredContent.invoice.paidAt, TODAY);
  assert.equal(call("get_summary").structuredContent.paidThisMonth, 23097);
});

test("list_invoices filters by status, client and overdue", () => {
  const { client } = call("create_client", { name: "Contoso" }).structuredContent;
  const late = call("create_invoice", {
    clientId: client.id, issueDate: "2026-01-01", dueDate: "2026-02-01",
    items: [{ description: "Audit", quantity: "1", unitPrice: "500" }],
  }).structuredContent.invoice;
  call("set_invoice_status", { id: late.id, status: "sent" });

  const overdue = call("list_invoices", { overdue: true }).structuredContent.invoices;
  assert.deepEqual(overdue.map((i: { id: number }) => i.id), [late.id]);
  assert.equal(call("list_invoices", { status: "paid" }).structuredContent.invoices.length, 1);
  assert.equal(call("list_invoices", { clientId: client.id }).structuredContent.invoices.length, 1);
  assert.match(call("list_invoices", { status: "void" }).content[0].text, /No matching invoices/);
});

test("mistakes the model can fix come back as tool errors it can read", () => {
  const invalid = call("create_invoice", { clientId: 1, items: [{ description: "", quantity: "0", unitPrice: "abc" }] });
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /items\[0\]\.description is required/);
  assert.match(invalid.content[0].text, /items\[0\]\.unitPrice must be an amount/);

  const missing = call("get_invoice", { id: 999 });
  assert.equal(missing.isError, true);
  assert.equal(missing.content[0].text, "Invoice not found.");

  const paid = call("list_invoices", { status: "paid" }).structuredContent.invoices[0];
  const final = call("set_invoice_status", { id: paid.id, status: "void" });
  assert.equal(final.isError, true);
  assert.match(final.content[0].text, /^A paid invoice cannot become void\.$/);
});

test("protocol mistakes are JSON-RPC errors", () => {
  assert.equal(request("tools/call", { name: "drop_tables" }).error.code, INVALID_PARAMS);
  assert.equal(request("tools/call", { name: "list_clients", arguments: [] }).error.code, INVALID_PARAMS);
  assert.equal(request("resources/list").error.code, METHOD_NOT_FOUND);
  assert.equal((handle({ id: 1, method: "ping" }) as Record<string, any>).error.code, INVALID_REQUEST);
  assert.equal(handle({ jsonrpc: "2.0", id: 9, result: {} }), null);
});

test("speaks newline-delimited JSON over stdio", async () => {
  const child = spawn(process.execPath, ["--import", "tsx", "src/mcp-main.ts"], {
    env: { ...process.env, DATABASE_PATH: ":memory:" },
  });
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  child.stdin.write("{not json\n");
  child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_clients" } }));
  await new Promise((resolve) => child.on("close", resolve));

  const replies = out.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(replies.length, 3);
  assert.equal(replies[0].result.serverInfo.name, "tally");
  assert.equal(replies[1].error.code, -32700);
  assert.equal(replies[2].result.content[0].text, "No clients yet.");
});
