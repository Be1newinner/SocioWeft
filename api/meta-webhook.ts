// Temporary: keeps a Vercel project whose Root Directory is still the repo root working. The real function is in apps/web/api. Delete this folder and the root vercel.json once the main app's Vercel project uses Root Directory apps/web.
export { GET, POST } from "../apps/web/api/meta-webhook.js";
