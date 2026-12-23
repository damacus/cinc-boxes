import React, { useRef, useState } from "react";
import { Upload } from "lucide-react";
import type { PublishingBox, PublishingRelease } from "./api.ts";
import { architectures, providers } from "./catalog.ts";
import { publishRequest } from "./publisher.ts";
import { uploadQueue, type Archive, readiness, scheduleTime, type Controls, type Report } from "./publisher-workspace.ts";

type DraftProps = Controls & {
  box: PublishingBox;
  version: PublishingRelease;
  release?: Report["releases"][number];
  publish(): void;
};

export function Draft({ box, version, release, publish, token, act, busy, refresh }: DraftProps) {
  const [queue, setQueue] = useState<Archive[]>([]);
  const [dragging, setDragging] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const sequence = useRef(0);
  const pending = queue.filter(item => !item.complete);
  const { ready, previous, missing } = readiness(box, version, release?.uploads, pending.length > 0);
  const params = { box: box.name, version: version.version };

  function add(files: FileList) {
    if (busy) return;
    const query = new URLSearchParams(location.search);
    const accepted = Array.from(files).filter(file => file.name.endsWith(".box") && file.size);
    setInvalid(accepted.length !== files.length);
    const items = accepted.map(file => ({
      id: sequence.current++, file, provider: query.get("provider") || "",
      architecture: query.get("architecture") || "amd64",
    }));
    setQueue(current => [...current, ...items]);
  }

  function update(id: number, patch: Partial<Archive>) {
    setQueue(current => current.map(item => item.id === id ? { ...item, ...patch } : item));
  }

  async function upload(items: Archive[]) {
    await uploadQueue(token, params, items, update);
    await refresh();
  }

  function schedule(local: string | null) {
    act(async () => {
      await publishRequest(token, "POST", "schedule", params, { at: local === null ? null : scheduleTime(local) });
      await refresh();
    }, local === null ? "Schedule cancelled." : "Publication scheduled.");
  }

  return <>
    <form onSubmit={event => { event.preventDefault(); act(() => upload(queue)); }}>
      <label className={"archive-drop" + (dragging ? " dragging" : "")}
        onDragOver={event => { event.preventDefault(); setDragging(!busy); }}
        onDragLeave={() => setDragging(false)}
        onDrop={event => { event.preventDefault(); setDragging(false); add(event.dataTransfer.files); }}>
        <Upload size={20} /> Drop .box archives or choose files
        <input aria-label="Box archives" name="file" type="file" accept=".box" multiple disabled={busy}
          onChange={event => { if (event.target.files) add(event.target.files); event.target.value = ""; }} />
      </label>
      {invalid && <p role="alert">Only non-empty .box archives were added.</p>}
      {queue.map(item => <div className="archive-item" key={item.id}>
        <strong>{item.file.name}</strong>
        {!item.complete && <div className="generator">
          <label>Provider<select name="provider" value={item.provider} disabled={busy} required
            onChange={event => update(item.id, { provider: event.target.value })}>
            <option value="" disabled>Choose a provider</option>
            {Object.entries(providers).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select></label>
          <label>Architecture<select name="architecture" value={item.architecture} disabled={busy}
            onChange={event => update(item.id, { architecture: event.target.value })}>
            {architectures.map(value => <option key={value}>{value}</option>)}
          </select></label>
        </div>}
        <p role="status">{item.progress}</p>
        {item.error && <p className="feedback error" role="alert">{item.error}</p>}
        <div className="box-actions">
          {item.error && <button type="button" className="secondary" disabled={busy || !item.provider}
            onClick={() => act(() => upload([item]))}>Retry</button>}
          <button type="button" className="text-button" disabled={busy}
            onClick={() => setQueue(queue.filter(entry => entry.id !== item.id))}>{item.complete ? "Dismiss" : "Remove"}</button>
        </div>
      </div>)}
      {!!pending.length && <button className="secondary" disabled={busy}>Upload or resume ({pending.length})</button>}
      <p className="muted">Choose the same file and variant to resume an interrupted upload.</p>
    </form>
    <div className="readiness">
      <h3>Release readiness</h3>
      <p>{version.artifacts.length ? version.artifacts.length + " verified" : "Upload a verified archive to publish."}</p>
      {!release && <p>Draft status unavailable. Refresh to check active uploads.</p>}
      {!!release?.uploads && <p>Active uploads remaining · {release.uploads}</p>}
      {!!pending.length && <p>Upload or remove queued files before publishing.</p>}
      {previous && <p>{missing.length ? "Missing from " + previous.version + " · " +
        missing.map(item => item.provider + "/" + item.architecture).join(", ") + ". You can still publish."
        : "Includes all variants from " + previous.version + "."}</p>}
      {release?.failure && <p role="alert" className="feedback error">Scheduled publication failed. {release.failure}</p>}
      {release?.scheduledAt && <p>Scheduled for {new Date(release.scheduledAt).toLocaleString()}
        {" "}<button disabled={busy} className="text-button" onClick={() => schedule(null)}>Cancel schedule</button></p>}
      <button className="primary" disabled={busy || !ready} onClick={publish}>{release?.scheduledAt ? "Publish now" : "Publish version"}</button>
      <details>
        <summary>Schedule publication</summary>
        <form onSubmit={event => { event.preventDefault(); schedule(String(new FormData(event.currentTarget).get("at"))); }}>
          <label>Local date and time ({Intl.DateTimeFormat().resolvedOptions().timeZone})<input type="datetime-local" name="at" required disabled={busy} /></label>
          <p className="muted">Publication will fail if your session or token expires before this time.</p>
          <button className="secondary" disabled={busy || !ready}>{release?.scheduledAt ? "Update schedule" : "Schedule publication"}</button>
        </form>
      </details>
    </div>
  </>;
}
