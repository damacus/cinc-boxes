import React, { useState } from "react";
import { ArrowLeft, Upload } from "lucide-react";
import { architectures, boxPath, providers } from "./catalog.ts";

import { decodeResponse, publishingBoxSchema, publishingBoxesSchema, publishingReleaseSchema } from "./api.ts";
import type { PublishingBox, PublishingRelease } from "./api.ts";
import type { UploadProgress } from "./publisher.ts";
import { useResource } from "./account-api.ts";
import { LoadState } from "./Account.tsx";
import { publishRequest, uploadArchive } from "./publisher.ts";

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
  const [progress, setProgress] = useState<string | null>(null);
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
      setProgress(null);
    }
  }

  async function refresh() {
    setBoxes(decodeResponse(publishingBoxesSchema, await publishRequest(token), invalidResponse));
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
    </form> : <div className="publish-grid">
      <div>
        <form className="form-section" onSubmit={event => {
          event.preventDefault();
          const payload = Object.fromEntries(new FormData(event.currentTarget));
          act(async () => {
            const created = decodeResponse(publishingBoxSchema, await publishRequest(token, "POST", "boxes", {}, payload), invalidResponse);
            setBoxes(entries => [...(entries ?? []), created]);
            setName(created.name);
            setNumber("");
          }, "Box created.");
        }}>
          <h2>New box</h2>
          <label>Namespace and name<input name="name" defaultValue={query.get("namespace") ? query.get("namespace") + "/" : ""} placeholder="bento/ubuntu-24.04" required maxLength={161} /></label>
          <label>Description<input name="description" required maxLength={250} /></label>
          <button className="primary" disabled={busy}>Create box</button>
        </form>
        <div className="form-section">
          <label>Manage box<select value={name} disabled={busy} onChange={event => { setName(event.target.value); setNumber(""); }}>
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
            {state === "draft" && <form key={`${name}/${number}`} onSubmit={event => {
              event.preventDefault();
              const form = event.currentTarget;
              const { provider, architecture, file } = Object.fromEntries(new FormData(form));
              if (!(file instanceof File) || !file.name.endsWith(".box") || !file.size || typeof provider !== "string" || typeof architecture !== "string") { setError("Choose a non-empty .box archive."); return; }
              act(async () => {
                let lastMessage: string | undefined;
                const onProgress: UploadProgress = (label, bytes) => {
                  const percent = bytes === null ? null : Math.floor(bytes / file.size * 100);
                  const message = percent === null ? label : `${label} · ${percent}%`;
                  if (message !== lastMessage) {
                    setProgress(message);
                    lastMessage = message;
                  }
                };
                await uploadArchive(token, params, { provider, architecture, file }, onProgress);
                await refresh();
                form.reset();
              }, "Artifact uploaded and verified.");
            }}>
              <label>Provider<select name="provider" defaultValue={query.get("provider") || ""} disabled={busy} required><option value="" disabled>Choose a provider</option>
                {Object.entries(providers).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
              <label>Architecture<select name="architecture" defaultValue={query.get("architecture") || "amd64"} disabled={busy}>{architectures.map(value => <option key={value}>{value}</option>)}</select></label>
              <label>Box archive<input name="file" type="file" accept=".box" disabled={busy} required /></label>
              <button className="secondary" disabled={busy}><Upload size={17} /> Upload or resume</button>
              <p className="muted">Select the same file to resume an interrupted upload.</p>
            </form>}
            {state === "publishing" && <p role="status">Publishing is in progress. Retry to finish the release.</p>}
            <button className="primary release" disabled={busy || version.artifacts.length === 0} onClick={() => act(async () => {
              let release: PublishingRelease;
              try {
                release = decodeResponse(publishingReleaseSchema, await publishRequest(token, "POST", "release", params), invalidResponse);
              } catch (failure) {
                await refresh().catch(() => {});
                throw failure;
              }
              await refresh();
              return releaseState(release) === "published" ? "Version published to the catalogue." : "Publication is in progress.";
            })}>{state === "publishing" ? "Retry publication" : "Publish version"}</button>
          </>}
        </>}
      </section>}
    </div>}
    {busy && <p className="publish-progress" role="status">{progress || "Working…"}</p>}
  </section>;
}
