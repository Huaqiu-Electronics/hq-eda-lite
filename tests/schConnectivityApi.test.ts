import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import test from "node:test";
import { LiteServer } from "../src/http/server";
import { SessionHub } from "../src/session/hub";
import { createEmptyHqsch } from "../src/sch/createHqsch";
import { placeSchPart } from "../src/sch/hqschPartEdit";
import { placeSchWire } from "../src/sch/hqschEdit";
import { listSchPins, listSchWires } from "../src/sch/schQuery";
import { buildHqpcbNetlist } from "../src/sch/exportHqpcbNetlist";

test("HQSch HTTP keeps pin 1 wired, guards readonly and stale snapshots, detects an intentional disconnect", async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "sch-check-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const hqsch = path.join(temp, "linked.HQSch");
  createEmptyHqsch({ hqsch });
  const libPath = path.resolve(__dirname, "../samples/libs/Device_R.kicad_sym");
  for (const x of [1000, 1800]) placeSchPart(hqsch, { libPath, part: "R", x, y: -800 });
  const pin = (ref: string) => listSchPins(hqsch, {ref, number:"1"})[0];
  const a = pin("R1"), b = pin("R2");
  placeSchWire(hqsch, { page:"PAGE1", points:[[a.x,a.y],[a.x,a.y-100],[b.x,b.y-100],[b.x,b.y]],
    net:"TEST", snap_to_grid:false });
  const nodes = () => buildHqpcbNetlist(hqsch).nets.find(n => n.name === "TEST")?.nodes;
  const expected = [{comp:"R1",pinnum:"1"},{comp:"R2",pinnum:"1"}];
  assert.deepEqual(nodes(), expected);

  const sessions = new SessionHub({mode:"multi", baseUrl:"http://127.0.0.1"});
  const server = new LiteServer({assets:path.resolve(__dirname, "../pcbview"), sessions});
  const httpd = http.createServer((req,res) => {
    server.dispatch(req,res).catch(err => {res.writeHead(500);res.end(String(err))});
  });
  await new Promise<void>(resolve => httpd.listen(0,"127.0.0.1",resolve));
  t.after(() => { httpd.close(); });
  const addr = httpd.address();
  assert.ok(addr && typeof addr === "object");
  async function post(route:string, body:object, status=200) {
    const res = await fetch("http://127.0.0.1:" + (addr as import("net").AddressInfo).port + route, {
      method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(body),
    });
    const data = await res.json();
    assert.equal(res.status,status, JSON.stringify(data));
    return data;
  }
  const session = sessions.create(hqsch,{readonly:false}).id;
  const ro = sessions.create(hqsch,{readonly:true}).id;
  const verify = "/api/sch/connectivity";
  const move = "/api/sch/part/move";
  const request = {session, ref:"R1", page:"PAGE1", dx:200, dy:0, preserveConnections:true};
  const original = fs.readFileSync(hqsch);
  const first = await post(verify,{session,action:"snapshot"});
  assert.ok(first.token);
  const {token} = await post(verify,{session,action:"snapshot"});
  await post(verify,{session,action:"compare",token:first.token},409);
  await post(verify,{session:ro,action:"compare",token},409);
  await post(move,{...request,session:ro},403);
  await post(move,{...request,preserveConnections:"true"},400);
  assert.deepEqual(fs.readFileSync(hqsch),original);
  const moved = await post(move,request);
  assert.equal(moved.parts[0].x,1200);
  assert.deepEqual(fs.readFileSync(hqsch), original);
  assert.ok(sessions.get(session)?.sch?.dirtyPages.has("SCHEMATIC1/PAGE1"));
  await post("/api/sch/save", {session});
  assert.equal(pin("R1").x, a.x + 200);
  assert.deepEqual(nodes(),expected);
  const at = pin("R1");
  const segments = listSchWires(hqsch);
  assert.ok(segments.some(w=>w.ends.some(p=>p.x===at.x && p.y===at.y)));
  assert.ok(segments.every(w=>w.x1===w.x2 || w.y1===w.y2));
  const check = () => post(verify,{session,action:"compare",token});
  assert.equal((await check()).comparison.ok,true);
  await post(move,{...request,dx:30,dy:50,preserveConnections:false});
  assert.equal((await check()).comparison.ok,false);
  assert.deepEqual(nodes(),expected);
  await post("/api/sch/save", {session});
  assert.notDeepEqual(nodes(),expected);
});
