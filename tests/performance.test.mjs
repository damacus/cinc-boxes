import assert from "node:assert/strict";
import test from "node:test";
import { egressLimit } from "../server/delivery.mts";
import { createMetrics } from "../server/performance.mts";

test("small storage chunks share reservations and the last short block is charged precisely", async () => {
  const charges = [];
  const db = { query: async (_sql,[bytes])=>{ charges.push(bytes); return { rowCount:1 }; } };
  const data = [...Array.from({length:17}, (_,i)=>Buffer.alloc(65536,i)), Buffer.of(42)];
  const output = [];
  for await (const chunk of egressLimit(db,1048576)(data)) output.push(chunk);
  assert.deepEqual(Buffer.concat(output),Buffer.concat(data));
  assert.deepEqual(charges,[524288,524288,65537]);
});

test("metrics require a dedicated token and expose telemetry loss without credentials", async () => {
  const token = "z".repeat(32);
  assert.equal(createMetrics({}).authorised(),false);
  assert.throws(()=>createMetrics({ BOX_METRICS_TOKEN:"short" }));
  const metrics = createMetrics({ BOX_METRICS_TOKEN:token });
  assert.equal(metrics.authorised("Bearer "+token),true);
  assert.equal(metrics.authorised("Bearer invalid"),false);
  metrics.observe("/api/publish/uploads",503);
  metrics.start();
  await metrics.finish({query:async()=>{throw new Error("db unavailable");}},["example/box"],20,false);
  const text = await metrics.scrape({query:async()=>({rows:[{storage:"10",corrupt:"2"}]})});
  assert.match(text,/cinc_boxes_lost_statistics_total 1\n/);
  assert.match(text,/cinc_boxes_integrity_failures 2\n/);
  assert.match(text,/cinc_boxes_publishing_errors_total 1\n/);
  assert(!text.includes(token));
});

test("a non-aligned bandwidth ceiling uses the remainder without overcharging",async()=>{
  const cap=1000000;
  let used=0;
  const charges=[];
  const db={query:async(sql,[amount])=>{
    if(!sql.includes("INSERT INTO download_budget")) {
      const remaining=cap-used;
      if(!remaining) used=0;
      return {rows:[{remaining,wait:1}]};
    }
    if(used+amount>cap) return {rowCount:0};
    charges.push(amount);
    used+=amount;
    return {rowCount:1};
  }};
  const input=Buffer.alloc(2*524288,3);
  const output=[];
  for await(const chunk of egressLimit(db,cap)([input])) output.push(chunk);
  assert.deepEqual(charges,[524288,475712,48576]);
  assert.deepEqual(Buffer.concat(output),input);
});
