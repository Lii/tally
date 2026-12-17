// A Model Context Protocol server for tally, so an AI assistant (Claude Desktop,
// Claude Code, Cursor and others) can read and write invoices on the owner's behalf.
//
// The protocol is JSON-RPC 2.0, one message per line over stdin and stdout. It is
// implemented here directly from the specification rather than through an SDK:
// the surface tally needs is small, and every rule it follows is visible below.

import { formatMoney, formatPercent, formatQuantity } from "./money";
import { parseClient, parseInvoice, STATUSES } from "./server";
import { ConflictError, NotFoundError, type Invoice, type Status, type Store } from "./store";
import { isRecord, ValidationError } from "./validate";

export const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
const LATEST = PROTOCOL_VERSIONS[0];

// Standard JSON-RPC error codes.
export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

type Id = string | number;
type Json = Record<string, unknown>;

export interface McpOptions {
  currency?: string;
  // Injected so tests can pin "today", "overdue" and default due dates.
  now?: () => Date;
  version?: string;
}

interface ToolResult {
  content: { type: "text"; text: string }[];
  structuredContent?: Json;
  isError?: boolean;
}

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Json;
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint: false };
  run(args: Json): ToolResult;
}

class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
  }
}

const object = (properties: Json, required: string[] = []): Json => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const ID = { type: "integer", minimum: 1, description: "The invoice's id (not its INV- number)." };
const DATE = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "A date like 2026-01-31." };

function addDays(date: string, days: number): string {
  const time = new Date(`${date}T00:00:00Z`).getTime() + days * 86_400_000;
  return new Date(time).toISOString().slice(0, 10);
}

// Assistants often send 2.5 where the HTTP API expects "2.5". Accept both,
// and leave anything else for the validator to reject with a clear message.
function textOrNumber(value: unknown): unknown {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : value;
}

export function createMcpHandler(store: Store, options: McpOptions = {}) {
  const currency = options.currency ?? "USD";
  const today = (): string => (options.now?.() ?? new Date()).toISOString().slice(0, 10);
  const money = (cents: number) => formatMoney(cents, currency);

  const ok = (text: string, structuredContent: Json): ToolResult => ({
    content: [{ type: "text", text }],
    structuredContent,
  });

  function describe(invoice: Invoice): string {
    const state = invoice.overdue ? "sent, overdue" : invoice.status;
    const lines = invoice.items.map(
      (item) => `  - ${item.description}: ${formatQuantity(item.qtyMilli)} x ${money(item.unitCents)}`,
    );
    return [
      `${invoice.number} for ${invoice.clientName} (${state}), id ${invoice.id}`,
      `Issued ${invoice.issueDate}, due ${invoice.dueDate}${invoice.paidAt ? `, paid ${invoice.paidAt}` : ""}`,
      ...lines,
      `Subtotal ${money(invoice.subtotal)}, tax ${formatPercent(invoice.taxBps)} ${money(invoice.tax)}, total ${money(invoice.total)}`,
    ].join("\n");
  }

  const tools: Tool[] = [
    {
      name: "get_summary",
      title: "Money owed and paid",
      description: "How much is outstanding, how much of it is overdue, and what was paid this month.",
      inputSchema: object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
      run() {
        const s = store.summary(today());
        return ok(
          `Outstanding ${money(s.outstanding)} across ${s.openCount} invoice(s). ` +
            `Overdue ${money(s.overdue)} across ${s.overdueCount}. Paid this month ${money(s.paidThisMonth)}.`,
          { ...s, currency, today: today() },
        );
      },
    },
    {
      name: "list_clients",
      title: "List clients",
      description: "Every client, with the id needed to invoice them.",
      inputSchema: object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
      run() {
        const clients = store.listClients();
        const text = clients.length === 0
          ? "No clients yet."
          : clients.map((c) => `${c.id}: ${c.name}${c.email ? ` <${c.email}>` : ""}`).join("\n");
        return ok(text, { clients });
      },
    },
    {
      name: "create_client",
      title: "Add a client",
      description: "Add a client who can then be invoiced.",
      inputSchema: object(
        {
          name: { type: "string", maxLength: 120 },
          email: { type: "string", maxLength: 200 },
          address: { type: "string", maxLength: 500, description: "Postal address; may span lines." },
        },
        ["name"],
      ),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      run(args) {
        const client = store.createClient(parseClient(args));
        return ok(`Added ${client.name} as client ${client.id}.`, { client });
      },
    },
    {
      name: "list_invoices",
      title: "List invoices",
      description: "Invoices, newest first. Filter by status, or ask only for overdue ones.",
      inputSchema: object({
        status: { type: "string", enum: [...STATUSES] },
        overdue: { type: "boolean", description: "Only sent invoices past their due date." },
        clientId: { type: "integer", minimum: 1 },
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      run(args) {
        const { status, overdue, clientId } = args;
        if (status !== undefined && !STATUSES.some((s) => s === status)) {
          throw new ValidationError({ status: `must be one of ${STATUSES.join(", ")}` });
        }
        const invoices = store
          .listInvoices(today())
          .filter((i) => status === undefined || i.status === status)
          .filter((i) => overdue !== true || i.overdue)
          .filter((i) => clientId === undefined || i.clientId === clientId);
        const text = invoices.length === 0
          ? "No matching invoices."
          : invoices
              .map((i) => `${i.number} (id ${i.id}) ${i.clientName}: ${money(i.total)}, ${i.overdue ? "overdue" : i.status}, due ${i.dueDate}`)
              .join("\n");
        return ok(text, { invoices });
      },
    },
    {
      name: "get_invoice",
      title: "Read an invoice",
      description: "One invoice in full: its lines, totals and status.",
      inputSchema: object({ id: ID }, ["id"]),
      annotations: { readOnlyHint: true, openWorldHint: false },
      run(args) {
        const invoice = store.getInvoice(requireId(args), today());
        return ok(describe(invoice), { invoice });
      },
    },
    {
      name: "create_invoice",
      title: "Draft an invoice",
      description:
        "Create a draft invoice for a client. Amounts are decimal strings in the business's currency " +
        '("120.00"), quantities may be fractional ("1.5" hours). Nothing is sent: the invoice stays a ' +
        "draft until set_invoice_status marks it sent.",
      inputSchema: object(
        {
          clientId: { type: "integer", minimum: 1 },
          issueDate: { ...DATE, description: "Defaults to today." },
          dueDate: { ...DATE, description: "Defaults to 30 days after the issue date." },
          taxRate: { type: "string", description: 'Percentage, like "8.25". Defaults to 0.' },
          notes: { type: "string", maxLength: 2000 },
          items: {
            type: "array",
            minItems: 1,
            maxItems: 100,
            items: object(
              {
                description: { type: "string", maxLength: 200 },
                quantity: { type: "string", description: 'Like "1" or "2.5".' },
                unitPrice: { type: "string", description: 'Like "120.00".' },
              },
              ["description", "quantity", "unitPrice"],
            ),
          },
        },
        ["clientId", "items"],
      ),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      run(args) {
        const issueDate = typeof args.issueDate === "string" ? args.issueDate : today();
        const body: Json = {
          ...args,
          issueDate,
          dueDate: args.dueDate ?? (/^\d{4}-\d{2}-\d{2}$/.test(issueDate) ? addDays(issueDate, 30) : undefined),
          taxRate: textOrNumber(args.taxRate),
          items: Array.isArray(args.items)
            ? args.items.map((line) =>
                isRecord(line) ? { ...line, quantity: textOrNumber(line.quantity), unitPrice: textOrNumber(line.unitPrice) } : line,
              )
            : args.items,
        };
        const invoice = store.createInvoice(parseInvoice(body), today());
        return ok(`Drafted ${invoice.number}.\n${describe(invoice)}`, { invoice });
      },
    },
    {
      name: "set_invoice_status",
      title: "Send, mark paid or void an invoice",
      description:
        "Move an invoice forward: draft to sent, sent to paid, or either to void. Paid and void are final, " +
        "so confirm with the user before marking an invoice paid or void.",
      inputSchema: object({ id: ID, status: { type: "string", enum: ["sent", "paid", "void"] } }, ["id", "status"]),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      run(args) {
        const status = (["sent", "paid", "void"] as const).find((s) => s === args.status);
        if (!status) throw new ValidationError({ status: "must be sent, paid or void" });
        const invoice = store.setStatus(requireId(args), status as Status, today());
        return ok(`${invoice.number} is now ${invoice.status}.`, { invoice });
      },
    },
  ];

  function requireId(args: Json): number {
    const id = args.id;
    if (typeof id !== "number" || !Number.isInteger(id) || id < 1) throw new ValidationError({ id: "must be a whole number" });
    return id;
  }

  // Problems the assistant can fix are returned as tool results with isError set,
  // so the model sees them and can retry. Only protocol mistakes are JSON-RPC errors.
  function callTool(params: Json): ToolResult {
    const tool = tools.find((candidate) => candidate.name === params.name);
    if (!tool) throw new RpcError(INVALID_PARAMS, `unknown tool: ${String(params.name)}`);
    const args = params.arguments ?? {};
    if (!isRecord(args)) throw new RpcError(INVALID_PARAMS, "arguments must be an object");
    try {
      return tool.run(args);
    } catch (error) {
      const failure = (text: string, details: Json): ToolResult => ({
        content: [{ type: "text", text }],
        structuredContent: details,
        isError: true,
      });
      if (error instanceof ValidationError) {
        const list = Object.entries(error.fields).map(([field, message]) => `${field} ${message}`);
        return failure(`Invalid input: ${list.join("; ")}.`, { fields: error.fields });
      }
      if (error instanceof NotFoundError || error instanceof ConflictError) {
        return failure(`${error.message[0].toUpperCase()}${error.message.slice(1)}.`, { error: error.message });
      }
      throw error;
    }
  }

  function dispatch(method: string, params: Json): unknown {
    switch (method) {
      case "initialize": {
        const requested = params.protocolVersion;
        const protocolVersion = PROTOCOL_VERSIONS.find((v) => v === requested) ?? LATEST;
        return {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "tally", title: "tally invoicing", version: options.version ?? "0.1.0" },
          instructions:
            "Invoices for a small business. Amounts are in " + currency + ". Read before writing, " +
            "and confirm with the user before marking anything sent, paid or void.",
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return { tools: tools.map(({ run: _run, ...tool }) => tool) };
      case "tools/call":
        return callTool(params);
      default:
        throw new RpcError(METHOD_NOT_FOUND, `method not found: ${method}`);
    }
  }

  // One parsed JSON-RPC message in, the response out, or null when none is owed
  // (notifications, and responses to requests this server never makes).
  return function handle(message: unknown): Json | null {
    if (!isRecord(message) || message.jsonrpc !== "2.0") {
      return failure(null, new RpcError(INVALID_REQUEST, "not a JSON-RPC 2.0 message"));
    }
    const { id, method, params } = message;
    const isRequest = typeof id === "string" || (typeof id === "number" && Number.isInteger(id));
    if (typeof method !== "string") {
      return "result" in message || "error" in message ? null : failure(isRequest ? id : null, new RpcError(INVALID_REQUEST, "method is required"));
    }
    if (!isRequest) return null; // A notification, such as notifications/initialized.
    if (params !== undefined && !isRecord(params)) {
      return failure(id, new RpcError(INVALID_PARAMS, "params must be an object"));
    }
    try {
      return { jsonrpc: "2.0", id, result: dispatch(method, params ?? {}) };
    } catch (error) {
      if (error instanceof RpcError) return failure(id, error);
      // Never leak internals to the client; the details go to stderr for the owner.
      console.error(error);
      return failure(id, new RpcError(INTERNAL_ERROR, "internal error"));
    }
  };
}

function failure(id: Id | null, error: RpcError): Json {
  const body: Json = { code: error.code, message: error.message };
  if (error.data !== undefined) body.data = error.data;
  return { jsonrpc: "2.0", id, error: body };
}

// Frames messages as newline-delimited JSON. Stdout carries only protocol
// messages; anything else written there would corrupt the stream.
export function serveStdio(
  handle: (message: unknown) => Json | null,
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): Promise<void> {
  let buffer = "";
  const send = (reply: Json | null) => {
    if (reply !== null) output.write(`${JSON.stringify(reply)}\n`);
  };
  const line = (text: string) => {
    if (text.trim() === "") return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return send(failure(null, new RpcError(PARSE_ERROR, "invalid JSON")));
    }
    send(handle(message));
  };
  input.setEncoding("utf8");
  input.on("data", (chunk: string) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      line(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
    }
  });
  return new Promise((resolve) => {
    input.on("end", () => {
      line(buffer);
      resolve();
    });
  });
}
