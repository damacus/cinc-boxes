import assert from "node:assert/strict";
import test from "node:test";
import {distribution} from "../scripts/cloud-benchmark.mts";

test("benchmark percentiles use nearest rank without changing the samples",()=>{
  const samples=Array.from({length:120},(_,i)=>120-i);
  assert.deepEqual(distribution(samples),{count:120,p50ms:60,p95ms:114,p99ms:119});
  assert.equal(samples[0],120);
  assert.throws(()=>distribution([]));
});
