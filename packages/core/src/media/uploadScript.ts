/**
 * The upload buttons' script, served as /uploads/upload.js (pages that show an
 * upload button allow scripts from the app itself only). Each block marked
 * data-upload asks its data-endpoint for a signed upload link, PUTs the file
 * straight to the bucket, then either puts the file's address in the field
 * named by data-target, or (data-mode="append") adds a line to that box.
 * Without JavaScript the blocks stay hidden and the fields still take links.
 */
export const UPLOAD_SCRIPT_PATH = "/uploads/upload.js";

export const UPLOAD_SCRIPT = `(() => {
  if (!window.fetch) return;
  for (const box of document.querySelectorAll("[data-upload]")) {
    const input = box.querySelector('input[type="file"]');
    const button = box.querySelector("button");
    const status = box.querySelector("[role=status]");
    const name = box.dataset.target;
    const form = box.closest("form");
    const target = (form && form.querySelector('[name="' + name + '"]')) || document.querySelector('[name="' + name + '"]');
    if (!input || !button || !status || !target) continue;
    box.hidden = false;
    const append = box.dataset.mode === "append";
    const say = (t) => { status.textContent = t; };
    button.addEventListener("click", async () => {
      const files = Array.from(input.files || []);
      if (!files.length) return say("Pick a file first.");
      button.disabled = true;
      try {
        for (const [i, file] of files.entries()) {
          say(files.length > 1 ? "Uploading " + (i + 1) + " of " + files.length + ": " + file.name : "Uploading " + file.name);
          const fields = { name: file.name, type: file.type, size: String(file.size) };
          if (box.dataset.kind) fields.kind = box.dataset.kind;
          const ask = await fetch(box.dataset.endpoint, {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams(fields),
          });
          const t = await ask.json().catch(() => ({ error: "The upload couldn't start." }));
          if (!ask.ok || t.error) throw new Error(t.error || "The upload couldn't start.");
          const put = await fetch(t.uploadUrl, { method: "PUT", headers: t.headers, body: file });
          if (!put.ok) throw new Error("The storage refused " + file.name + " (" + put.status + "). Try again.");
          if (append) target.value = (target.value.trim() ? target.value.trim() + "\\n" : "") + t.mediaLine;
          else target.value = t.url;
          target.dispatchEvent(new Event("change", { bubbles: true }));
        }
        input.value = "";
        say(append ? (files.length === 1 ? "Uploaded. Its link is in the box above." : "Uploaded " + files.length + " files. Their links are in the box above.") : "Uploaded. Save to keep it.");
      } catch (e) {
        say(e && e.message ? e.message : "The upload failed. Try again.");
      } finally {
        button.disabled = false;
      }
    });
  }
})();
`;

const attr = (v: string) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/**
 * An upload button for a form field: hidden until the script runs. `target`
 * is the field's name; `kind` one of IMAGE_KINDS (or left out for the
 * scheduler's own endpoint).
 */
export function uploadField(o: { endpoint: string; target: string; accept: string; hint: string; kind?: string; mode?: "append"; multiple?: boolean }): string {
  return `<div data-upload data-endpoint="${attr(o.endpoint)}" data-target="${attr(o.target)}"${o.kind ? ` data-kind="${attr(o.kind)}"` : ""}${o.mode ? ` data-mode="${o.mode}"` : ""} hidden><div style="display:grid;gap:6px">
      <span class="small">${o.hint}</span>
      <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center"><input type="file" accept="${attr(o.accept)}"${o.multiple ? " multiple" : ""} aria-label="File to upload"><button class="btn" type="button">Upload</button></div>
      <span class="small soft" role="status" aria-live="polite"></span>
    </div></div><script src="${UPLOAD_SCRIPT_PATH}" defer></script>`;
}

/** The accept list and hint for an image kind's upload button. */
export function imageUploadField(kind: "bio-avatar" | "report-logo" | "gbp-photo" | "blog-cover", target: string): string {
  const spec = {
    "bio-avatar": { accept: "image/jpeg,image/png,image/webp", hint: "Or upload one: JPEG, PNG or WebP up to 2 MB" },
    "report-logo": { accept: "image/jpeg,image/png", hint: "Or upload one: PNG or JPEG up to 1 MB" },
    "gbp-photo": { accept: "image/jpeg,image/png", hint: "Or upload one: JPEG or PNG up to 4 MB" },
    "blog-cover": { accept: "image/jpeg,image/png,image/webp", hint: "Or upload one: JPEG, PNG or WebP up to 4 MB" },
  }[kind];
  return uploadField({ endpoint: "/uploads/image", target, kind, ...spec });
}
