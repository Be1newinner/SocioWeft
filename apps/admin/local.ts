import { createServer } from "node:http";
import type { Form } from "../../packages/core/src/dashboard/handler.js";
import { openStore, readDashboardConfig } from "../../packages/core/src/external/config.js";
import { handleAdminApp } from "./src/app.js";

/** Runs the admin app as a plain Node server for local testing. Listens on 127.0.0.1. */
const port = Number(process.env.PORT) || 3334;
const store = openStore(process.env, { connections: false });
const config = readDashboardConfig();

createServer(async (req, res) => {
  let raw = "";
  if (req.method === "POST") {
    for await (const c of req) {
      raw += c;
      if (raw.length > 1_000_000) return void res.writeHead(413).end();
    }
  }
  let form: Form | undefined;
  if (req.method === "POST") {
    form = {};
    for (const [k, v] of new URLSearchParams(raw)) {
      const had = form[k];
      form[k] = had === undefined ? v : Array.isArray(had) ? [...had, v] : [had, v];
    }
  }
  await handleAdminApp(req, res, form, { store, config });
}).listen(port, "127.0.0.1", () => console.log(`SocioWeft admin: http://127.0.0.1:${port}/`));
