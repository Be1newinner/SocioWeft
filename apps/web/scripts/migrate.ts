// Creates the external MCP's tables in its own database. Idempotent.
//   pnpm db:migrate      (reads EXTERNAL_DATABASE_URL from .env)
// The app also runs the same statements once per process, so this is only
// needed to set up or check the database by hand.
import pg from "pg";
import { COMPETITOR_SCHEMA } from "../../../packages/core/src/competitors/schema.js";
import { AIVIS_SCHEMA } from "../../../packages/core/src/aivis/store.js";
import { SCHEMA } from "../../../packages/core/src/external/schema.js";
import { BIO_SCHEMA } from "../../../packages/core/src/linkbio/schema.js";
import { REPORT_SCHEMA } from "../../../packages/core/src/clientReports/store.js";
import { RANK_SCHEMA } from "../../../packages/core/src/ranks/schema.js";
import { WORKSPACE_SCHEMA } from "../../../packages/core/src/workspaces/schema.js";
import { SITE_SCHEMA } from "../../../packages/core/src/site/store.js";
import { LINKEDIN_SCHEMA } from "../../../packages/core/src/linkedin/data.js";
import { INSIGHTS_SCHEMA } from "../../../packages/core/src/insights/data.js";

const url = process.env.EXTERNAL_DATABASE_URL;
if (!url) {
  console.error("Set EXTERNAL_DATABASE_URL first.");
  process.exit(1);
}
const client = new pg.Client({ connectionString: url });
await client.connect();
for (const sql of [...SCHEMA, ...COMPETITOR_SCHEMA, ...AIVIS_SCHEMA, ...SITE_SCHEMA, ...BIO_SCHEMA, ...WORKSPACE_SCHEMA, ...RANK_SCHEMA, ...REPORT_SCHEMA, ...INSIGHTS_SCHEMA, ...LINKEDIN_SCHEMA]) await client.query(sql);
const { rows } = await client.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name LIKE 'mcpx_%' ORDER BY 1`);
console.log("Tables:", rows.map((r: { table_name: string }) => r.table_name).join(", "));
await client.end();
