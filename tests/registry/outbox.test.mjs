import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {openDatabase} from "../../server/database.mts";
import {dispatch} from "../../server/operations.mts";

test("outbox observes committed publication and moderation once and retries failures",async()=>{
  const db=await openDatabase(process.env.BOX_TEST_DATABASE_URL);
  const namespace="events-"+randomUUID();
  const name=namespace+"/sample";
  try {
    await db.transaction(async client=>{
      await client.query("INSERT INTO namespaces(name) VALUES($1)",[namespace]);
      await client.query("INSERT INTO boxes(name,namespace,description) VALUES($1,$2,'test')",[name,namespace]);
      await client.query("INSERT INTO releases(box_name,version) VALUES($1,'1.0.0')",[name]);
      await client.query("UPDATE releases SET status='published',released_at=now() WHERE box_name=$1",[name]);
      await client.query("UPDATE releases SET status='published' WHERE box_name=$1",[name]);
      await client.query("UPDATE releases SET revoked_at=now() WHERE box_name=$1",[name]);
      await client.query("UPDATE releases SET revoked_at=NULL WHERE box_name=$1",[name]);
      await client.query("UPDATE boxes SET lifecycle='deprecated' WHERE name=$1",[name]);
    });
    await db.transaction(async client=>{
      await client.query("UPDATE registry_outbox SET available_at=now()+interval '1 hour' WHERE name<>$1",[name]);
      const received=[];
      const result=await dispatch(client,"https://receiver.example","s".repeat(32),async (_,opts)=>{
        received.push(JSON.parse(opts.body).event);
        return new Response("",{status:received.length===1?500:200});
      });
      assert.deepEqual(result,{delivered:3,failures:1});
      assert.deepEqual(received.sort(),["box.deprecated","release.published","release.restored","release.revoked"]);
      const {rows}=await client.query("SELECT attempts FROM registry_outbox WHERE name=$1 AND available_at>now()",[name]);
      assert.deepEqual(rows,[{attempts:1}]);
      await client.query("UPDATE registry_outbox SET available_at=now() WHERE name=$1",[name]);
      assert.deepEqual(await dispatch(client,"https://receiver.example","s".repeat(32),async()=>new Response("")),{delivered:1,failures:0});
      const history=await client.query("SELECT attempt,delivered FROM webhook_attempts WHERE name=$1 ORDER BY attempt,delivered",[name]);
      assert.equal(history.rows.length,5);
      assert.deepEqual(history.rows[0],{attempt:1,delivered:false});
      assert.deepEqual(history.rows.at(-1),{attempt:2,delivered:true});
      throw new Error("undo test scheduling");
    }).catch(e=>{if(e.message!=="undo test scheduling")throw e});
  } finally {
    await db.query("DELETE FROM registry_outbox WHERE name=$1",[name]);
    await db.query("DELETE FROM namespaces WHERE name=$1",[namespace]);
    await db.close();
  }
});
