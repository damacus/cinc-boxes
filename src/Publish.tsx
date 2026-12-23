import React, { useState } from "react";
import { ArrowLeft } from "lucide-react";
import { boxPath, providers } from "./catalog.ts";

import { decodeResponse, publishingBoxSchema, publishingBoxesSchema, publishingReleaseSchema } from "./api.ts";
import type { PublishingBox, PublishingRelease } from "./api.ts";
import { Draft } from "./Draft.tsx";
import { Analytics, Webhooks, Descriptions, useReport } from "./NamespaceTools.tsx";
import "./publisher.css";
import { useResource } from "./account-api.ts";
import { LoadState } from "./Account.tsx";
import { publishRequest } from "./publisher.ts";

function releaseState(version: PublishingRelease) {
  if (version.revoked) return "revoked";
  return version?.state || (version?.releasedAt ? "published" : "draft");
}

const stateLabel = { revoked: "Revoked", draft: "Draft", publishing: "Publishing", published: "Published" };

const invalidResponse = "The publisher returned an invalid response.";

export function Publish({ session }: { session: boolean }) {
  const [manual, setManual] = useState(false);
  const signedIn = session && !manual;
  const initial = useResource(signedIn ? "/api/publish/boxes" : null, publishingBoxesSchema);
  return <>
    {signedIn && <div className="interior">
      <a href="/account">My namespaces</a> · <button className="text-button" onClick={() => setManual(true)}>Use a different token</button>
    </div>}
    {signedIn && !initial.data ? <LoadState {...initial} /> : <Publisher key={String(signedIn)} initial={initial.data ?? null} />}
  </>;
}

function Publisher({ initial }: { initial: PublishingBox[] | null }) {
  const query = new URLSearchParams(location.search);
  const selected = initial?.find(item => item.name === query.get("box"));
  const [token, setToken] = useState("");
  const [boxes, setBoxes] = useState<PublishingBox[] | null>(initial);
  const [name, setName] = useState(selected?.name ?? "");
  const [number, setNumber] = useState(selected?.versions.find(item => item.version === query.get("version"))?.version ?? "");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [view, setView] = useState("Releases");
  const [scope, setScope] = useState("");
  const namespaces = [...new Set(boxes?.map(entry => entry.name.split("/")[0]))];
  const namespace = (view === "Releases" ? "" : scope) || (name.split("/")[0] || namespaces.find(item => item === query.get("namespace")) || namespaces.at(0));
  const report = useReport(token, namespace, boxes);
  const targets = namespace ? boxes?.filter(entry => entry.name.startsWith(namespace + "/")) ?? [] : [];
  const box = boxes?.find(entry => entry.name === name);
  const version = box?.versions.find(entry => entry.version === number);
  const state = version && releaseState(version);
  const params = { box: name, version: number };

  async function act(action: () => Promise<string | void>, message?: string) {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const outcome = await action();
      setStatus(outcome || message || "");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Publishing request failed. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function refresh() {
    setBoxes(decodeResponse(publishingBoxesSchema, await publishRequest(token), invalidResponse));
  }

  const controls = { act, busy, token, refresh };
  function publish() {
    act(async () => {
      let release: PublishingRelease;
      try {
        release = decodeResponse(publishingReleaseSchema, await publishRequest(token, "POST", "release", params), invalidResponse);
      } catch (failure) {
        await refresh().catch(() => {});
        throw failure;
      }
      await refresh();
      return releaseState(release) === "published" ? "Version published to the catalogue." : "Publication is in progress.";
    });
  }

  return <section className="interior publishing">
    <a className="back" href="/"><ArrowLeft size={18} /> Discover boxes</a>
    <h1>Publish boxes</h1>
    <p className="lede">Create a box, upload provider builds, and publish a version to the catalogue.</p>
    {error && <p className="feedback error" role="alert">{error}</p>}
    {status && <p className="feedback success" role="status">{status}</p>}
    {!boxes ? <form className="form-section" onSubmit={event => { event.preventDefault(); act(refresh, "Publisher access granted."); }}>
      <h2>Maintainer access</h2>
      <p><a href="/account">Sign in with your account</a> or enter a publishing token.</p>
      <label>Publishing token<input type="password" value={token} onChange={event => setToken(event.target.value)} required autoComplete="off" /></label>
      <button className="primary" disabled={busy}>Continue</button>
    </form> : <>
      {!!namespaces.length && <div className="workspace-nav">
        <div className="chips">{["Releases", "Analytics", "Webhooks", "Descriptions"].map(label =>
          <button key={label} className="chip" aria-pressed={view === label} disabled={busy}
            onClick={() => { setView(label); setError(""); setStatus(""); }}>{label}</button>)}</div>
        <div className="section-heading">
          {view !== "Releases" && <label>Namespace <select value={namespace} disabled={busy} onChange={event => setScope(event.target.value)}>
            {namespaces.map(item => <option key={item}>{item}</option>)}
          </select></label>}
          <button className="text-button" disabled={busy} onClick={() => act(refresh)}>Refresh</button>
        </div>
      </div>}
      {report.error && <p className="feedback error" role="alert">{report.error}</p>}
      <div hidden={view !== "Releases"}><div className="publish-grid">
      <div>
        <form className="form-section" onSubmit={event => {
          event.preventDefault();
          const payload = Object.fromEntries(new FormData(event.currentTarget));
          act(async () => {
            const created = decodeResponse(publishingBoxSchema, await publishRequest(token, "POST", "boxes", {}, payload), invalidResponse);
            setBoxes(entries => [...(entries ?? []), created]);
            setName(created.name);
            setScope("");
            setNumber("");
          }, "Box created.");
        }}>
          <h2>New box</h2>
          <label>Namespace and name<input name="name" defaultValue={query.get("namespace") ? query.get("namespace") + "/" : ""} placeholder="bento/ubuntu-24.04" required maxLength={161} /></label>
          <label>Description<input name="description" required maxLength={250} /></label>
          <button className="primary" disabled={busy}>Create box</button>
        </form>
        <div className="form-section">
          <label>Manage box<select value={name} disabled={busy} onChange={event => { setName(event.target.value); setScope(""); setNumber(""); }}>
            <option value="">Choose a box</option>{boxes.map(entry => <option key={entry.name}>{entry.name}</option>)}</select></label>
          {box && <form onSubmit={event => {
            event.preventDefault();
            const payload = Object.fromEntries(new FormData(event.currentTarget));
            act(async () => {
              const created = decodeResponse(publishingReleaseSchema, await publishRequest(token, "POST", "versions", { box: name }, payload), invalidResponse);
              setNumber(created.version);
              await refresh();
            }, "Draft version created.");
          }}>
            <h2>New version</h2>
            <label>Version<input name="version" placeholder="1.0.0" pattern="[0-9]+\.[0-9]+\.[0-9]+" required /></label>
            <label>Release notes<textarea name="notes" rows={3} maxLength={2000} /></label>
            <button className="primary" disabled={busy}>Create draft</button>
          </form>}
        </div>
      </div>
      {box && <section className="form-section">
        <h2>Version artifacts</h2>
        <label>Version<select value={number} disabled={busy} onChange={event => setNumber(event.target.value)}>
          <option value="">Choose a version</option>{box.versions.map(entry => <option key={entry.version} value={entry.version}>{entry.version} ({stateLabel[releaseState(entry)]})</option>)}</select></label>
        {version && <>
          {version.artifacts.length > 0 && <ul className="upload-list">{version.artifacts.map(item => <li key={`${item.provider}/${item.architecture}`}>{providers[item.provider]} · {item.architecture} <span>SHA-256 recorded</span></li>)}</ul>}
          {state === "revoked" ? <p className="feedback error">Revoked. Contact a registry administrator to request restoration.</p>
            : state === "published" ? <a href={`/boxes/${boxPath(box.name)}`}>Open published box</a> : <>
            {state === "draft" ? <Draft key={name + "/" + number} box={box} version={version} {...controls}
              release={report.data?.releases.find(item => item.name === name && item.version === number)} publish={publish} />
              : <>
                <p role="status">Publishing is in progress. Retry to finish the release.</p>
                <button className="primary release" disabled={busy} onClick={publish}>Retry publication</button>
              </>}
          </>}
        </>}
      </section>}
      </div></div>
      {view === "Descriptions" && <Descriptions key={namespace} boxes={targets} {...controls} />}
      {view === "Analytics" && report.data && <Analytics report={report.data} boxes={targets} />}
      {view === "Webhooks" && namespace && report.data && <Webhooks key={namespace} namespace={namespace} report={report.data} {...controls} />}
      {(view === "Analytics" || view === "Webhooks") && !report.data && !report.error && <p role="status">Loading namespace…</p>}
    </>}
    {busy && <p className="publish-progress" role="status">Working…</p>}
  </section>;
}
