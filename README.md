# tally

[![CI](https://github.com/Lii/tally/actions/workflows/ci.yml/badge.svg)](https://github.com/Lii/tally/actions/workflows/ci.yml)

Invoicing for small businesses: keep a client list, raise invoices with line items and tax, track what has been sent, paid or gone overdue, and print a clean invoice to send.

It is a web app, a JSON API, an MCP server for AI assistants and a SQLite database in about 1,300 lines of TypeScript and HTML, with no runtime dependencies.

## What it does

- **Dashboard.** Outstanding, overdue and paid-this-month totals at a glance.
- **Invoices.** Line items with decimal quantities, a tax rate, notes, and a live total while you type.
- **Sequential numbering.** `INV-0001`, `INV-0002`, with no gaps and no reuse.
- **Status tracking.** Draft, sent, paid or void. Sent invoices past their due date are flagged overdue.
- **Printable invoices.** Each invoice has its own page that prints on one sheet.
- **Works with AI assistants.** An MCP server lets Claude, Cursor or any MCP client check what is owed, draft invoices and record payments.

## Run it

Requires Node.js 22.13 or newer (it uses the built-in `node:sqlite` module).

```sh
npm install
BUSINESS_NAME="Acme Studio" npm start
```

Then open http://localhost:3000.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on |
| `DATABASE_PATH` | `tally.db` | Where the SQLite file lives |
| `BUSINESS_NAME` | `Your Business` | Shown on the dashboard and on invoices |
| `CURRENCY` | `USD` | Any ISO 4217 code, used for formatting |

## API

| Method | Path | Result |
| --- | --- | --- |
| `GET` | `/api/summary` | Dashboard totals |
| `GET` `POST` | `/api/clients` | List or create clients |
| `GET` `POST` | `/api/invoices` | List or create invoices |
| `GET` | `/api/invoices/:id` | One invoice with its lines and totals |
| `POST` | `/api/invoices/:id/status` | Move an invoice to `sent`, `paid` or `void` |
| `GET` | `/invoices/:id/print` | The printable page |

```sh
curl -X POST localhost:3000/api/invoices -H 'content-type: application/json' -d '{
  "clientId": 1,
  "issueDate": "2026-03-01",
  "dueDate": "2026-03-31",
  "taxRate": "8.25",
  "items": [{ "description": "Design", "quantity": "1.5", "unitPrice": "120.00" }]
}'
```

Amounts go in as text (`"120.00"`) and come back as integer cents (`12000`). A request with several problems gets all of them back at once:

```json
{ "error": "validation failed", "fields": { "dueDate": "must not be before the issue date", "items[0].quantity": "must be a quantity like 1 or 2.5" } }
```

## Use it from an AI assistant

tally includes a [Model Context Protocol](https://modelcontextprotocol.io) server, so an assistant can work with the same invoices as the web app. Ask "who owes me money?" or "invoice Northwind for 6 hours of design at $120" and it calls the tools below.

Add it to Claude Desktop's `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "tally": {
      "command": "npx",
      "args": ["tsx", "/path/to/tally/src/mcp-main.ts"],
      "env": { "DATABASE_PATH": "/path/to/tally/tally.db" }
    }
  }
}
```

Or to Claude Code:

```sh
claude mcp add tally -e DATABASE_PATH=/path/to/tally/tally.db -- npx tsx /path/to/tally/src/mcp-main.ts
```

| Tool | What it does |
| --- | --- |
| `get_summary` | Outstanding, overdue and paid-this-month totals |
| `list_clients` / `create_client` | Read or add clients |
| `list_invoices` | Filter by status, client, or overdue only |
| `get_invoice` | One invoice with its lines and totals |
| `create_invoice` | Draft an invoice; dates default to today and 30 days later |
| `set_invoice_status` | Mark an invoice sent, paid or void |

Point `DATABASE_PATH` at the same file as the web app and both see the same data.

## Design notes

- **Money is never a float.** Amounts are integer cents, quantities are integer thousandths and tax rates are basis points. `0.1 + 0.2` problems cannot reach a total, and the browser preview uses the same integer arithmetic as the server so the two always agree.
- **Rounding is defined once.** Each line is rounded to the cent, lines are summed, then tax is applied to the subtotal and rounded once. That matches what is printed on the invoice.
- **Numbering is transactional.** The counter, the invoice and its lines are written in one `BEGIN IMMEDIATE` transaction. A failed insert rolls the counter back, so numbers stay sequential.
- **Status is a small state machine.** Draft can become sent or void, sent can become paid or void, and paid and void are final. Anything else is a `409`. "Overdue" is derived from the due date instead of being stored, so it can never be stale.
- **The database enforces the rules too.** Foreign keys are on, and `CHECK` constraints cover status values, tax range and positive quantities, so a bug in the application cannot write a bad row.
- **User text is always escaped.** The app page builds rows with DOM methods and `textContent`; the printable page is rendered on the server through a single `escapeHtml` function. A test creates a client named `<script>alert(1)</script>` and checks what comes out.
- **MCP from the spec, not an SDK.** The server is JSON-RPC 2.0 over stdin and stdout, written directly in `src/mcp.ts` with version negotiation, closed JSON schemas for every tool, and hints that mark reads as read-only and status changes as destructive. It reuses the HTTP API's validators, so an assistant cannot create anything the web app would reject.
- **Errors the model can fix are results, not crashes.** A bad amount or an illegal status change comes back as a tool result with `isError` and every field problem listed, so the assistant can correct itself and retry. Only protocol mistakes become JSON-RPC errors, and internal errors are logged to stderr without leaking details.
- **Drafts first.** `create_invoice` only ever makes drafts, and the tool descriptions ask the assistant to confirm before anything is marked paid or void.
- **Time is injected.** `createApp(store, { now })` takes a clock, so the overdue and monthly tests run against a fixed date instead of today.

## Layout

```
src/money.ts      parsing, formatting and totals in integer units
src/validate.ts   request validation that collects every error
src/store.ts      schema and all SQLite access
src/server.ts     routing and request parsing
src/print.ts      the printable invoice page
src/main.ts       web app entry point
src/mcp.ts        the MCP server: JSON-RPC handling and the tools
src/mcp-main.ts   MCP entry point over stdio
public/index.html the web app
test/             unit tests for money, end-to-end tests over HTTP and MCP
```

## Development

```sh
npm run typecheck
npm test
```

## Limits

Single user and no login: it is meant to run on your own machine or behind your own access control. One currency per installation. Invoices cannot be edited after creation; void one and raise another, which is also what keeps the numbering honest.
