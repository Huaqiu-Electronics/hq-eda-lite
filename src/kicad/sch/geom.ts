/** KiCad mm → HQSch page coordinates (same as Jupiter MmToVx / y = -y + 1400). */

export type Pt = { x: number; y: number };

export function mmToVx(mm: number): number {
  return Math.round(mm * (100 / 25.4));
}

/** Page file point. Y grows toward the top of the sheet (1400). */
export function pagePt(xMm: number, yMm: number): Pt {
  return { x: mmToVx(xMm), y: -mmToVx(yMm) + 1400 };
}

/**
 * Symbol-local point in Jupiter's package space.
 * Y is already negated, and a placed pin is `at + local`.
 */
export function localPt(xMm: number, yMm: number): Pt {
  return { x: mmToVx(xMm), y: -mmToVx(yMm) };
}

export function pointKey(p: Pt): string {
  return p.x + "," + p.y;
}

export function hypot(a: Pt, b: Pt): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Inclusive of endpoints. Distance-to-line tolerance is in the same units as the points (mil). */
export function onSegment(p: Pt, a: Pt, b: Pt, eps = 0.75): boolean {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const apx = p.x - a.x;
  const apy = p.y - a.y;
  const len = Math.hypot(abx, aby);
  const cross = abx * apy - aby * apx;
  if (len < 1e-9) return Math.hypot(apx, apy) <= eps;
  if (Math.abs(cross) / len > eps) return false;
  const dot = apx * abx + apy * aby;
  if (dot < -eps) return false;
  const ab2 = abx * abx + aby * aby;
  if (dot > ab2 + eps) return false;
  return true;
}

export function strictlyInside(p: Pt, a: Pt, b: Pt, eps = 0.75): boolean {
  return onSegment(p, a, b, eps) && hypot(p, a) > eps && hypot(p, b) > eps;
}

/** Page offset of a symbol-local point. `local` is already in page-delta space. */
export function pageOffset(local: Pt, rot: number, mir: number): Pt {
  let x = local.x;
  let y = local.y;
  if (mir) x = -x;
  const turns = ((rot % 4) + 4) % 4;
  for (let i = 0; i < turns; i++) {
    const nx = y;
    y = -x;
    x = nx;
  }
  return { x, y };
}

/** portinst hot/start stored so the page point is `at + hot`. */
export function bakeLocal(local: Pt, rot: number, mir: number): Pt {
  return pageOffset(local, rot, mir);
}

export function addPt(a: Pt, b: Pt): Pt {
  return { x: a.x + b.x, y: a.y + b.y };
}

/** Quarter-turns match Jupiter: KiCad degrees / 90, with the same mirror remap. */
export function instancePose(
  angDeg: number,
  mirror: "" | "x" | "y"
): { rot: number; mir: number } {
  const angle = ((Math.round(angDeg) % 360) + 360) % 360;
  if (mirror === "y") return { rot: 0, mir: 1 };
  if (mirror === "x") {
    let rot = 0;
    if (angle === 0) rot = 2;
    else if (angle === 90) rot = 1;
    else if (angle === 270) rot = 3;
    return { rot, mir: 1 };
  }
  const turns = Math.round(angle / 90) % 4;
  return { rot: turns, mir: 0 };
}

/** `~{NAME}` wins; otherwise drop KiCad's overbar marker. */
export function cleanLabel(raw: string): string {
  const marked = raw.match(/~\{([^}]*)\}/);
  if (marked) return marked[1];
  return raw.replace(/~/g, "");
}

export class IdGen {
  private n = 0;

  next(): number {
    this.n += 1;
    return 10000000 + this.n;
  }

  /** nm and tlast come from the same 8-digit value, so the fallback name is N + last 7. */
  identity(): { id: number; tlast: string; nm: string } {
    const id = this.next();
    const tlast = String(this.next());
    return { id, tlast, nm: "N" + tlast.slice(-7) };
  }

  get max(): number {
    return 10000000 + this.n;
  }
}
