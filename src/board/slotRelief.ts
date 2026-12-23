/** 局部坐标均为整数 DBU。span 是槽 X 跨度减 Y 跨度，w 是半辐宽。 */
export function slotReliefRings(span: number, ro: number, ri: number, w: number) {
  const half = Math.abs(span) / 2;
  // 局部坐标先沿槽轴。辐条与轴成 45°，圆心到边线的距离为半个辐宽。
  const cross = (r: number) => {
    const t = Math.sqrt(r * r - w * w);
    return { hi: Math.round((t + w) / Math.SQRT2), lo: Math.round((t - w) / Math.SQRT2) };
  };
  const a = cross(ro), b = cross(ri);
  // 顶点后附出边圆心的轴坐标和带方向的半径。直边没有圆心。
  type Vertex = [number, number, number?, number?];
  const end: Vertex[] = [
    [half+a.hi,-a.lo,half,ro], [half+a.hi,a.lo],
    [half+b.hi,b.lo,half,-ri], [half+b.hi,-b.lo],
  ];
  const side: Vertex[] = [
    [half+a.lo,a.hi,half,ro], [half,ro], [-half,ro,-half,ro], [-half-a.lo,a.hi],
    [-half-b.lo,b.hi,-half,-ri], [-half,ri], [half,ri,half,-ri], [half+b.lo,b.hi],
  ];
  return [end, side, end, side].map((ring, q) => {
    // 对侧取反。竖槽旋转 90°。所有弧心与端点按相同坐标变换处理。
    const sign = q < 2 ? 1 : -1;
    const point = (x: number, y: number) => span > 0
      ? [sign*x, sign*y] as const : [-sign*y, sign*x] as const;
    return ring.map(([x,y,center=0,r=0], i) => {
      const next = ring[(i + 1) % ring.length]!;
      const [x1,y1] = point(x,y), [x2,y2] = point(next[0],next[1]), [cx,cy] = point(center,0);
      return { x1,y1,x2,y2,cx,cy, st: r ? 2 : 1, rad: Math.abs(r), cw: r < 0 };
    });
  });
}
