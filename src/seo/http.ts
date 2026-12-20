import type { FetchLike } from "../gate.js";

/** Calls to outside services (Google, Bing, IndexNow, the public site). */
export interface SeoHttp {
  fetch: FetchLike;
  now: () => number;
}

export const defaultHttp = (): SeoHttp => ({ fetch: (url, init) => fetch(url, init), now: Date.now });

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
