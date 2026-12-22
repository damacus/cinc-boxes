import React, { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowUpDown, Box, Check, ChevronDown, Copy, Cpu, Download, Layers3, Search, X } from "lucide-react";
import { architectures, boxPath, catalogueRows, examples, formatDate, kitchenSupport, providers } from "./catalog.ts";
import { accountSchema, statusSchema, useResource } from "./account-api.ts";
import Workspace, { LoadState } from "./Account.tsx";
import { Publish } from "./Publish.tsx";
import type { Dispatch, MouseEvent, ReactNode, SetStateAction } from "react";
import type { LucideIcon } from "lucide-react";
import type { z } from "zod/mini";
import { catalogueSchema, decodeResponse, publishedBoxSchema } from "./api.ts";
import type { PublishedBox } from "./api.ts";
import type { CatalogueSort } from "./catalog.ts";
import { publishedDocs } from "./docs.ts";

const featuredProviders = ["virtualbox", "vmware_desktop", "parallels", "libvirt", "qemu"];
const providerOptions = [...featuredProviders, ...Object.keys(providers).filter(provider => !featuredProviders.includes(provider))];
const sortOptions: Record<CatalogueSort, string> = { recent: "Recently released", name: "Box name" };
const sortKeys: CatalogueSort[] = ["recent", "name"];
const pageSize = 20;
const maxSearchLength = 200;

type Resource<T> = { url: string; attempt: number } & (
  { data: T | null; failed?: false } | { failed: true; data?: never }
);
type FilterName = "provider" | "architecture" | "sort";

function useCatalogueResource<T>(url: string | null, schema: z.ZodMiniType<T>, delay = 0) {
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<Resource<T> | null>(null);

  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    async function read(url: string) {
      try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok && response.status !== 404) throw new Error("Could not load boxes.");
        const payload: unknown = response.ok ? await response.json() : null;
        const data = response.ok ? decodeResponse(schema, payload, "Could not load boxes.") : null;
        if (!controller.signal.aborted) setResult({ url, attempt, data });
      } catch {
        if (!controller.signal.aborted) setResult({ url, attempt, failed: true });
      }
    }
    const timer = setTimeout(() => void read(url), delay);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [url, schema, delay, attempt]);

  return {
    result: result?.url === url && result.attempt === attempt ? result : null,
    retry: () => retry(value => value + 1),
  };
}

export function App() {
  const path = window.location.pathname;
  const demo = import.meta.env.DEV && new URLSearchParams(window.location.search).has("demo");
  const workspace = path === "/admin" || path === "/account";
  useEffect(() => {
    if (!workspace && path !== "/publish") return;
    // Never show a cached secret or stale permissions when returning from another page.
    function revalidate(event: PageTransitionEvent) {
      if (event.persisted) window.location.reload();
    }
    window.addEventListener("pageshow", revalidate);
    return () => window.removeEventListener("pageshow", revalidate);
  }, [workspace, path]);
  const account = useResource(workspace || path === "/publish" ? "/api/account" : null, accountSchema);
  const showNotices = path === "/status" || path.startsWith("/boxes/");
  const status = useResource(demo ? null : showNotices ? "/api/status" : "/api/status?summary=1", statusSchema);
  const retired = status.data?.notices.find(item => item.lifecycle === "retired" && path === "/boxes/" + boxPath(item.name));
  const home = demo ? "/?demo" : "/";
  const detail = /^\/boxes\/([^/]+\/[^/]+)$/.exec(path)?.[1];
  return <>
    <a className="skip" href="#main">Skip to content</a>
    <header className="site-header">
      <a className="wordmark" aria-label="Cinc" href="https://cinc.sh/"><img src="/cinc.png" alt="" /><span>Cinc</span></a>
      <a className="site-title" href={home}>Cinc Boxes</a>
      <nav aria-label="Main navigation">
        <a href={import.meta.env.VITE_BOX_DOCS_URL || publishedDocs}>Docs</a>
        <a href="/status" aria-current={path === "/status" ? "page" : undefined}>Status</a>
        <a href="/publish" aria-current={path === "/publish" ? "page" : undefined}>Publish</a>
        <a href="/account" aria-current={workspace ? "page" : undefined}>Account</a>
      </nav>
    </header>
    <main id="main" tabIndex={-1}>
      {status.data?.message && <p className="notice" role="status"><strong>Maintenance</strong> · {status.data.message}</p>}
      {path === "/status" ? <section className="workspace interior">
        <a className="back" href={home}>Back to catalogue</a>
        <h1>Registry status</h1>
        {status.data ? <>
          <p>Registry database reachable · Checked {new Date(status.data.checkedAt).toLocaleString()}</p>
          <button className="text-button" onClick={status.refresh}>Check again</button>
          <h3>Box notices</h3>
          {!status.data.notices.length && <p>No deprecated or retired boxes.</p>}
          {status.data.notices.map(item => <div className="work-row" key={item.name}>
            <strong>{item.name}</strong>{item.lifecycle}
            {item.replacement && <a href={"/boxes/" + boxPath(item.replacement)}>Use {item.replacement}</a>}
          </div>)}
        </> : <LoadState {...status} />}
      </section> : retired ? <section className="interior">
        <a className="back" href={home}>Back to catalogue</a>
        <h1>{retired.name} is retired</h1>
        {retired.replacement && <a href={"/boxes/" + boxPath(retired.replacement)}>Use {retired.replacement}</a>}
      </section> : workspace ? account.data ? <Workspace account={account.data} refresh={account.refresh} admin={path === "/admin"} /> : <LoadState {...account} />
        : path === "/publish" ? account.data || account.error ? <Publish session={!!account.data?.namespaces.length} /> : <LoadState {...account} />
        : path === "/" ? <Catalogue demo={demo} />
        : detail ? <BoxPage path={detail} demo={demo} home={home} />
        : <BoxNotFound home={home} />}
    </main>
  </>;
}

function BoxNotFound({ home }: { home: string }) {
  return <><h1>Box not found</h1><a href={home}>Back to catalogue</a></>;
}

function BoxPage({ path, demo, home }: { path: string; demo: boolean; home: string }) {
  const { result, retry } = useCatalogueResource(demo ? null : `/api/catalogue/${path}`, publishedBoxSchema);
  const example = demo && examples.find(box => boxPath(box.name) === path);
  if (!demo && !result) return <p role="status">Loading box…</p>;
  if (result?.failed) return <LoadError retry={retry}>The box could not load.</LoadError>;
  const box = example || result?.data;
  return box ? <Details box={box} home={home} /> : <BoxNotFound home={home} />;
}

function LoadError({ children, retry }: { children: ReactNode; retry: () => void }) {
  return <p className="catalogue-status" role="alert">{children} <button className="text-button" onClick={retry}>Try again</button></p>;
}

function Catalogue({ demo }: { demo: boolean }) {
  const initial = new URLSearchParams(window.location.search);
  const [query, setQuery] = useState((initial.get("q") || "").slice(0, maxSearchLength));
  const [selectedProviders, setProviders] = useState(initial.getAll("provider").filter(value => Object.hasOwn(providers, value)));
  const requestedArchitecture = initial.get("arch") ?? "";
  const [architecture, setArchitecture] = useState(architectures.includes(requestedArchitecture) ? requestedArchitecture : "");
  const [sort, setSort] = useState<CatalogueSort>(initial.get("sort") === "name" ? "name" : "recent");
  const [page, setPage] = useState(() => {
    const requested = Number(initial.get("page"));
    return Number.isSafeInteger(requested) && requested > 0 && requested <= 100_000 ? requested : 1;
  });
  const [popover, setPopover] = useState<FilterName | "">("");
  const [pending, setPending] = useState<string[]>([]);
  const [providerQuery, setProviderQuery] = useState("");
  const controls = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const params = new URLSearchParams();
  if (query) params.set("q", query);
  selectedProviders.forEach(provider => params.append("provider", provider));
  if (architecture) params.set("arch", architecture);
  if (sort !== "recent") params.set("sort", sort);
  if (page > 1) params.set("page", String(page));
  if (demo) params.set("demo", "");
  const search = params.toString();
  params.set("limit", String(pageSize));
  const { result, retry } = useCatalogueResource(demo ? null : `/api/catalogue?${params}`, catalogueSchema, 180);
  const demoRows = demo ? catalogueRows(examples, { query, selectedProviders, architecture, sort }) : [];
  const data = result?.data;
  const total = demo ? demoRows.length : data?.total ?? 0;
  const currentPage = data?.page ?? page;
  const limit = data?.limit ?? pageSize;
  const pageCount = Math.max(1, Math.ceil(total / limit));
  const rows = demo ? demoRows.slice((page - 1) * pageSize, page * pageSize) : (data?.boxes ?? []).map(toRow);
  const loading = !demo && !result;
  const failed = result?.failed || (!demo && result && !data);

  useEffect(() => {
    window.history.replaceState(null, "", search ? `?${search}` : "/");
  }, [search]);

  useEffect(() => {
    if ((demo || data) && page > pageCount) setPage(pageCount);
  }, [demo, data, page, pageCount]);

  useEffect(() => {
    if (!popover) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !controls.current?.contains(event.target)) setPopover("");
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPopover("");
        trigger.current?.focus();
      }
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [popover]);

  function toggle(name: FilterName, event: MouseEvent<HTMLButtonElement>) {
    trigger.current = event.currentTarget;
    if (name === "provider" && popover !== name) {
      setPending(selectedProviders);
      setProviderQuery("");
    }
    setPopover(popover === name ? "" : name);
  }

  function close() {
    setPopover("");
    trigger.current?.focus();
  }

  function change<T>(setter: Dispatch<SetStateAction<T>>, value: SetStateAction<T>) {
    setter(value);
    setPage(1);
  }
  const toggleProvider = (provider: string) => change(setProviders, values => toggleItem(values, provider));
  const clear = () => { setProviders([]); setArchitecture(""); setSort("recent"); setQuery(""); setPage(1); setPopover(""); };
  const active = Boolean(selectedProviders.length || architecture || query || sort !== "recent");
  return <section className="catalogue">
    <h1>Discover boxes</h1>
    <div className="toolbar" ref={controls}>
      <label className="search"><Search size={24} /><input type="search" aria-label="Search boxes" maxLength={maxSearchLength}
        placeholder="Search by namespace/name (e.g. bento/ubuntu-24.04)" value={query} onChange={event => change(setQuery, event.target.value)} /></label>
      <div className="filter provider-filter">
        <FilterButton name="provider" icon={Layers3} open={popover} onClick={toggle}>Provider</FilterButton>
        {popover === "provider" && <div id="provider-panel" className="popover provider-panel" aria-label="Filter by provider">
          <label className="search option-search"><Search size={21} /><input autoFocus type="search" aria-label="Search providers"
            placeholder="Search providers…" value={providerQuery} onChange={event => setProviderQuery(event.target.value)} /></label>
          <div className="provider-options">
            {providerOptions.filter(key => `${key} ${providers[key]}`.toLowerCase().includes(providerQuery.trim().toLowerCase()))
              .map(key => <label className="check-option" key={key}><input type="checkbox" checked={pending.includes(key)}
                onChange={() => setPending(values => toggleItem(values, key))} />{providers[key]}</label>)}
            {!providerOptions.some(key => `${key} ${providers[key]}`.toLowerCase().includes(providerQuery.trim().toLowerCase())) && <p className="muted">No matching providers.</p>}
          </div>
          <div className="popover-actions"><button className="text-button" onClick={() => setPending([])}>Clear</button>
            <button className="primary" onClick={() => { change(setProviders, pending); close(); }}>Apply{pending.length ? ` (${pending.length})` : ""}</button></div>
        </div>}
      </div>
      <div className="filter">
        <FilterButton name="architecture" icon={Cpu} open={popover} onClick={toggle}>Architecture</FilterButton>
        {popover === "architecture" && <div id="architecture-panel" className="popover simple-panel">
          {["", ...architectures].map(value => <button className="menu-item" key={value} onClick={() => { change(setArchitecture, value); close(); }}>
            {value || "All architectures"}{architecture === value && <Check size={16} />}</button>)}
        </div>}
      </div>
      <div className="filter">
        <FilterButton name="sort" icon={ArrowUpDown} open={popover} onClick={toggle}>Sort: {sortOptions[sort]}</FilterButton>
        {popover === "sort" && <div id="sort-panel" className="popover simple-panel">
          {sortKeys.map(key => <button className="menu-item" key={key} onClick={() => { change(setSort, key); close(); }}>{sortOptions[key]}{sort === key && <Check size={16} />}</button>)}
        </div>}
      </div>
    </div>

    <div className="active-filters">
      {selectedProviders.map(key => <button key={key} className="active-pill" onClick={() => toggleProvider(key)} aria-label={`Remove provider ${providers[key]}`}>Provider: {providers[key]} <X size={15} /></button>)}
      {architecture && <button className="active-pill" onClick={() => change<string>(setArchitecture, "")}>Architecture: {architecture} <X size={15} /></button>}
      {!!active && <button className="text-button clear-all" onClick={clear}>Clear all</button>}
    </div>
    {loading ? <p className="catalogue-status" role="status">Loading boxes…</p>
      : failed ? <LoadError retry={retry}>The catalogue could not load.</LoadError>
      : <div className="sr-only" role="status">{total} {total === 1 ? "box" : "boxes"} found</div>}
    {!loading && !failed && (rows.length ? <table className="results">
      <thead><tr><th scope="col">Box</th><th scope="col">Release</th><th scope="col">Providers</th><th scope="col">Architectures</th></tr></thead>
      <tbody>{rows.map(({ box, release, artifacts }) => <tr key={box.name}>
        <td data-label="Box"><div className="box-cell"><Box aria-hidden="true" /><div><a className="box-link" href={`/boxes/${boxPath(box.name)}${demo ? "?demo" : ""}`}>{box.name}</a>{box.lifecycle === "deprecated" && <strong> · Deprecated</strong>}<p>{box.description}</p></div></div></td>
        <td data-label="Release"><time dateTime={release.releasedAt}>{formatDate(release.releasedAt)}</time></td>
        <td data-label="Providers"><div className="chips">{[...new Set(artifacts.map(item => item.provider))].map(key => <button className="chip" key={key} onClick={() => toggleProvider(key)}
          aria-pressed={selectedProviders.includes(key)}>{providers[key] || key}</button>)}</div></td>
        <td data-label="Architectures"><div className="chips">{[...new Set(artifacts.map(item => item.architecture))].map(key => <button className="chip" key={key}
          onClick={() => change(setArchitecture, key === architecture ? "" : key)} aria-pressed={key === architecture}>{key}</button>)}</div></td>
      </tr>)}</tbody>
    </table> : <div className="empty"><Box size={30} aria-hidden="true" /><h2>{active ? "No matching boxes" : "No boxes published yet"}</h2>
      {active ? <button className="text-button" onClick={clear}>Clear search and filters</button> : <a href="/publish">Publish a box</a>}</div>)}
    <nav className="page-nav" aria-label="Catalogue pages" hidden={pageCount < 2 && page === 1}>
      <button className="secondary" disabled={loading || page <= 1} onClick={() => setPage(page - 1)}>Previous</button>
      <span>{loading ? `Page ${page}` : `Page ${currentPage} of ${pageCount}`}</span>
      <button className="secondary" disabled={loading || page >= pageCount} onClick={() => setPage(page + 1)}>Next</button>
    </nav>
    {demo && <p className="demo-note">Preview includes example box records.</p>}
  </section>;
}

function toRow(box: PublishedBox) {
  return { box, release: box.versions[0], artifacts: box.versions.flatMap(version => version.artifacts) };
}

function FilterButton({ name, icon: Icon, open, onClick, children }: {
  name: FilterName;
  icon: LucideIcon;
  open: FilterName | "";
  onClick: (name: FilterName, event: MouseEvent<HTMLButtonElement>) => void;
  children: ReactNode;
}) {
  const expanded = open === name;
  return <button className={`filter-button ${expanded ? "expanded" : ""}`} aria-expanded={expanded}
    aria-controls={expanded ? `${name}-panel` : undefined} onClick={event => onClick(name, event)}>
    <Icon size={24} aria-hidden="true" />{children}<ChevronDown size={21} aria-hidden="true" />
  </button>;
}

function toggleItem<T>(values: T[], item: T) {
  return values.includes(item) ? values.filter(value => value !== item) : [...values, item];
}

function Details({ box, home }: { box: PublishedBox; home: string }) {
  const account = useResource(box.example ? null : "/api/account", accountSchema);
  const signIn = account.data?.protected && !account.data.user;
  const [selected, setSelected] = useState(box.versions[0].version);
  const release = box.versions.find(version => version.version === selected) ?? box.versions[0];
  const [selectedArtifact, setSelectedArtifact] = useState("");
  const artifact = release.artifacts.find(item => `${item.provider}/${item.architecture}` === selectedArtifact) || release.artifacts[0];
  const metadataUrl = `${window.location.origin}/metadata/${boxPath(box.name)}.json`;
  return <section className="interior">
    <a className="back" href={home}><ArrowLeft size={18} /> Discover boxes</a>
    <h1>{box.name}</h1>
    <p className="lede">{box.description}</p>
    {box.lifecycle === "deprecated" && <p className="notice">This box is deprecated. {box.replacement &&
      <a href={"/boxes/" + boxPath(box.replacement)}>Use {box.replacement} instead.</a>}</p>}
    {box.example && <p className="demo-note">Example record. Downloads and install commands appear on published boxes.</p>}
    <div className="detail-grid">
      <section aria-labelledby="release-title">
        <div className="section-heading"><h2 id="release-title">Versions</h2><label><span className="sr-only">Release version</span><select value={selected} onChange={event => { setSelected(event.target.value); setSelectedArtifact(""); }}>
          {box.versions.map(version => <option key={version.version}>{version.version}</option>)}</select></label></div>
        <p className="muted">Released {formatDate(release.releasedAt)}</p>
        {release.notes && <p className="release-notes">{release.notes}</p>}
        <div className="artifacts">
          {release.artifacts.map(item => {
            const key = `${item.provider}/${item.architecture}`;
            return <article className="artifact" key={key}>
              <button className="text-button" aria-pressed={artifact === item} onClick={() => setSelectedArtifact(key)}>{providers[item.provider]} · {item.architecture}</button>
              {item.path && (signIn ? <a href="/account">Sign in to download</a> : <a href={item.path} download aria-label={`Download ${providers[item.provider]} ${item.architecture}`}><Download size={18} /> Download</a>)}
              <p>{kitchenSupport(item.provider)}</p>
              {item.sha256 && <details><summary>SHA-256 and provenance</summary>
                <p>Released {formatDate(release.releasedAt)}{item.bytes ? " · " + item.bytes.toLocaleString() + " bytes" : ""}</p>
                {item.checksumOrigin && <p>Publisher-reported checksum source · {item.checksumOrigin}</p>}
                <code>{item.sha256}</code></details>}
            </article>;
          })}
        </div>
      </section>
      {!box.example && artifact && <aside className="usage">
        <h2>Use this box</h2>
        <p className="muted">{providers[artifact.provider]} · {artifact.architecture}</p>
        {account.data?.protected && <>
          <p>Point Vagrant at this registry before signing in.</p>
          <CodeBlock text={`export VAGRANT_SERVER_URL=${window.location.origin}`} />
          <p>Then <a href="/account?view=tokens">get a CLI token</a> and configure Vagrant authentication in the same shell.</p>
        </>}
        <h3>Vagrant</h3>
        <CodeBlock text={`vagrant box add ${metadataUrl} --box-version ${release.version} --provider ${artifact.provider} --architecture ${artifact.architecture}`} />
        <h3>Test Kitchen</h3>
        <CodeBlock text={`driver:\n  name: vagrant\n  box: ${box.name}\n  box_url: ${metadataUrl}\n  box_version: "${release.version}"\n  provider: ${artifact.provider}\n  box_arch: ${artifact.architecture}`} />
      </aside>}
    </div>
  </section>;
}

function CodeBlock({ text }: { text: string }) {
  const [status, setStatus] = useState("");
  return <div className="code-block"><pre>{text}</pre><button className="icon-button" aria-label="Copy command" onClick={async () => {
    try { await navigator.clipboard.writeText(text); setStatus("Copied"); } catch { setStatus("Select the text to copy it."); }
  }}>{status === "Copied" ? <Check size={18} /> : <Copy size={18} />}</button><span className="sr-only" role="status">{status}</span></div>;
}
