import React, { useEffect, useState } from "react";
import { decodeResponse, type PublishingBox } from "./api.ts";
import { publishRequest } from "./publisher.ts";
import { changes, reportSchema, totals, type Controls, type Edit, type Report } from "./publisher-workspace.ts";

export function useReport(token: string, namespace: string | undefined, boxes: PublishingBox[] | null): { data?: Report; error?: string } {
  const [state, setState] = useState<{ namespace: string; boxes: PublishingBox[] | null; data?: Report; error?: string }>();
  useEffect(() => {
    if (!namespace || !boxes) return;
    let active = true;
    publishRequest(token, "GET", "namespace", { namespace })
      .then(response => decodeResponse(reportSchema, response, "Invalid namespace report."))
      .then(data => { if (active) setState({ namespace, boxes, data }); })
      .catch((error: unknown) => {
        if (active) setState({ namespace, boxes, error: error instanceof Error ? error.message : "Could not load namespace." });
      });
    return () => { active = false; };
  }, [token, namespace, boxes]);
  return state && state.namespace === namespace && state.boxes === boxes ? state : {};
}

function Metrics({ storage, downloads, transferred }: ReturnType<typeof totals>) {
  return <>
    <td>{downloads.toLocaleString()}</td>
    <td>{transferred.toLocaleString()}</td>
    <td>{storage.toLocaleString()}</td>
  </>;
}

export function Analytics({ boxes, report }: { boxes: PublishingBox[]; report: Report }) {
  const grouped = new Map<string, Report["variants"]>();
  for (const item of report.variants) {
    const group = grouped.get(item.name) ?? [];
    group.push(item);
    grouped.set(item.name, group);
  }
  return <section className="form-section">
    <h2>Namespace analytics</h2>
    <p className="muted">Storage counts the archive size of each variant, including drafts and shared files. Expand a box to see its builds.</p>
    <div className="matrix"><table>
      <caption>All versions</caption>
      <thead><tr><th>Box</th><th>Downloads</th><th>Bytes transferred</th><th>Storage (bytes)</th></tr></thead>
      <tbody>{boxes.map(box => <BoxMetrics key={box.name} name={box.name} variants={grouped.get(box.name) ?? []} />)}</tbody>
      <tfoot><tr><th>Namespace total</th><Metrics {...totals(report.variants)} /></tr></tfoot>
    </table></div>
  </section>;
}

function BoxMetrics({ name, variants }: { name: string; variants: Report["variants"] }) {
  const [open, setOpen] = useState(false);
  return <>
    <tr><th>{variants.length ? <button className="text-button" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? "−" : "+"} {name}
    </button> : name}</th><Metrics {...totals(variants)} /></tr>
    {open && variants.map(item => <tr key={[item.version, item.provider, item.architecture].join("/")}>
      <th>{item.version} · {item.provider} · {item.architecture}</th><Metrics {...item} />
    </tr>)}
  </>;
}

export function Webhooks({ namespace, report, token, act, refresh, busy }: Controls & { namespace: string; report: Report }) {
  return <section className="form-section">
    <h2>Webhook events</h2>
    <p className="muted">Choose events for the destination configured by the registry operator. Clear all events to stop new deliveries.</p>
    <form onSubmit={event => {
      event.preventDefault();
      const events = new FormData(event.currentTarget).getAll("events");
      act(async () => {
        await publishRequest(token, "POST", "namespace", { namespace }, { events });
        await refresh();
      }, "Webhook events saved.");
    }}>
      <div className="event-options">{report.events.map(value => <label key={value}>
        <input type="checkbox" name="events" value={value} disabled={busy} defaultChecked={report.subscribed.includes(value)} />{value}
      </label>)}</div>
      <button className="primary" disabled={busy}>Save events</button>
    </form>
    <div className="matrix">{report.history.length ? <table>
      <caption>Recent attempts · last 7 days</caption>
      <thead><tr><th>Box</th><th>Event</th><th>Local time</th><th>Attempt</th><th>Outcome</th></tr></thead>
      <tbody>{report.history.map(item => <tr key={item.id + "/" + item.attempt}>
        <th>{item.name} {item.version}</th><td>{item.event}</td><td>{new Date(item.attemptedAt).toLocaleString()}</td>
        <td>{item.attempt === 1 ? "Initial" : "Retry " + (item.attempt - 1)}</td>
        <td>{item.delivered ? "Delivered" : item.attempt >= 8 ? "Retries exhausted" : "Failed"}</td>
      </tr>)}</tbody>
    </table> : <p>No delivery attempts in the last 7 days.</p>}</div>
  </section>;
}

export function Descriptions({ boxes, token, act, refresh, busy }: Controls & { boxes: PublishingBox[] }) {
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<Edit[]>();
  const [results, setResults] = useState<Record<string, string>>({});
  const pending = changes(boxes, edits);
  async function apply(items: Edit[]) {
    for (const { name, description, previous } of items) {
      try {
        await publishRequest(token, "POST", "description", { box: name }, { description, previous });
        setResults(current => ({ ...current, [name]: "Updated" }));
        setEdits(current => {
          const next = { ...current };
          delete next[name];
          return next;
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Update failed.";
        setResults(current => ({ ...current, [name]: message }));
      }
    }
    setPreview(undefined);
    await refresh();
  }
  return <section className="form-section">
    <h2>Box descriptions</h2>
    <div role="status">{Object.entries(results).map(([name, result]) => <p key={name}>{name} · {result}</p>)}</div>
    {preview ? <div className="edit-preview">
      {preview.map(item => <div key={item.name}><h3>{item.name}</h3><p><del>{item.previous}</del></p><p><ins>{item.description}</ins></p></div>)}
      <div className="box-actions">
        <button className="secondary" disabled={busy} onClick={() => setPreview(undefined)}>Back to editing</button>
        <button className="primary" disabled={busy} onClick={() => act(() => apply(preview))}>Apply changes</button>
      </div>
    </div> : <form onSubmit={event => { event.preventDefault(); setResults({}); setPreview(pending); }}>
      {boxes.map(box => <label key={box.name}>{box.name}
        <input value={edits[box.name] ?? box.description} maxLength={250} required pattern=".*\S.*" disabled={busy}
          onChange={event => setEdits({ ...edits, [box.name]: event.target.value })} />
      </label>)}
      <button className="primary" disabled={busy || !pending.length}>Preview changes ({pending.length})</button>
    </form>}
  </section>;
}
