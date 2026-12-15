import { createApp } from "./server";
import { Store } from "./store";

const port = Number(process.env.PORT ?? 3000);
const store = new Store(process.env.DATABASE_PATH ?? "tally.db");

createApp(store, {
  businessName: process.env.BUSINESS_NAME,
  currency: process.env.CURRENCY,
}).listen(port, () => {
  console.log(`tally is running at http://localhost:${port}`);
});
