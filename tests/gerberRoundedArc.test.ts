import assert from "node:assert/strict";
import test from "node:test";
import { openFilms } from "../src/gerber/files";
import { plotGerber } from "../src/gerber/plot";

// 与 V5 的 roundedCenter 共用输入。起终点在半径 5 mm 的同一圆上，J 偏一个末位。
test("G75 长弦只校正圆心沿弦的取整误差，顺逆时针各保留原来的极值", async () => {
  const head = "%FSLAX24Y24*%%MOMM*%%ADD10C,0.1*%D10*G75*X30000Y40000D02*";
  for (const code of ["G02", "G03"]) {
    const data = head + code + "X30000Y-40000I-30000J-39999D01*M02*";
    const file = { name: "rounded.gbr", read: async () => Buffer.from(data) };
    const [arc] = (await plotGerber(await openFilms([file]))).layers;
    // 半笔宽为 0.05 mm，顺时针短弧仅扫过正 X 轴，反向大弧扫过另外三个轴向极值。
    const actual = [arc.x, arc.y, arc.w, arc.h];
    const expected = code === "G02" ? [2.95, -4.05, 2.1, 8.1] : [-5.05, -5.05, 8.1, 10.1];
    for (const [i, value] of expected.entries()) assert.ok(Math.abs(actual[i] - value) < 1e-8);
  }
});

test("细线大圆弧在放大时保持半径、扫掠方向和端点", async () => {
  // 半径 30 mm，线宽 0.05 mm。由两段半圆或一段近整周的大弧构成。
  const head = "%FSLAX46Y46*%%MOMM*%%ADD10C,0.05*%D10*G75*X30000000Y0D02*";
  for (const [body, direction, finish] of [
    ["G02X-30000000Y0I-30000000J0D01*X30000000Y0I30000000J0D01*", 0, [30000, 0]],
    ["G03X24000000Y-18000000I-30000000J0D01*", 1, [24000, -18000]],
  ] as const) {
    const file = { name: "outline.gbr", read: async () => Buffer.from(head + body + "M02*") };
    const [film] = (await plotGerber(await openFilms([file]))).layers;
    const actual = [film.x, film.y, film.w, film.h];
    const box = [-30.025, -30.025, 60.05, 60.05];
    assert.ok(actual.every((v, i) => Math.abs(v - box[i]) < 1e-8));
    const data = film.svg.match(/<path d="M 30000 0 A ([^"]+)"/)?.[1];
    assert.ok(data);
    const values = data.split(/\s+/).map(Number);
    let x = 30000, y = 0;
    // 每段仍为 SVG 圆弧。角度用相邻半径的点积和叉积核对，不限定拆分段数。
    for (let i = 0; i < values.length; i += 7) {
      const [r, ry, rotation, large, flag, u, v] = values.slice(i, i + 7);
      assert.deepEqual([r, ry, rotation, large, flag], [30000, 30000, 0, 0, direction]);
      assert.ok(Math.abs(Math.hypot(u, v) - r) < 1e-6);
      const angle = Math.atan2(x * v - y * u, x * u + y * v) * (direction ? 1 : -1);
      assert.ok(angle > 0 && angle <= Math.PI / 4 + 1e-10);
      x = u;
      y = v;
    }
    assert.deepEqual([x, y], finish);
  }
});

test("AD0165 首个 D02 缺省一轴时仅按唯一可解的直角弧还原起点", async () => {
  const head = "%FSLAX25Y25*%%MOIN*%%ADD44C,0.00025*%D44*G75*";
  const draw = async (body: string) => (await plotGerber(await openFilms([
    { name: "corner.GKO", read: async () => Buffer.from(head + body + "M02*") },
  ]))).layers[0];
  // 源板左下圆角约 3 mm，若从 X=0 起笔就会横穿整板。
  // 两个方向都应经过原始圆心对应的 45° 中点，并到达指定终点。
  const arc = "Y-83153D02*G03*X-328189Y-94964I11811J0D01*";
  const left = await draw(arc);
  // 用图层原点和局部路径一起验证绝对位置。每个 SVG 单位为 0.0254 mm。
  assert.ok(Math.abs(left.x / 0.0254 + 3400.125) < 1e-8 && Math.abs(left.y / 0.0254 + 949.765) < 1e-8);
  assert.match(left.svg, /M 0\.125 118\.235 A 118\.11 118\.11 0 0 1 34\.7186181 34\.7186181 118\.11 118\.11 0 0 1 118\.235 0\.125/);
  assert.match(left.notes.join(""), /省略 X/);
  const bottom = await draw("X-83153D02*G02*X-94964Y-328189I0J11811D01*");
  assert.ok(Math.abs(bottom.x / 0.0254 + 949.765) < 1e-8 && Math.abs(bottom.y / 0.0254 + 3400.125) < 1e-8);
  assert.match(bottom.svg, /M 118\.235 0\.125 A 118\.11 118\.11 0 0 0 34\.7186181 34\.7186181 118\.11 118\.11 0 0 0 0\.125 118\.235/);
  assert.match(bottom.notes.join(""), /省略 Y/);
  // 继承上一次坐标、显式 X、合法的零起点及不满足直角条件的情况都不触发推断。
  for (const body of ["X-340000Y0D02*" + arc, "X-340000" + arc,
    "Y10000D02*G03X10000Y0I10000J0D01*", arc.replace("-94964", "-94963")]) {
    assert.doesNotMatch((await draw(body)).notes.join(""), /还原起点/);
  }
});

test("粗笔大圆弧在公制和英制下按相同的毫米误差细分", async () => {
  // 相同的 25.4 mm 半径和 2.54 mm 笔宽。只按线宽判定会留下四分之一圆的近似误差。
  for (const [unit, width, radius] of [["MM", "2.54", 254000], ["IN", "0.1", 10000]] as const) {
    const text = "%FSLAX34Y34*%%MO" + unit + "*%%ADD10C," + width + "*%G75*D10*"
      + "X" + radius + "Y0D02*G02X-" + radius + "Y0I-" + radius + "J0D01*M02*";
    const file = { name: "wide.gbr", read: async () => Buffer.from(text) };
    const [arc] = (await plotGerber(await openFilms([file]))).layers;
    const radiusSvg = radius / 10;
    const data = arc.svg.match(/<path d="M [^A]+A ([^"]+)"/)?.[1];
    assert.ok(data);
    const parts = data.split(/\s+/).map(Number);
    // 末端仍在直径的另一端，中点在下半圆，半径与顺时针方向不变。
    assert.equal(parts.length, 4 * 7);
    assert.deepEqual(parts.slice(7, 14), [radiusSvg, radiusSvg, 0, 0, 0, 0, -radiusSvg]);
    assert.deepEqual(parts.slice(-2), [-radiusSvg, 0]);
    assert.ok(Math.abs(arc.w - 53.34) < 1e-8);
  }
});

test("远离原点的小图层按局部坐标描弧，叠层仍使用原始毫米位置", async () => {
  // 负 Y、重复半圆、接续直线与抬笔共用同一视口。仅平移端点，保留半径、方向和线宽。
  const text = "%FSLAX45Y45*%%MOMM*%%ADD10C,0.381*%D10*G75*"
    + "X13538514Y-8709176D02*G02X13438438I-50038J0D01*X13538514I50038J0D01*"
    + "G01X13488476D01*X13503462D02*X13473490D01*M02*";
  const file = { name: "adhesive.gbr", read: async () => Buffer.from(text) };
  const [film] = (await plotGerber(await openFilms([file]))).layers;
  assert.ok(Math.abs(film.x - 134.19388) < 1e-9 && Math.abs(film.y + 87.78264) < 1e-9);
  assert.deepEqual([film.w, film.h], [1.38176, 1.38176]);
  assert.match(film.svg, /viewBox="0 0 1381\.76 1381\.76"/);
  const parts = film.svg.match(/M 1191\.26 690\.88 A ([^L]+) L /)?.[1].split(" ").map(Number);
  assert.ok(parts && parts.length === 8 * 7);
  // 两个半圆都按原来的顺时针方向经过四个象限，闭合点后紧接直线。
  for (let i = 0; i < 8; i++) {
    const [rx, ry, rotation, large, flag, x, y] = parts.slice(i * 7, i * 7 + 7);
    assert.deepEqual([rx, ry, rotation, large, flag], [500.38, 500.38, 0, 0, 0]);
    const angle = -(i + 1) * Math.PI / 4;
    assert.ok(Math.abs(x - 690.88 - 500.38 * Math.cos(angle)) < 1e-6);
    assert.ok(Math.abs(y - 690.88 - 500.38 * Math.sin(angle)) < 1e-6);
  }
  assert.match(film.svg, /L 690\.88 690\.88 M 840\.74 690\.88 541\.02 690\.88/);
  assert.match(film.svg, /stroke-width="381"/);
});
