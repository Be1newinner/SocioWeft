import type { FetchLike } from "../gate.js";
import { publicOnlyFetch } from "./safeFetch.js";

/** Calls to outside services (Google, Bing, IndexNow, the public site). */
export interface SeoHttp {
  fetch: FetchLike;
  now: () => number;
}

/** Every request checks that the host (and each redirect) is a public address: the site audit and IndexNow fetch an account's own website. */
export const defaultHttp = (): SeoHttp => ({ fetch: publicOnlyFetch(), now: Date.now });

/** Removes a secret from text that may be shown back (an error message or URL). */
export function redact(text: string, ...secrets: (string | undefined)[]): string {
  let out = text;
  for (const s of secrets) if (s) out = out.split(s).join("***");
  return out;
}

/** Reads a JSON body, or the start of the text when it isn't JSON. */
export async function readJson(res: Response): Promise<{ json?: unknown; text: string }> {
  const text = await res.text();
  try {
    return { json: JSON.parse(text), text };
  } catch {
    return { text: text.slice(0, 500) };
  }
}
