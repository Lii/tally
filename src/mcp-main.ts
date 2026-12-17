// Runs tally as an MCP server over stdio. An MCP client starts this process and
// talks to it through stdin and stdout; diagnostics go to stderr only.

import { createMcpHandler, serveStdio } from "./mcp";
import { Store } from "./store";

const store = new Store(process.env.DATABASE_PATH ?? "tally.db");
const handle = createMcpHandler(store, { currency: process.env.CURRENCY });

await serveStdio(handle, process.stdin, process.stdout);
store.close();
