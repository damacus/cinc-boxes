import React, { useState } from "react";
import { formatDate, providers } from "./catalog.ts";
import { compareVariants, variantKey, type Release } from "./releases.ts";
import type { PublishedBox } from "./api.ts";

export function Matrix({ release, selected, choose }: { release: Release; selected: string; choose: (key: string) => void }) {
  const keys = new Set(release.artifacts.map(variantKey));
  const columns = [...new Set(release.artifacts.map(item => item.architecture))];
  const rows = [...new Set(release.artifacts.map(item => item.provider))];
  if (!rows.length) return <p>No variants available.</p>;
  return <div className="matrix" tabIndex={0} role="region" aria-label="Available variants">
    <table><caption>Choose a variant for {release.version}</caption>
      <thead><tr><th scope="col">Provider</th>{columns.map(col => <th key={col} scope="col">{col}</th>)}</tr></thead>
      <tbody>{rows.map(row => <tr key={row}>
        <th scope="row">{providers[row] ?? row}</th>
        {columns.map(col => {
          const key = row + "/" + col;
          const label = selected === key ? "Selected" : "Select";
          return <td key={key}>{keys.has(key) ? <button className="chip" aria-label={label + " " + key}
            aria-pressed={selected === key} onClick={() => choose(key)}>{label}</button>
            : <><span className="sr-only">Unavailable</span><span aria-hidden="true">—</span></>}</td>;
        })}
      </tr>)}</tbody>
    </table>
  </div>;
}

export function ReleaseHistory({ versions, selected, choose }: {
  versions: PublishedBox["versions"]; selected: string; choose: (version: string) => void;
}) {
  const [from, setFrom] = useState(1);
  const [to, setTo] = useState(0);
  const options = versions.map((release, index) => <option key={release.version} value={index}>{release.version}</option>);
  return <section className="history">
    {versions.length > 1 && <details>
      <summary>Compare releases</summary>
      <div className="box-actions">
        <label>From <select value={from} onChange={event => setFrom(Number(event.target.value))}>{options}</select></label>
        <label>To <select value={to} onChange={event => setTo(Number(event.target.value))}>{options}</select></label>
      </div>
      {from === to ? <p>Choose two different releases.</p> :
        compareVariants(versions[from], versions[to]).map(({ key, status, delta, left, right }) => <article key={key}>
          <h3>{key} · {status}</h3>
          {delta !== null && <p>Size change {delta.toLocaleString(undefined, { signDisplay: "exceptZero" })} bytes</p>}
          <div className="comparison">{[left, right].map((variant, index) => <div key={index}>
            <strong>{versions[index ? to : from].version}</strong>
            {variant ? <>
              <p>{variant.bytes == null ? "Size unavailable" : variant.bytes.toLocaleString() + " bytes"}</p>
              <p>SHA-256 <code>{variant.sha256 ?? "unavailable"}</code></p>
            </> : <p>Unavailable</p>}
          </div>)}</div>
        </article>)}
    </details>}
    <h2>Release timeline</h2>
    <p className="muted">Before upgrading, check that your variant is available and read the intervening notes. Pin the target version and test in a fresh VM. Keep the previous pin for rollback.</p>
    <ol>{versions.map(version => <li key={version.version}>
      <button className="text-button" aria-pressed={selected === version.version} onClick={() => choose(version.version)}>{version.version}</button>
      <time dateTime={version.releasedAt}>{formatDate(version.releasedAt)}</time>
      <p className="release-notes">{version.notes || "No release notes."}</p>
    </li>)}</ol>
  </section>;
}
