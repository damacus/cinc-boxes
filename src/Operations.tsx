import React, { useEffect, useRef, useState } from "react";
import { z } from "zod/mini";
import { useResource } from "./account-api.ts";
import { forecast, sampleWarning } from "./capacity.ts";
import { publishedDocs } from "./docs.ts";

const text=z.string(), optional=z.nullable(text);
const schema=z.object({
  usage:z.object({bytes:z.number(),reclaimable:z.number()}),
  samples:z.array(z.object({day:text,bytes:z.number()})),
  checks:z.array(z.object({sha256:text,checkedAt:text,result:text})),
  credentials:z.array(z.object({kind:text,owner:text,name:text,namespace:optional,lastUsed:optional,expires:optional,created:text})),
  sync:z.array(z.object({name:text,failed:z.boolean(),reportedAt:text,successfulAt:optional,
    changes:z.array(z.object({provider:text,architecture:text,version:text,change:text}))})),
});
const health=z.object({database:text,objects:text,github:text,gitlab:text});
const gib=1024**3;
const size=(bytes:number)=>bytes<1024**2 ? bytes.toLocaleString()+" bytes" : (bytes/gib).toLocaleString(undefined,{maximumFractionDigits:4})+" GiB";
const date=(value:string)=>new Date(value).toLocaleString();

function Dependencies() {
  const {data,error,refresh}=useResource("/api/admin/dependencies",health);
  return <div className="form-section">
    <div className="inline-controls"><h3>Dependencies</h3><button className="secondary" onClick={refresh}>Check again</button></div>
    {data ? <div className="registry-stats">{Object.entries({Database:data.database,"Object storage":data.objects,GitHub:data.github,GitLab:data.gitlab})
      .map(([name,status])=><div key={name}><small>{name}</small><strong>{status}</strong></div>)}</div>
      : <p role="status">{error||"Checking dependencies…"}</p>}
    <small>Identity checks test reachability. Sign-in credentials are never sent.</small>
  </div>;
}

export function Operations() {
  const [query,setQuery]=useState("days=90");
  const [capacity,setCapacity]=useState("");
  const [digest,setDigest]=useState("");
  const selected=new URLSearchParams(query).get("sha256");
  const returnToHistory=useRef(false);
  const heading=useRef<HTMLHeadingElement>(null);
  const digestInput=useRef<HTMLInputElement>(null);
  function filterDigest(value:string) {
    returnToHistory.current=true;
    const next=new URLSearchParams(query);
    next.set("sha256",value);
    setDigest(value);
    setQuery(next.toString());
  }
  const {data,error,refresh}=useResource("/api/admin/operations?"+query,schema);
  useEffect(()=>{
    if (!returnToHistory.current || (!data && !error)) return;
    returnToHistory.current=false;
    (error ? digestInput.current : heading.current)?.focus();
  },[data,error]);
  const run=data?.sync.find(item=>item.name==="run");
  const warning=sampleWarning(data?.samples??[]);
  const updates=data?.sync.filter(item=>item.name!=="run" && (item.failed || item.changes.length));
  const peak=Math.max(1,...(data?.samples??[]).map(item=>item.bytes));
  const now=Date.now();
  return <>
    <Dependencies />
    <form className="form-section" onSubmit={event=>{
      event.preventDefault();
      returnToHistory.current=false;
      const fields=new FormData(event.currentTarget);
      const next=new URLSearchParams({days:String(fields.get("days")),sha256:String(fields.get("sha256")).trim().toLowerCase()}).toString();
      if(next===query) refresh();
      setQuery(next);
    }}>
      <div className="inline-controls">
        <label>Retention period in days<input type="number" min="1" max="3650" required name="days" defaultValue="90"/></label>
        <label>Filter checks by SHA-256<input type="search" name="sha256" ref={digestInput} value={digest} onChange={e=>setDigest(e.target.value.trim())} pattern="[a-fA-F0-9]{64}" placeholder="All digests" /></label>
        <button className="secondary">Update preview</button>
      </div>
    </form>
    {!data ? <p role="status">{error||"Loading operations…"}</p> : <>
      <div className="form-section">
        <h3>Archive storage</h3>
        <div className="registry-stats">
          <div><small>Registered bytes</small><strong>{size(data.usage.bytes)}</strong></div>
          <div><small>Reclaimable after {new URLSearchParams(query).get("days")} days</small><strong>{size(data.usage.reclaimable)}</strong></div>
        </div>
        <small>Read-only estimate. Excludes referenced archives, holds and configured recovery fixtures. No files are deleted.</small>
        <label>Archive capacity in GiB<input type="number" min="0.01" step="any" value={capacity} onChange={e=>setCapacity(e.target.value)} /></label>
        {warning && <p role="status">{warning}</p>}
        {(!warning || data.usage.bytes>=Number(capacity)*gib && Number(capacity)>0) &&
          <strong role="status">{forecast(data.samples,data.usage.bytes,Number(capacity)*gib)}</strong>}
        <small>Based on net daily growth between the first and last samples in the past 30 days. Counts unique registered archives, excluding staging and backups.</small>
        {data.samples.length ? <details open><summary>Daily usage in UTC</summary>
          {data.samples.map(item=><div className="usage-sample" key={item.day}><span>{item.day}</span>
            <meter aria-label={"Usage on "+item.day} value={item.bytes} max={peak}/><span>{size(item.bytes)}</span></div>)}
        </details> : <p>Waiting for the integrity worker to record its first sample.</p>}
      </div>
      <div className="form-section">
        <h3>Bento sync</h3>
        <p>{run ? "Last run "+date(run.reportedAt)+(run.failed ? " failed" : " succeeded")+" · Last success "+(run.successfulAt ? date(run.successfulAt) : "None recorded") : "No completed run reported."}</p>
        <small>Current variants compared with the previous successful check for each box. Only changes, holds and failures appear below.</small>
        {run && !run.failed && !updates?.length && <p>No reported changes, holds or failures.</p>}
        {updates?.map(item=>
          <div key={item.name}><strong>{item.name}{item.failed && " · failed"}</strong> · {date(item.reportedAt)}
          {item.changes.map((change,i)=><p key={i}>{change.version} · {change.provider} / {change.architecture} · {change.change}</p>)}</div>)}
      </div>
      <div className="form-section">
        <h3 ref={heading} tabIndex={-1}>Integrity history</h3>
        <a href={publishedDocs+"recovery/"}>Recovery instructions</a>
        {selected && <div>Showing checks for <code>{selected}</code>
          <button type="button" className="secondary" onClick={()=>filterDigest("")}>Show all digests</button></div>}
        {!data.checks.length && <p>{selected ? "No matching checks recorded." : "No integrity checks recorded yet."}</p>}
        {data.checks.slice(0,100).map((item,i)=><div key={i}>
          <strong>{item.result!=="verified" && "Needs attention · "}{item.result}</strong> · {date(item.checkedAt)}
          {!selected && <div><code>{item.sha256}</code> <button type="button" className="text-button"
            aria-label={"Filter by digest "+item.sha256} onClick={()=>filterDigest(item.sha256)}>Filter by digest</button></div>}
        </div>)}
        <small>Showing up to 100 latest checks.</small>
      </div>
      <div className="form-section">
        <h3>Credential review</h3>
        <p>Check credentials expiring within 30 days, with no recorded use or idle for 90 days. Ask CLI owners to create replacements before revoking access.</p>
        {!data.credentials.length && <p>No unrevoked credentials.</p>}
        {data.credentials.map((item,i)=>{
          const expiry=item.expires ? Date.parse(item.expires)-now : Infinity;
          const flags=[expiry<=0 ? "Expired" : expiry<=30*86400000 ? "Expiring soon" : "",
            item.lastUsed && now-Date.parse(item.lastUsed)>=90*86400000 ? "Idle" : ""].filter(Boolean);
          return <div key={i}><strong>{[item.kind,item.name,...flags].join(" · ")}</strong>
            <p>Owner {item.owner} {item.namespace && " · "+item.namespace} · Created {date(item.created)}</p>
            <p>{item.lastUsed ? "Last use "+date(item.lastUsed) : "No use recorded"} · {item.expires ? "Expires "+date(item.expires) : "No expiry"}</p>
            <a href={item.kind==="service" ? "?view=services" : "?view=tokens"}>Manage {item.kind} credentials</a>
          </div>;
        })}
      </div>
    </>}
  </>;
}
