import { before } from "node:test";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
before(() => ClipperRuntime.load());
import assert from "node:assert/strict";
import { test } from "node:test";
import { openHqpcbxFile } from "../orm/openHqpcbxProject";
import { CopperFillSvc } from "../src/service/copper/fillService";
import { computeCopperLayers } from "../src/service/copper/layerParallel";

test("independent layers match serial results and worker failures reject the batch", async () => {
  const db = openHqpcbxFile("samples/copper_solid_compare.hqpcbx").database!;
  try {
    const id = String(db.prepare("SELECT CAST(id AS TEXT) id FROM copper_pour").get()?.id);
    const service = new CopperFillSvc(), first = service.prepare(db, id);
    const second = structuredClone(first); second.id = String(BigInt(first.id) + 1n); second.layer++;
    const serial = [service.fill(first), service.fill(second)];
    const parallel = await computeCopperLayers([first, second], new Map());
    assert.deepEqual(parallel.get(first.id)?.curves, serial[0].curves);
    assert.deepEqual(parallel.get(second.id)?.curves, serial[1].curves);
    const dependent = structuredClone(first);
    dependent.id = String(BigInt(first.id) + 2n);
    dependent.higher = [{ id: first.id, base: first.plan.base, clearance: 0 }];
    const serialDependent = service.fill(dependent, new Map([[first.id, serial[0].curves]]));
    const ordered = await computeCopperLayers([first, dependent, second], new Map());
    assert.deepEqual(ordered.get(dependent.id)?.curves, serialDependent.curves);
    second.plan.minWidth = -1;
    await assert.rejects(computeCopperLayers([first, second], new Map()), /copper.native_min_width/);
  } finally { db.close(); }
});
