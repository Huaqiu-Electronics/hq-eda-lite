import test from "node:test";
import assert from "node:assert/strict";
import { saveSchView, readSchView } from "../engine/schview/viewState.js";

test("recreated preview follows the same sheet occurrence, zoom and centre without leaking between document revisions", () => {
  const db=new Map<string,string>();
  const storage={getItem:(k:string)=>db.get(k),setItem:(k:string,v:string)=>db.set(k,v)};
  const pages=["/a","/b"].map(occPath=>({occPath,baseKey:"LED"}));
  const camera={x:7,y:11,scale:2};
  saveSchView(storage,"first",pages,1,camera,800,600);
  assert.deepEqual(readSchView(storage,"first",pages,800,600),{index:1,camera});
  assert.deepEqual(readSchView(storage,"first",[...pages].reverse(),900,800),{index:0,camera:{x:57,y:111,scale:2}});
  assert.equal(readSchView(storage,"second",pages,800,600),null);
  assert.equal(readSchView(storage,"first",pages.slice(0,1),800,600),null);
  for(const key of db.keys())db.set(key,"invalid");
  assert.equal(readSchView(storage,"first",pages,800,600),null);
});
