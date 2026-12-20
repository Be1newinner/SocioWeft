/**
 * The scheduler's upload button, served as /automation/instagram/scheduler/upload.js
 * (the page's Content-Security-Policy allows scripts from the app itself only).
 * It asks the app for a signed upload link, PUTs the file straight to the bucket,
 * then adds the file's line to the "Media links" box. Without JavaScript the
 * box still takes links by hand.
 */
export const UPLOAD_SCRIPT = `(() => {
  const box = document.getElementById("upload");
  const input = document.getElementById("upload-file");
  const button = document.getElementById("upload-btn");
  const status = document.getElementById("upload-status");
  const media = document.querySelector('textarea[name="media"]');
  if (!box || !input || !button || !status || !media || !window.fetch) return;
  box.hidden = false;
  const say = (t) => { status.textContent = t; };
  button.addEventListener("click", async () => {
    const files = Array.from(input.files || []);
    if (!files.length) return say("Pick a photo or video first.");
    button.disabled = true;
    try {
      for (const [i, file] of files.entries()) {
        say("Uploading " + (i + 1) + " of " + files.length + ": " + file.name);
        const ask = await fetch(box.dataset.endpoint, {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ name: file.name, type: file.type, size: String(file.size) }),
        });
        const t = await ask.json().catch(() => ({ error: "The upload couldn't start." }));
        if (!ask.ok || t.error) throw new Error(t.error || "The upload couldn't start.");
        const put = await fetch(t.uploadUrl, { method: "PUT", headers: t.headers, body: file });
        if (!put.ok) throw new Error("The storage refused " + file.name + " (" + put.status + "). Try again.");
        media.value = (media.value.trim() ? media.value.trim() + "\\n" : "") + t.mediaLine;
      }
      input.value = "";
      say(files.length === 1 ? "Uploaded. Its link is in the box above." : "Uploaded " + files.length + " files. Their links are in the box above.");
    } catch (e) {
      say(e && e.message ? e.message : "The upload failed. Try again.");
    } finally {
      button.disabled = false;
    }
  });
})();
`;
