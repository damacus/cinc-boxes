import React, { useEffect, useState } from "react";
import { Bookmark, TrendingUp } from "lucide-react";
import { z } from "zod/mini";
import { boxPath, examples } from "./catalog.ts";
import { publishedBoxSchema, type PublishedBox } from "./api.ts";
import { useCatalogueResource } from "./useCatalogueResource.ts";
import { hasUpdate, readWatchlist, type Watch } from "./releases.ts";

function stored(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function Theme() {
  const key = "cinc.theme";
  const [theme, setTheme] = useState(() => {
    const value = stored(key);
    return value === "light" || value === "dark" ? value : "system";
  });
  useEffect(() => {
    const scheme = window.matchMedia("(prefers-color-scheme: dark)");
    function apply() {
      document.documentElement.dataset.theme = theme === "system" ? (scheme.matches ? "dark" : "light") : theme;
    }
    apply();
    scheme.addEventListener("change", apply);
    try { localStorage.setItem(key, theme); } catch { /* Keep the current page usable. */ }
    return () => scheme.removeEventListener("change", apply);
  }, [theme]);
  return <select className="theme" aria-label="Colour theme" value={theme} onChange={event => setTheme(event.target.value)}>
    <option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option>
  </select>;
}

export function useWatchlist(demo: boolean) {
  const key = demo ? "cinc.demo.watch" : "cinc.watch";
  const [items, setItems] = useState(() => readWatchlist(stored(key)));
  const [error, setError] = useState(false);
  useEffect(() => {
    const reload = () => setItems(readWatchlist(stored(key)));
    window.addEventListener("storage", reload);
    window.addEventListener("pageshow", reload);
    return () => {
      window.removeEventListener("storage", reload);
      window.removeEventListener("pageshow", reload);
    };
  }, [key]);
  function update(name: string, seen?: string) {
    const next = items.filter(item => item.name !== name);
    if (seen) next.push({ name, seen });
    try {
      localStorage.setItem(key, JSON.stringify(next));
      setItems(next);
      setError(false);
    } catch { setError(true); }
  }
  return { items, update, error };
}

type List = ReturnType<typeof useWatchlist>;

export function WatchButton({ list, box }: { list: List; box: PublishedBox }) {
  const item = list.items.find(item => item.name === box.name);
  const latest = box.versions[0];
  return <>
    <button className="text-button watch" aria-label={`${item ? "Unwatch" : "Watch"} ${box.name}`}
      onClick={() => list.update(box.name, item ? undefined : latest.releasedAt)}>
      <Bookmark size={17} fill={item ? "currentColor" : "none"} />{item ? "Watching" : "Watch"}
    </button>
    {item && hasUpdate(item, latest) && <button className="active-pill" onClick={() => list.update(box.name, latest.releasedAt)}>New release · Mark as seen</button>}
  </>;
}

export function Feeds({ name }: { name?: string }) {
  const query = name ? "?box=" + boxPath(name) : "";
  return <span className="feeds">Release feeds <a href={"/feeds/releases.rss" + query}>RSS</a><a href={"/feeds/releases.atom" + query}>Atom</a></span>;
}

function Watched({ item, demo, list }: { item: Watch; demo: boolean; list: List }) {
  const path = boxPath(item.name);
  const { result, retry } = useCatalogueResource(demo ? null : "/api/catalogue/" + path, publishedBoxSchema);
  const latest = (demo ? examples.find(box => box.name === item.name) : result?.data)?.versions[0];
  return <li>
    <a href={"/boxes/" + path + (demo ? "?demo" : "")}>{item.name}</a>
    {latest ? <span>{hasUpdate(item, latest) && <strong>New release · </strong>}{latest.version}</span>
      : result?.failed ? <button className="text-button" onClick={retry}>Retry release check</button>
      : !demo && !result ? "Checking…" : "Unavailable"}
    <button className="text-button" aria-label={"Remove " + item.name} onClick={() => list.update(item.name)}>Remove</button>
  </li>;
}

const trendingSchema = z.object({
  boxes: z.array(z.object({ name: z.string(), downloads: z.number(), recent: z.number() })),
});

export function Discovery({ demo, list }: { demo: boolean; list: List }) {
  const [panel, setPanel] = useState("");
  const { result, retry } = useCatalogueResource(!demo && panel === "trending" ? "/api/trending" : null, trendingSchema);
  return <div className="discovery">
    <div className="box-actions">
      <button className="secondary" aria-expanded={panel === "watch"} onClick={() => setPanel(panel === "watch" ? "" : "watch")}>
        <Bookmark size={18} /> Watchlist ({list.items.length})
      </button>
      {!demo && <>
        <button className="secondary" aria-expanded={panel === "trending"} onClick={() => setPanel(panel === "trending" ? "" : "trending")}>
          <TrendingUp size={18} /> Trending
        </button>
        <Feeds />
      </>}
    </div>
    {list.error && <p role="alert">This browser could not save your watchlist.</p>}
    {panel === "watch" && <section className="discovery-panel">
      <h2>Watchlist</h2><p>Saved in this browser. Open a box to watch it or mark a new release as seen.</p>
      <ul>{list.items.map(item => <Watched key={item.name} item={item} list={list} demo={demo} />)}</ul>
    </section>}
    {panel === "trending" && <section className="discovery-panel">
      <h2>Trending boxes</h2><p>Ranked by downloads in the last 7 UTC days, including today.</p>
      {!result ? <p role="status">Loading downloads…</p>
        : !result.data ? <p role="alert">Downloads unavailable. <button className="text-button" onClick={retry}>Try again</button></p>
        : !result.data.boxes.length ? <p>No full downloads in the last seven UTC days.</p>
        : <ol>{result.data.boxes.map(({ name, downloads, recent }, index) => <li key={name}>
          <a href={"/boxes/" + boxPath(name)}>{index + 1}. {name}</a>
          <strong>{recent.toLocaleString()} in 7 days</strong><span>{downloads.toLocaleString()} overall</span>
        </li>)}</ol>}
    </section>}
  </div>;
}
