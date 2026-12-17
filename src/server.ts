import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { parseMoney, parseQuantity } from "./money";
import { renderInvoice } from "./print";
import { ConflictError, NotFoundError, type Client, type Item, type NewInvoice, type Status, type Store } from "./store";
import { Checker, isRecord, ValidationError } from "./validate";

const PAGE = new URL("../public/index.html", import.meta.url);
const MAX_BODY = 64 * 1024;
export const STATUSES: readonly Status[] = ["draft", "sent", "paid", "void"];

export interface AppOptions {
  businessName?: string;
  currency?: string;
  // Injected so tests can pin the date that decides what counts as overdue.
  now?: () => Date;
}

class HttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, type: string, body: string | Buffer): void {
  res.writeHead(status, { "content-type": `${type}; charset=utf-8`, "x-content-type-options": "nosniff" });
  res.end(body);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  send(res, status, "application/json", JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > MAX_BODY) throw new HttpError(413, "request body is too large");
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "body must be valid JSON");
  }
  if (!isRecord(body)) throw new HttpError(400, "body must be a JSON object");
  return body;
}

export function parseClient(body: Record<string, unknown>): Omit<Client, "id"> {
  const check = new Checker(body);
  const client = {
    name: check.text("name", 120),
    email: check.text("email", 200, false),
    address: check.text("address", 500, false),
  };
  if (client.email !== "" && !/^[^@\s]+@[^@\s]+$/.test(client.email)) check.fail("email", "must be an email address");
  check.done();
  return client;
}

export function parseInvoice(body: Record<string, unknown>): NewInvoice {
  const check = new Checker(body);
  const clientId = check.integer("clientId", 1, Number.MAX_SAFE_INTEGER);
  const issueDate = check.date("issueDate");
  const dueDate = check.date("dueDate");
  const taxBps = check.parsed("taxRate", parseMoney, 0);
  const notes = check.text("notes", 2000, false);
  if (taxBps > 10000) check.fail("taxRate", "must be 100 or less");
  if (issueDate !== "" && dueDate !== "" && dueDate < issueDate) check.fail("dueDate", "must not be before the issue date");

  const items: Item[] = [];
  const lines = body.items;
  if (!Array.isArray(lines) || lines.length === 0 || lines.length > 100) {
    check.fail("items", "must have between 1 and 100 lines");
  } else {
    lines.forEach((raw: unknown, index: number) => {
      const line = new Checker(isRecord(raw) ? raw : {}, check.errors, `items[${index}].`);
      const item = {
        description: line.text("description", 200),
        qtyMilli: line.parsed("quantity", parseQuantity),
        unitCents: line.parsed("unitPrice", parseMoney),
      };
      if (item.qtyMilli === 0 && !line.failed("quantity")) line.fail("quantity", "must be more than zero");
      items.push(item);
    });
  }
  check.done();
  return { clientId, issueDate, dueDate, taxBps, notes, items };
}

function parseStatus(body: Record<string, unknown>): Status {
  const status = STATUSES.find((candidate) => candidate === body.status);
  if (!status) throw new ValidationError({ status: `must be one of ${STATUSES.join(", ")}` });
  return status;
}

// Build the HTTP server around a store. The caller decides when to listen.
export function createApp(store: Store, options: AppOptions = {}): Server {
  const businessName = options.businessName ?? "Your Business";
  const currency = options.currency ?? "USD";
  const today = (): string => (options.now?.() ?? new Date()).toISOString().slice(0, 10);

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";
    const expect = (...allowed: string[]): void => {
      if (!allowed.includes(method)) throw new HttpError(405, "method not allowed");
    };
    let match: RegExpExecArray | null;

    if (pathname === "/") {
      expect("GET");
      return send(res, 200, "text/html", await readFile(PAGE));
    }
    if (pathname === "/api/summary") {
      expect("GET");
      return json(res, 200, { ...store.summary(today()), businessName, currency });
    }
    if (pathname === "/api/clients") {
      expect("GET", "POST");
      if (method === "GET") return json(res, 200, store.listClients());
      return json(res, 201, store.createClient(parseClient(await readJson(req))));
    }
    if (pathname === "/api/invoices") {
      expect("GET", "POST");
      if (method === "GET") return json(res, 200, store.listInvoices(today()));
      return json(res, 201, store.createInvoice(parseInvoice(await readJson(req)), today()));
    }
    if ((match = /^\/api\/invoices\/(\d{1,15})$/.exec(pathname))) {
      expect("GET");
      return json(res, 200, store.getInvoice(Number(match[1]), today()));
    }
    if ((match = /^\/api\/invoices\/(\d{1,15})\/status$/.exec(pathname))) {
      expect("POST");
      const status = parseStatus(await readJson(req));
      return json(res, 200, store.setStatus(Number(match[1]), status, today()));
    }
    if ((match = /^\/invoices\/(\d{1,15})\/print$/.exec(pathname))) {
      expect("GET");
      const invoice = store.getInvoice(Number(match[1]), today());
      const page = renderInvoice(invoice, store.getClient(invoice.clientId), businessName, currency);
      return send(res, 200, "text/html", page);
    }
    throw new HttpError(404, "not found");
  }

  return createServer((req, res) => {
    route(req, res).catch((error: unknown) => {
      if (error instanceof ValidationError) return json(res, 400, { error: error.message, fields: error.fields });
      if (error instanceof HttpError) return json(res, error.status, { error: error.message });
      if (error instanceof NotFoundError) return json(res, 404, { error: error.message });
      if (error instanceof ConflictError) return json(res, 409, { error: error.message });
      console.error(error);
      json(res, 500, { error: "internal server error" });
    });
  });
}
