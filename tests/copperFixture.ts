import type { DatabaseSync } from "node:sqlite";
import { CurveMath } from "../src/geometry/curveMath";
import type { CurveRing } from "../src/geometry/curveTypes";

export function writeRing(db: DatabaseSync, id: number, ring: CurveRing) {
  db.prepare("DELETE FROM copper_pour_segment WHERE contour_id=?").run(id);
  const math = new CurveMath();
  const insert = db.prepare(`INSERT INTO copper_pour_segment
    (id,contour_id,seq_no,segment_type,x1,y1,x2,y2,cx,cy,radius,sweep_angle_deg) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
  ring.forEach((e, i) => insert.run(id * 10000 + i, id, i, e.center ? 2 : 1, e.a.x, e.a.y, e.b.x, e.b.y,
    e.center?.x ?? null, e.center?.y ?? null, e.radius ?? null, e.center ? math.sweep(e) * 180 / Math.PI : null));
}

export function writePoints(db: DatabaseSync, id: number, points: { x: number; y: number }[]) {
  writeRing(db, id, new CurveMath().lines(points));
}
