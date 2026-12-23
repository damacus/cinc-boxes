import React, { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Activity, Bot, PackageOpen, ArrowLeft, ArrowUpRight, Boxes, ClipboardList, KeyRound, Link2, LogOut, ShieldCheck, Upload, Users } from "lucide-react";
import { z } from "zod/mini";
import { statusSchema, accessSchema, auditSchema, releasesSchema, request, useResource } from "./account-api.ts";
import type { Account } from "./account-api.ts";
import "./account.css";
import { Operations } from "./Operations.tsx";

function date(value: string) {
  return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  async function run(action: () => Promise<void>, success = "") {
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await action();
      setMessage(success);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Request failed.");
    } finally {
      setBusy(false);
    }
  }
  return { busy, run, clear: () => setError(""), feedback: <>
    {error && <p className="feedback error" role="alert">{error}</p>}
    {message && <p className="feedback success" role="status">{message}</p>}
  </> };
}

export function LoadState({ error, refresh }: { error?: string; refresh: () => void }) {
  return error ? <div role="alert">{error} <button className="secondary" onClick={refresh}>Try again</button></div>
    : <p role="status">Loading…</p>;
}

function Confirm({ label, title, children, onConfirm, reason = false, danger = false }: {
  label: string; title: string; children: ReactNode; onConfirm: (reason: string) => Promise<void>;
  reason?: boolean; danger?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const action = useAction();
  const style = danger ? "primary danger" : "primary";
  return <>
    <button className={danger ? "secondary danger" : "secondary"} aria-label={title}
      onClick={() => { action.clear(); ref.current?.showModal(); }}>{label}</button>
    <dialog ref={ref} aria-label={title} onCancel={event => { if (action.busy) event.preventDefault(); }}>
      <form className="form-section" onSubmit={event => {
        event.preventDefault();
        const form = event.currentTarget;
        void action.run(async () => {
          const text = String(new FormData(form).get("reason") ?? "").trim();
          if (reason && !text) throw new Error("A reason is required.");
          await onConfirm(text);
          ref.current?.close();
          form.reset();
        });
      }}>
        <h2>{title}</h2>
        <p>{children}</p>
        {reason && <label>Reason for the audit history<textarea name="reason" required rows={3} maxLength={1000} /></label>}
        {action.feedback}
        <div className="inline-controls">
          <button className="secondary" disabled={action.busy} type="button" onClick={() => ref.current?.close()}>Cancel</button>
          <button className={style} disabled={action.busy}>{label}</button>
        </div>
      </form>
    </dialog>
  </>;
}

const sections = [
  { key: "namespaces", label: "My namespaces", Icon: Boxes },
  { key: "connections", label: "Connected accounts", Icon: Link2 },
  { key: "uploads", label: "Uploads", Icon: Upload },
  { key: "tokens", label: "CLI tokens", Icon: KeyRound },
];
const administration = [
  { key: "overview", label: "Overview", Icon: Activity },
  { key: "operations", label: "Operations", Icon: ShieldCheck },
  { key: "lifecycle", label: "Box lifecycle", Icon: PackageOpen },
  { key: "services", label: "Service accounts", Icon: Bot },
  { key: "access", label: "Publisher access", Icon: Users },
  { key: "tokens", label: "CLI tokens", Icon: KeyRound },
  { key: "releases", label: "Releases", Icon: Boxes },
  { key: "audit", label: "Audit history", Icon: ClipboardList },
];

export default function Workspace({ account, refresh, admin }: {
  account: Account; refresh: () => void; admin: boolean;
}) {
  const { user } = account;
  const current = account.identities?.find(identity => identity.current);
  const action = useAction();
  const menu = admin ? administration : sections;
  const selected = new URLSearchParams(location.search).get("view");
  const view = menu.find(item => item.key === selected) ?? menu[0];
  return <section className="interior workspace">
    <a className="back" href="/"><ArrowLeft size={18} /> Discover boxes</a>
    {!user ? <div className="login-panel">
      <h1>Sign in to Cinc Boxes</h1>
      <p>Manage your CLI tokens, view uploads and publish to your namespaces.</p>
      <p>Already have an account? Use your usual sign-in first. You can add another provider under <strong>Connected accounts</strong>.</p>
      {account.providers.length ? account.providers.map(provider =>
        <a className="primary" key={provider} href={`/auth/${provider}`}>Continue with {provider === "github" ? "GitHub" : "GitLab"} <ArrowUpRight size={18} /></a>)
        : <p role="status">Sign-in is unavailable on this registry. Maintainers can still <a href="/publish">publish with a token</a>.</p>}
    </div> : <>
      <div className="workspace-heading">
        <div><h1>{admin ? "Administration" : "My account"}</h1>
          <p className="muted">{current ? `${providerNames[current.provider]} · ${current.login}` : user.login} · Registry account ID {user.id}</p>
        </div>
        <div className="inline-controls">
          {user.admin && <a className="secondary" href={admin ? "/account" : "/admin"}><ShieldCheck size={18} />{admin ? "My account" : "Administration"}</a>}
          <button className="text-button" disabled={action.busy} onClick={() => action.run(async () => {
            await request("/api/account/logout", {});
            location.replace("/account");
          })}><LogOut size={16} /> Sign out</button>
        </div>
      </div>
      {action.feedback}
      {admin && !user.admin ? <p role="alert">You need administrator access to view this page. <a href="/account">Go to my account</a></p>
        : <div className="workspace-grid">
          <nav aria-label={admin ? "Administration" : "Account"}>
            {menu.map(({ key, label, Icon }) => <a key={key} href={`?view=${key}`} aria-current={view.key === key ? "page" : undefined}><Icon size={19} />{label}</a>)}
          </nav>
          <section aria-labelledby="workspace-title">
            <h2 id="workspace-title">{view.label}</h2>
            {admin ? <Admin view={view.key} /> : view.key === "tokens"
              ? <><IssueToken username={user.id} refresh={refresh} /><TokenList tokens={account.tokens} refresh={refresh} /></>
              : view.key === "connections" ? <Connections account={account} refresh={refresh} />
              : view.key === "uploads" ? <Uploads account={account} refresh={refresh} /> : <Namespaces account={account} />}
          </section>
        </div>}
    </>}
  </section>;
}

const providerNames = { github: "GitHub", gitlab: "GitLab" };
const authorisationOrigins = { github: "https://github.com", gitlab: "https://gitlab.com" };

function Connections({ account, refresh }: { account: Account; refresh: () => void }) {
  const [outcome] = useState(() => new URLSearchParams(location.search));
  const [removed, setRemoved] = useState("");
  const { identities, providers, recentProof } = account;
  const current = identities?.find(identity => identity.current);
  const linked = identities?.find(identity => identity.provider === outcome.get("linked"));
  const expired = outcome.get("error") === "expired";
  useEffect(() => {
    if (outcome.has("linked") || outcome.has("error")) history.replaceState(null, "", "?view=connections");
  }, [outcome]);
  if (!identities || !current) return <LoadState error="Could not verify your current sign-in." refresh={refresh} />;
  const changesAllowed = recentProof && !expired;
  async function changeConnection(action: "link" | "unlink", provider: string) {
    try {
      return await request("/api/account/" + action, { provider });
    } catch (failure) {
      // The proof window or the session may have expired since the page loaded.
      refresh();
      throw failure;
    }
  }
  return <>
    <p>Connect GitHub and GitLab to sign in to the same Cinc Boxes account. Both sign-ins share your namespaces, permissions and CLI tokens. Matching email addresses never connect accounts automatically.</p>
    {removed ? <p role="status" className="feedback success">{removed} disconnected.</p>
      : outcome.get("error") === "conflict" ? <p role="alert" className="feedback error">
        That sign-in is already in use or reserved for an administrator. No accounts were merged.
      </p> : outcome.get("error") === "cancelled" ? <p role="status">Cancelled. Your sign-ins have not changed.</p>
      : outcome.get("error") === "mismatch" ? <p role="alert" className="feedback error">Verification failed. Choose the account you originally signed in with.</p>
      : linked && <p role="status" className="feedback success">Connected {providerNames[linked.provider]} as {linked.login}.</p>}
    {!changesAllowed && <div className="connection-check">
      <p role="status">For your security, sign in again as <strong>{current.login}</strong> before changing connections. Make the change within ten minutes.</p>
      {providers.includes(current.provider)
        ? <a className="secondary" href={`/auth/${current.provider}?continue=connections`}>Verify with {providerNames[current.provider]} <ArrowUpRight size={16} /></a>
        : <p>This provider is unavailable. Contact your registry administrator.</p>}
    </div>}
    {Array.from(new Set([current.provider, ...identities.map(identity => identity.provider), ...providers])).map(provider => {
      const identity = identities.find(item => item.provider === provider);
      const name = providerNames[provider];
      return <div className="work-row connection" key={provider}>
        <div>
          <strong>{name}</strong>
          {identity?.current && <span className="connection-current">Current sign-in</span>}
          <small>{identity ? `${identity.login} · ${identity.id}` : "Not connected"}</small>
          {identity?.current && <small>{identities.length === 1
            ? "Keep at least one sign-in connected."
            : "Sign in with another connected provider to manage this sign-in."}</small>}
          {identity && !identity.current && !identity.canUnlink && <small>This sign-in must stay connected.</small>}
        </div>
        {changesAllowed && (!identity ? <Confirm label={`Connect ${name}`} title={`Connect ${name} to this account?`} onConfirm={async () => {
          const result = await changeConnection("link", provider);
          const url = new URL(z.object({ url: z.string() }).parse(result).url);
          if (url.origin !== authorisationOrigins[provider]) throw new Error("Unexpected sign-in address. Please try again.");
          location.assign(url.href);
        }}>
          Check that you’re signed in to the right {name} account. After you authorise it, that account will have access to the same Cinc Boxes permissions as {current.login}.
        </Confirm> : !identity.current && identity.canUnlink && <Confirm label="Disconnect" title={`Disconnect ${name} account ${identity.login}?`} danger onConfirm={async () => {
          await changeConnection("unlink", provider);
          setRemoved(name);
          refresh();
        }}>
          This signs out {name} sessions and cancels unused sign-in codes. Your CLI tokens remain active. You can still sign in with {providerNames[current.provider]} as {current.login}.
        </Confirm>)}
      </div>;
    })}
  </>;
}

function publishLink(item: { box: string; version: string }) {
  return "/publish?" + new URLSearchParams({ box: item.box, version: item.version }).toString();
}

function Namespaces({ account }: { account: Account }) {
  return <>
    {account.namespaces.length === 0 ? <p>Ask an administrator for publisher access. You can already <a href="?view=tokens">create a download token</a>.</p>
      : account.namespaces.map(name => <div className="work-row" key={name}>
        <strong>{name}/*</strong><a href={`/publish?namespace=${encodeURIComponent(name)}`}>Publish a box</a>
      </div>)}
    <h3>Drafts and pending releases</h3>
    {!account.drafts.length && <p>No releases in progress.</p>}
    {account.drafts.map(item => <div className="work-row" key={item.box + "/" + item.version}>
      <div><strong>{item.box}</strong> · {item.version}<small>{item.status}</small></div>
      <a href={publishLink(item)}>Continue</a>
    </div>)}
  </>;
}

function Uploads({ account, refresh }: { account: Account; refresh: () => void }) {
  return <>
    <p>Up to 100 recent uploads. Select the original file to resume a browser upload. <button className="text-button" onClick={refresh}>Refresh</button></p>
    {!account.uploads.length && <p>No uploads yet.</p>}
    {account.uploads.map((item, index) => <div className="work-row" key={index}>
      <div><strong>{item.box}</strong> · {item.version}
        <small>{item.provider} · {item.architecture} · {date(item.lastActivity)}</small>
        {item.status === "open" && <progress aria-label={`Upload progress for ${item.box} ${item.version}`} value={item.uploaded} max={item.bytes} />}
        <small>{item.status} · {item.uploaded.toLocaleString()} of {item.bytes.toLocaleString()} bytes</small>
        {item.stockUpload && item.status === "open" && <small>If interrupted, retry the publish command in Vagrant.</small>}
      </div>
      <a href={publishLink(item) + "&" + new URLSearchParams({ provider: item.provider, architecture: item.architecture }).toString()}>
        {item.resumable ? "Resume" : "View version"}
      </a>
    </div>)}
  </>;
}

function IssueToken({ username, refresh }: { username: string; refresh: () => void }) {
  const [secret, setSecret] = useState<{ value: string; label: string }>();
  const [copied, setCopied] = useState("");
  const secretField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (secret) secretField.current?.focus();
  }, [secret]);
  const action = useAction();
  return <>
    <form className="form-section" onSubmit={event => {
      event.preventDefault();
      const form = event.currentTarget;
      void action.run(async () => {
        const { token } = z.object({ token: z.string() }).parse(await request("/api/account/tokens", Object.fromEntries(new FormData(form))));
        setSecret({ value: token, label: "New token" });
        form.reset();
        refresh();
      });
    }}>
      <p>Point Vagrant at this registry before using a token or sign-in code.</p>
      <code>export VAGRANT_SERVER_URL={window.location.origin}</code>
      <div className="inline-controls">
        <label>Token name<input name="name" required maxLength={80} placeholder="Build runner" /></label>
        <label>Access<select name="scope"><option value="download">Download</option><option value="publish">Publish</option></select></label>
        <button className="primary" disabled={action.busy || !!secret}>Create token</button>
      </div>
      <p>In the same shell, use <code>VAGRANT_CLOUD_TOKEN</code> or <code>vagrant cloud auth login --token</code>. Logging out locally leaves your token active here.</p>
      <details><summary>Interactive Vagrant sign-in</summary>
        <p>Enter your registry account ID <strong>{username}</strong> as your username. Paste the single-use code at the password prompt within five minutes.</p>
        <button type="button" className="secondary" disabled={action.busy || !!secret} onClick={() => action.run(async () => {
          const { code } = z.object({ code: z.string() }).parse(await request("/api/account/code", {}));
          setSecret({ value: code, label: "Single-use code" });
        })}>Generate code</button>
      </details>
      {action.feedback}
      {secret && <div className="new-secret">
        <p role="status">{secret.label} created. Save it now. You won’t see it again.</p>
        <label>{secret.label}<input ref={secretField} autoComplete="off" readOnly value={secret.value} onFocus={event => event.target.select()} /></label>
        <div className="inline-controls">
          <button type="button" className="secondary" onClick={async () => {
            try { await navigator.clipboard.writeText(secret.value); setCopied("Copied"); }
            catch { setCopied("Select and copy the value manually."); }
          }}>Copy</button>
          <button type="button" className="text-button" onClick={() => { setSecret(undefined); setCopied(""); }}>Dismiss</button>
          <span role="status">{copied}</span>
        </div>
      </div>}
    </form>
  </>;
}

function TokenList({ tokens, refresh, people }: { tokens: Account["tokens"]; refresh: () => void; people?: Map<string, string> }) {
  const [query, setQuery] = useState("");
  const visible = tokens.filter(token => [token.name, token.userId, people?.get(token.userId)].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  return <>
    {people && <label className="search"><span className="sr-only">Filter tokens</span><input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Filter by owner or token name" /></label>}
    {!visible.length && <p>{query ? "No matching tokens." : "No tokens yet."}</p>}
    {visible.map(token => <div className="work-row" key={token.id}>
      <div><strong>{token.name}</strong> · {token.scope}
        {people && <small>{people.get(token.userId)} · Registry account ID {token.userId}</small>}
        <small>Created {date(token.createdAt)} · {token.lastUsedAt ? "Last used " + date(token.lastUsedAt) : "Never used"}</small>
      </div>
      {token.revokedAt ? <small>Revoked {date(token.revokedAt)}</small> :
        <Confirm label="Revoke" title={`Revoke token “${token.name}”?`} danger onConfirm={async () => {
          await request(people ? "/api/admin/tokens/revoke" : "/api/account/tokens/revoke", { id: token.id });
          refresh();
        }}>Any client using this token for registry account ID {token.userId} will lose access immediately. This cannot be undone.</Confirm>}
    </div>)}
  </>;
}

function Admin({ view }: { view: string }) {
  const access = useResource(view === "access" || view === "tokens" ? "/api/admin/access" : null, accessSchema);
  if (view === "operations") return <Operations />;
  if (view === "overview") return <Overview />;
  if (view === "services") return <Services />;
  if (view === "lifecycle") return <Lifecycle />;
  if (view === "releases") return <Releases />;
  if (view === "audit") return <Audit />;
  if (!access.data) return <LoadState {...access} />;
  const people = new Map(access.data.users.map(user => [
    user.id, user.identities.map(identity => `${identity.login} (${identity.id})`).join(" · ") || "No connected sign-ins",
  ]));
  return view === "tokens" ? <TokenList people={people} tokens={access.data.tokens} refresh={access.refresh} />
    : <Access data={access.data} people={people} refresh={access.refresh} />;
}

function Access({ data, people, refresh }: { data: z.infer<typeof accessSchema>; people: Map<string, string>; refresh: () => void }) {
  const [userId, setUser] = useState("");
  const [namespace, setNamespace] = useState("bento");
  const [message, setMessage] = useState("");
  const name = namespace.trim();
  async function change(id: string, ns: string, grant: boolean) {
    await request("/api/admin/grants", { userId: id, namespace: ns, grant });
    setMessage(`${grant ? "Granted" : "Revoked"} ${ns}/* access for registry account ID ${id}.`);
    setUser("");
    refresh();
  }
  return <>
    <p>Check the connected sign-ins before granting access. The registry account ID stays the same even if the original sign-in is disconnected.</p>
    <div className="form-section inline-controls">
      <label>Account<select value={userId} onChange={event => setUser(event.target.value)}>
        <option value="">Choose an account</option>
        {data.users.map(user => <option key={user.id} value={user.id} disabled={!user.identities.length}>{people.get(user.id)} · Registry account ID {user.id}</option>)}
      </select></label>
      <label>Namespace<input value={namespace} onChange={event => setNamespace(event.target.value)} maxLength={80} /></label>
      {!userId || !name ? <button className="secondary" disabled>Grant access</button>
        : data.grants.some(grant => grant.userId === userId && grant.namespace === name) ? <p>Already granted</p>
        : <Confirm label="Grant access" title={`Grant access to ${name}/*?`} onConfirm={() => change(userId, name, true)}>
          Grant publication under <strong>{name}/*</strong> to registry account ID <strong>{userId}</strong>?
          <br />Connected sign-ins include <strong>{people.get(userId)}</strong>.
        </Confirm>}
    </div>
    {message && <p role="status">{message}</p>}
    {data.legacyGrants.length > 0 && <>
      <h3>Legacy publishing tokens</h3>
      <p>Ensure the publisher has an account and a replacement token before revoking access.</p>
      {data.legacyGrants.map(({ id, namespace: ns, grantedAt }) => <div className="work-row" key={id}>
        <div><strong>{ns}/*</strong> · {id.slice(0, 8)}<small>Granted {date(grantedAt)}</small></div>
        <Confirm label="Revoke" danger title={`Revoke legacy token ${id.slice(0, 8)} for ${ns}/*?`} onConfirm={async () => {
          await request("/api/admin/legacy/revoke", { id });
          setMessage(`Revoked legacy publishing access to ${ns}/*.`);
          refresh();
        }}>Clients using this token will lose publishing access to {ns}/*.</Confirm>
      </div>)}
    </>}
    <h3>Current publishers</h3>
    {!data.grants.length && <p>No publisher access granted.</p>}
    {data.grants.map(({ userId: id, namespace: ns, grantedAt }) => <div className="work-row" key={id + "/" + ns}>
      <div><strong>{people.get(id)}</strong> · {ns}/*<small>Registry account ID {id} · Granted {date(grantedAt)}</small></div>
      <Confirm label="Revoke" title={`Revoke access to ${ns}/* for registry account ID ${id}?`} danger onConfirm={() => change(id, ns, false)}>
        {people.get(id)} will lose publishing access to this namespace, including through CLI tokens.
      </Confirm>
    </div>)}
  </>;
}

function Releases() {
  const [query, setQuery] = useState("");
  const [message, setMessage] = useState("");
  const releases = useResource("/api/admin/releases?q=" + encodeURIComponent(query), releasesSchema);
  return <>
    <form className="inline-controls" onSubmit={event => {
      event.preventDefault();
      setQuery(String(new FormData(event.currentTarget).get("query") ?? "").trim());
      setMessage("");
    }}>
      <label className="search"><span className="sr-only">Box name</span><input name="query" type="search" maxLength={200} placeholder="Search box names or versions" /></label>
      <button className="primary">Search</button>
    </form>
    {message && <p role="status">{message}</p>}
    {!releases.data ? <LoadState {...releases} /> : <>
      {!releases.data.releases.length && <p>No releases found.</p>}
      {releases.data.releases.length === 100 && <p>Showing the first 100 results. Refine your search to see more.</p>}
      {releases.data.releases.map(({ name, version, revoked, reason, variants }) => {
        const label = revoked ? "Restore" : "Revoke";
        return <div className="work-row" key={name + "/" + version}>
          <div><strong>{name}</strong> · {version} · {revoked ? "Revoked" : "Published"}
            {reason && <small>{reason}</small>}
            <details><summary>{variants.length} {variants.length === 1 ? "variant" : "variants"}</summary>
              {variants.map(item => <small key={item.provider + item.architecture}>{item.provider} · {item.architecture} · SHA-256 {item.sha256}</small>)}
            </details>
          </div>
          <Confirm danger={!revoked} label={label} title={`${label} ${name} ${version}?`} reason onConfirm={async text => {
            await request("/api/admin/releases", { name, version, action: revoked ? "restore" : "revoke", reason: text });
            setMessage(`${name} ${version} ${revoked ? "restored" : "revoked"}.`);
            releases.refresh();
          }}>
            {revoked ? "All variants will be listed and available for download again." : "This hides the release and stops future downloads of all its variants. The archives are retained."}
          </Confirm>
        </div>;
      })}
    </>}
  </>;
}

function Audit() {
  const [filters, setFilters] = useState("");
  const [page, setPage] = useState(1);
  const query = new URLSearchParams(filters);
  query.set("page", String(page));
  query.set("limit", "50");
  const audit = useResource("/api/admin/audit?" + query.toString(), auditSchema);
  const { data } = audit;
  return <>
    <p>Search all recorded events. Dates and times are in UTC.</p>
    <form className="form-section" onSubmit={event => {
      event.preventDefault();
      const search = new URLSearchParams();
      for (const [name, value] of new FormData(event.currentTarget)) {
        if (typeof value === "string" && value.trim()) search.set(name, value.trim());
      }
      if (filters === search.toString() && page === 1) audit.refresh();
      setFilters(search.toString());
      setPage(1);
    }} onReset={() => { setFilters(""); setPage(1); }}>
      <div className="inline-controls">
        <label>Actor<input type="search" name="actor" maxLength={100} /></label>
        <label>Action<input type="search" name="action" maxLength={100} /></label>
        <label>Target<input type="search" name="target" maxLength={100} /></label>
      </div>
      <div className="inline-controls">
        <label>From<input type="date" name="from" /></label>
        <label>To<input type="date" name="to" /></label>
        <button className="primary">Apply filters</button>
        <button className="secondary" type="reset">Clear</button>
      </div>
    </form>
    {!data ? <LoadState {...audit} /> : <>
      <p>{data.total > 10000 ? "Narrow the filters to 10,000 events to export." :
        <a href={"/api/admin/audit.csv?"+filters} download>Export all matching events as CSV</a>} · Free-text reasons are excluded.</p>
      <div className="inline-controls" role="group" aria-label="Audit pages">
        <p role="status">{data.total ? `${data.total} ${data.total === 1 ? "event" : "events"} · Page ${data.page} of ${Math.ceil(data.total / data.limit)}` : "No matching events."}</p>
        {data.total > data.limit && <>
          <button className="secondary" disabled={data.page === 1} onClick={() => setPage(data.page - 1)}>Previous</button>
          <button className="secondary" disabled={data.page * data.limit >= data.total} onClick={() => setPage(data.page + 1)}>Next</button>
        </>}
      </div>
      {data.events.map((event, index) => <div className="work-row" key={index}>
        <div><strong>{event.action}</strong> · {event.target}<small>Registry account ID {event.actor}</small>
          {event.reason && <p>{event.reason}</p>}
        </div>
        <small>{new Date(event.createdAt).toUTCString()}</small>
      </div>)}
    </>}
  </>;
}

const statistics = z.object({
  storageBytes: z.number(), bytes: z.number(), downloads: z.number(), active: z.number(),
  variants: z.array(z.object({
    name: z.string(), version: z.string(), provider: z.string(), architecture: z.string(),
    bytes: z.number(), downloads: z.number(), ranges: z.number(),
  })),
});

function size(bytes: number) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let i = 0;
  while (bytes >= 1024 && i < units.length - 1) { bytes /= 1024; i++; }
  return bytes.toLocaleString(undefined, { maximumFractionDigits: 2 }) + " " + units[i];
}

function Overview() {
  const stats = useResource("/api/admin/statistics", statistics);
  const status = useResource("/api/status?summary=1", statusSchema);
  const action = useAction();
  const [query, setQuery] = useState("");
  const data = stats.data;
  const visible = data?.variants.filter(row =>
    [row.name, row.version, row.architecture, row.provider].join(" ").includes(query.trim().toLowerCase()));
  return <>
    {data ? <>
      <div className="registry-stats">
        {[
          ["Stored artifacts", size(data.storageBytes)], ["Transferred", size(data.bytes)],
          ["Downloads", data.downloads.toLocaleString()], ["Active on this replica", data.active.toLocaleString()],
        ].map(([label, value]) => <div key={label}><small>{label}</small><strong>{value}</strong></div>)}
      </div>
      <div className="form-section inline-controls">
        <label>Top 100 variants by traffic<input type="search" value={query} onChange={event => setQuery(event.target.value)}
          placeholder="Box, version, provider or architecture" /></label>
        <button className="secondary" onClick={stats.refresh}>Refresh</button>
      </div>
      {!visible?.length && <p>{query ? "No matching downloads." : "No recorded downloads yet."}</p>}
      {visible?.map(row => <div className="work-row" key={[row.name,row.version,row.provider,row.architecture].join("/")}>
        <div><strong>{row.name}</strong> · {row.version}<small>{row.provider} · {row.architecture}</small></div>
        <div>{row.downloads.toLocaleString()} downloads · {size(row.bytes)}<small>{row.ranges.toLocaleString()} range requests</small></div>
      </div>)}
    </> : <LoadState {...stats} />}
    <h3>Maintenance notice</h3>
    {status.data ? <form className="form-section" onSubmit={event => {
      event.preventDefault();
      const message = new FormData(event.currentTarget).get("message");
      void action.run(async () => {
        await request("/api/admin/maintenance", { message });
        status.refresh();
      }, "Public notice updated. Reload to see the new banner.");
    }}>
      <label>Public message<textarea key={status.data.message} name="message" maxLength={500} defaultValue={status.data.message} /></label>
      <p>This appears on every page. Leave blank to remove the notice. Downloads and publishing stay available.</p>
      <div className="inline-controls"><button className="primary" disabled={action.busy}>Save notice</button><a href="/status">View status</a></div>
      {action.feedback}
    </form> : <LoadState {...status} />}
  </>;
}

const services = z.object({
  namespaces: z.array(z.string()),
  accounts: z.array(z.object({
    id: z.string(), name: z.string(), namespace: z.string(), createdBy: z.string(),
    expiresAt: z.string(), revokedAt: z.nullable(z.string()), expired: z.boolean(),
  })),
});

function Services() {
  const { data, refresh, error } = useResource("/api/admin/services", services);
  const action = useAction();
  const [secret, setSecret] = useState("");
  return <>
    <p>Give a CI job publish access to one namespace. Access expires automatically and is independent of the creator’s account.</p>
    {secret ? <div className="new-secret">
      <p role="status">Save this token in your CI secret store now. You won’t see it again.</p>
      <label>Publisher token<input readOnly autoComplete="off" value={secret} onFocus={event => event.target.select()} /></label>
      <button className="secondary" onClick={() => setSecret("")}>Done</button>
    </div> : !data ? <LoadState error={error} refresh={refresh} /> : data.namespaces.length ? <form className="form-section" onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      void action.run(async () => {
        const result = await request("/api/admin/services", { ...Object.fromEntries(values), days: Number(values.get("days")) });
        setSecret(z.object({ token: z.string() }).parse(result).token);
        refresh();
      });
    }}>
      <div className="inline-controls">
        <label>Job name<input name="name" required maxLength={80} placeholder="Nightly build" /></label>
        <label>Namespace<select name="namespace" required defaultValue=""><option disabled value="">Select namespace</option>
          {data.namespaces.map(ns => <option key={ns}>{ns}</option>)}</select></label>
        <label>Lifetime in days<input type="number" name="days" defaultValue={30} required min={1} max={90} /></label>
        <button className="primary" disabled={action.busy}>Create account</button>
      </div>
      {action.feedback}
    </form> : <p>Create a namespace from <a href="?view=access">Publisher access</a> first.</p>}
    {data?.accounts.map(item => <div className="work-row" key={item.id}>
      <div><strong>{item.name}</strong> · {item.namespace}/*
        <small>Created by {item.createdBy} · {item.id}</small>
        <small>{item.revokedAt ? "Revoked " + date(item.revokedAt) : (item.expired ? "Expired " : "Expires ") + date(item.expiresAt)}</small>
      </div>
      {!item.revokedAt && !item.expired && <Confirm label="Revoke" danger title={`Revoke ${item.name}?`} onConfirm={async () => {
        await request("/api/admin/services/revoke", { id: item.id });
        setSecret("");
        refresh();
      }}>Jobs using this account will lose publishing access to {item.namespace} immediately.</Confirm>}
    </div>)}
  </>;
}

function Lifecycle() {
  const notices = useResource("/api/admin/lifecycle", statusSchema);
  const [name, setName] = useState("");
  const [lifecycle, setLifecycle] = useState("deprecated");
  const [replacement, setReplacement] = useState("");
  const [saved, setSaved] = useState("");
  return <>
    <p>Deprecated boxes remain available. Retiring a box hides it from the catalogue and blocks downloads. Reactivate it to restore access to its published releases.</p>
    <div className="form-section">
      <div className="inline-controls">
        <label>Box name<input value={name} placeholder="bento/ubuntu-22.04" onChange={event => setName(event.target.value)} /></label>
        <label>Lifecycle<select value={lifecycle} onChange={event => setLifecycle(event.target.value)}>
          <option value="active">Active</option><option value="deprecated">Deprecated</option><option value="retired">Retired</option>
        </select></label>
      </div>
      {lifecycle !== "active" && <label>Replacement box (optional)<input value={replacement} placeholder="bento/ubuntu-24.04"
        onChange={event => setReplacement(event.target.value)} /></label>}
      {name.trim() && <Confirm label="Apply change" danger={lifecycle === "retired"} title={`Mark ${name.trim()} as ${lifecycle}?`}
        onConfirm={async () => {
          await request("/api/admin/lifecycle", { name: name.trim(), lifecycle, replacement: lifecycle === "active" ? "" : replacement.trim() });
          notices.refresh();
          setName("");
          setReplacement("");
          setSaved(name.trim() + " marked as " + lifecycle + ".");
        }}>{lifecycle === "retired" ? "Existing clients will lose download access." : "The catalogue will reflect the new lifecycle."}</Confirm>}
      {saved && <p role="status">{saved}</p>}
    </div>
    {!notices.data ? <LoadState {...notices} /> : notices.data.notices.map(item => <div className="work-row" key={item.name}>
      <div><strong>{item.name}</strong> · {item.lifecycle}{item.replacement && <small>Use {item.replacement}</small>}</div>
      <button className="secondary" onClick={() => {
        setName(item.name);
        setLifecycle(item.lifecycle);
        setReplacement(item.replacement ?? "");
      }}>Edit</button>
    </div>)}
  </>;
}
