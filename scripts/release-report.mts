import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod/mini";

const read = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));
const versioned = z.object({version: z.string()});
export function checkVersions(pkg: unknown, lock: unknown, manifest: unknown, notes: string) {
  const version = versioned.parse(pkg).version;
  const data = z.object({version: z.string(), packages: z.object({"": versioned})}).parse(lock);
  const release = z.object({".": z.string()}).parse(manifest);
  const first = notes.split("\n").find(line => line.startsWith("## ")) ?? "";
  const heading = first.match(/^## \[?([^\s\]]+)/)?.[1];
  if ([data.version, data.packages[""].version, release["."], heading].some(v => v !== version)) {
    throw new Error("Align the package, lockfile, Release Please manifest and latest changelog entry.");
  }
  return version;
}

type Check = { name: string; result: "passed" | "failed" | "skipped"; seconds: number };
export function summary(commit: string, checks: Check[]) {
  return ["## Cinc Boxes verification", "", "Source `" + commit + "`", "",
    "| Check | Result | Seconds |", "| --- | --- | ---: |",
    ...checks.map(c => `| ${c.name} | ${c.result} | ${c.seconds} |`), "",
    "Skipped checks need separate evidence. See the [launch checklist](docs/launch.md).", ""].join("\n");
}

function main() {
  const { values } = parseArgs({options: {deployment: {type:"boolean"}, acceptance: {type:"boolean"}}});
  const git = (...args: string[]) => execFileSync("git", args, {encoding:"utf8"}).trim();
  const commit = git("rev-parse", "HEAD");
  const dirty = !!git("status","--porcelain");
  const checks: Check[] = [];
  const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
  const inputs = Object.fromEntries(["package-lock.json","deploy/chart/Chart.lock","compose.yaml","docs/site/Gemfile.lock"].map(file=>[file,sha(file)]));
  function step(name: string, enabled: boolean, run: () => void) {
    const start = Date.now();
    let result: Check["result"] = "skipped";
    if (enabled) {
      try { run(); result = "passed"; }
      catch (error) {
        result = "failed";
        console.error(name, error instanceof Error ? error.message : "failed");
        process.exitCode = 1;
      }
    }
    checks.push({name,result,seconds: Math.round((Date.now()-start)/1000)});
  }
  function command(program: string, args: string[], quiet = false) {
    const child = spawnSync(program,args,{stdio:quiet ? ["ignore","ignore","inherit"] : "inherit"});
    if (child.status !== 0) throw new Error(program+" failed with "+(child.error?.message ?? child.signal ?? child.status));
  }
  mkdirSync("reports", {recursive:true});
  step("Release notes and versions",true,()=>checkVersions(read("package.json"),read("package-lock.json"),
    read(".release-please-manifest.json"),readFileSync("CHANGELOG.md","utf8")));
  step("Installed dependency tree",true,()=>command("npm",["ls","--all","--json"],true));
  step("Build, client, OCI and registry tests",true,()=>command("npm",["run","verify"]));
  step("Deployment manifests",!!values.deployment,()=>{
    command("docker",["compose","config","--quiet"]);
    command("helm",["dependency","build","deploy/chart","--skip-refresh"]);
    command("helm",["lint","deploy/chart"]);
    const rendered = mkdtempSync("reports/rendered-");
    command("helm",["template","cinc-boxes","deploy/chart","--output-dir",rendered,
      "--set","operations.integrity.enabled=true,operations.webhooks.enabled=true,operations.bento.enabled=true,operations.bento.claim=archive,operations.bento.origin=https://example.org"]);
    command("kubeconform",["-strict","-summary",rendered]);
  });
  step("Stock Bento and Vagrant",!!values.acceptance && !process.exitCode,()=>{
    if (!process.env.BOX_ACCEPTANCE_ARCHIVE || !process.env.BOX_ACCEPTANCE_BENTO) throw new Error("Set both acceptance fixture paths.");
    inputs.bentoCommit = git("-C",process.env.BOX_ACCEPTANCE_BENTO,"rev-parse","HEAD");
    inputs.vagrant = execFileSync("vagrant",["--version"],{encoding:"utf8"}).trim();
    inputs.archiveSha256 = execFileSync("shasum",["-a","256","--",process.env.BOX_ACCEPTANCE_ARCHIVE],{encoding:"utf8"}).slice(0,64);
    process.env.BOX_ACCEPTANCE_BOOT = "0";
    command("npm",["run","acceptance"]);
  });
  const report = {commit,dirty,inputs,node:process.version,completedAt:new Date().toISOString(),checks};
  writeFileSync("reports/verification.json",JSON.stringify(report,null,2)+"\n");
  const markdown = summary(commit+(dirty?" (local changes)":""),checks);
  writeFileSync("reports/verification.md",markdown);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,markdown);
  console.log(markdown);
}

if (import.meta.main) main();
