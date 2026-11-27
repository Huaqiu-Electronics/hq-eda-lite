#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hqpcb-lite 演示：打开样例板 → 浏览器 → 随机走线（带停顿）→ 保存 → 导出 Gerber。

依赖：本机已安装 Node（用于拉起 hqpcb-lite）；Python 3.9+ 标准库即可。

用法（在 lite/ 目录）：
  python3 samples/demo_add_track.py
  PCB_DEMO_SEED=42 PCB_DEMO_TRACKS=5 python3 samples/demo_add_track.py
  PCB_DEMO_GERBER=0 python3 samples/demo_add_track.py   # 跳过 Gerber
  PCB_DEMO_GERBER_OUT=/tmp/out.gerbers.zip python3 samples/demo_add_track.py
"""
from __future__ import annotations

import json
import os
import random
import shutil
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path

LITE_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_PORT = 18760
BASE = f"http://127.0.0.1:{DEFAULT_PORT}"
SAMPLE = LITE_ROOT / "samples" / "04_all_basics.hqpcbx"
WORK = LITE_ROOT / "samples" / "work_04_all_basics.hqpcbx"
DEFAULT_GERBER_OUT = LITE_ROOT / "samples" / "work_04_all_basics.gerbers.zip"

# 样例板大致可用区（mm，文档 Y 向上；板框约 0..60 × 0..-40）
BOARD_X0, BOARD_X1 = 2.0, 58.0
BOARD_Y0, BOARD_Y1 = -38.0, -2.0
# 演示停顿（秒）：开浏览器后 / 每条走线后 / 保存前 / Gerber 前
PAUSE_AFTER_BROWSER = float(os.environ.get("PCB_DEMO_PAUSE_BROWSER", "2.5"))
PAUSE_AFTER_TRACK = float(os.environ.get("PCB_DEMO_PAUSE_TRACK", "1.5"))
PAUSE_BEFORE_SAVE = float(os.environ.get("PCB_DEMO_PAUSE_SAVE", "1.0"))
PAUSE_BEFORE_GERBER = float(os.environ.get("PCB_DEMO_PAUSE_GERBER", "0.5"))


def http_json(method: str, url: str, body: dict | None = None, timeout: float = 30.0):
    data = None
    headers = {"Accept": "application/json"}
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            if not raw:
                return {}
            return json.loads(raw.decode("utf-8"))
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {e.code} {method} {url}: {detail}") from e


def http_download(url: str, dest: Path, timeout: float = 120.0) -> dict:
    """GET 二进制（Gerber zip）并写入 dest；返回响应头摘要。"""
    req = urllib.request.Request(url, method="GET", headers={"Accept": "application/zip,*/*"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            headers = {k.lower(): v for k, v in resp.headers.items()}
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")
        hint = ""
        if e.code == 404 and "/api/pcb/gerber" in url:
            hint = (
                "\n[hint] 当前 hqpcb-lite 进程没有 /api/pcb/gerber。"
                "请先停掉旧进程再 build 重启：\n"
                f"  lsof -nP -iTCP:{DEFAULT_PORT} -sTCP:LISTEN\n"
                f"  cd {LITE_ROOT} && npm run build && npm start -- --port {DEFAULT_PORT}"
            )
        raise RuntimeError(f"HTTP {e.code} GET {url}: {detail}{hint}") from e
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(raw)
    return {
        "path": str(dest),
        "bytes": len(raw),
        "content_type": headers.get("content-type", ""),
        "gerber_files": headers.get("x-pcb-gerber-files", ""),
    }


def health_ok() -> bool:
    try:
        j = http_json("GET", f"{BASE}/api/health", timeout=2.0)
        return bool(j.get("ok"))
    except Exception:
        return False


def gerber_route_ok() -> bool:
    """探测 OpenAPI 是否声明 /api/pcb/gerber（旧进程会缺此路由）。"""
    try:
        req = urllib.request.Request(
            f"{BASE}/openapi.json", method="GET", headers={"Accept": "application/json"}
        )
        with urllib.request.urlopen(req, timeout=2.0) as resp:
            doc = json.loads(resp.read().decode("utf-8"))
        paths = doc.get("paths") or {}
        return "/api/pcb/gerber" in paths
    except Exception:
        return False


def ensure_server() -> subprocess.Popen | None:
    want_gerber = os.environ.get("PCB_DEMO_GERBER", "1").strip().lower() not in (
        "0",
        "false",
        "no",
        "off",
    )
    if health_ok():
        if want_gerber and not gerber_route_ok():
            raise SystemExit(
                f"[demo] 端口 {DEFAULT_PORT} 上的 hqpcb-lite 过旧（无 /api/pcb/gerber）。\n"
                f"请停掉旧进程后重跑本脚本，或：\n"
                f"  cd {LITE_ROOT} && npm run build && npm start -- --port {DEFAULT_PORT}"
            )
        print(f"[demo] reuse server {BASE}")
        return None
    bin_js = LITE_ROOT / "dist" / "bin" / "hqpcb-lite.js"
    if not bin_js.is_file():
        raise SystemExit(
            f"missing {bin_js}\n"
            f"run: cd {LITE_ROOT} && npm run build"
        )
    print(f"[demo] starting hqpcb-lite on {DEFAULT_PORT}")
    proc = subprocess.Popen(
        ["node", str(bin_js), "--port", str(DEFAULT_PORT), "--session-mode", "multi"],
        cwd=str(LITE_ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    for _ in range(40):
        if health_ok():
            print("[demo] server ready")
            return proc
        if proc.poll() is not None:
            out = proc.stdout.read() if proc.stdout else ""
            raise SystemExit(f"hqpcb-lite exited early:\n{out}")
        time.sleep(0.25)
    raise SystemExit("hqpcb-lite start timeout")


def pause(seconds: float, reason: str) -> None:
    if seconds <= 0:
        return
    print(f"[demo] pause {seconds:.1f}s ({reason})")
    time.sleep(seconds)


def _clamp(v: float, lo: float, hi: float) -> float:
    return min(hi, max(lo, v))


def _next_vertex(
    rng: random.Random, x: float, y: float
) -> tuple[float, float]:
    """从 (x,y) 走出下一段 H/V/45°，尽量留在板内。"""
    for _ in range(24):
        kind = rng.choice(("h", "v", "diag"))
        length = rng.uniform(4.0, 14.0)
        if kind == "h":
            x2 = _clamp(x + rng.choice((-1, 1)) * length, BOARD_X0, BOARD_X1)
            y2 = y
        elif kind == "v":
            x2 = x
            y2 = _clamp(y + rng.choice((-1, 1)) * length, BOARD_Y0, BOARD_Y1)
        else:
            sx = rng.choice((-1, 1))
            sy = rng.choice((-1, 1))
            step = length / (2**0.5)
            x2 = _clamp(x + sx * step, BOARD_X0, BOARD_X1)
            dx = x2 - x
            y2 = _clamp(y + sy * abs(dx), BOARD_Y0, BOARD_Y1)
            dy = y2 - y
            # 夹边后强制 |dx|==|dy|
            if abs(abs(dx) - abs(dy)) > 1e-9:
                x2 = _clamp(x + (1 if dx >= 0 else -1) * abs(dy), BOARD_X0, BOARD_X1)
        if abs(x2 - x) + abs(y2 - y) < 0.5:
            continue
        # 最终角锁检查（DBU 级）
        dx = round((x2 - x) * 1e6)
        dy = round((y2 - y) * 1e6)
        if dx == 0 and dy == 0:
            continue
        if dx == 0 or dy == 0 or abs(dx) == abs(dy):
            return round(x2, 3), round(y2, 3)
    # 兜底：短水平段
    x2 = _clamp(x + rng.choice((-1, 1)) * 5.0, BOARD_X0, BOARD_X1)
    return round(x2, 3), round(y, 3)


def random_track_mm(rng: random.Random) -> dict:
    """在板内随机一条多段折线（每段 H/V/45°）。"""
    n_seg = rng.randint(2, 5)  # 段数 → 顶点数 = n_seg+1
    x = round(rng.uniform(BOARD_X0, BOARD_X1), 3)
    y = round(rng.uniform(BOARD_Y0, BOARD_Y1), 3)
    points = [[x, y]]
    for _ in range(n_seg):
        x, y = _next_vertex(rng, x, y)
        points.append([x, y])
    width = round(rng.choice((0.15, 0.2, 0.25, 0.3, 0.4)), 3)
    layer = rng.choice((0, 1))
    return {
        "points": points,
        "width": width,
        "layer": layer,
        "net": "GND",
        "netId": 1,
    }


def main() -> int:
    if not SAMPLE.is_file():
        raise SystemExit(f"sample not found: {SAMPLE}")

    seed_env = os.environ.get("PCB_DEMO_SEED", "").strip()
    seed = int(seed_env) if seed_env else random.randrange(1, 1_000_000)
    rng = random.Random(seed)
    n_tracks = max(1, int(os.environ.get("PCB_DEMO_TRACKS", "3")))
    print(f"[demo] seed={seed} tracks={n_tracks}")

    # 1) 复制样例到工作副本，避免改坏仓库样例
    shutil.copy2(SAMPLE, WORK)
    print(f"[demo] work board = {WORK}")

    proc = ensure_server()
    try:
        # 2) 打开工程（申请会话）
        created = http_json(
            "POST",
            f"{BASE}/api/session",
            {"board": str(WORK), "readonly": False},
        )
        session = created["session"]
        sid = session["id"]
        view = session["viewUrl"]
        print(f"[demo] session={sid}")
        print(f"[demo] viewUrl={view}")

        # 3) 打开浏览器并停顿，便于观察初始画面
        webbrowser.open(view)
        print("[demo] browser opened")
        pause(PAUSE_AFTER_BROWSER, "wait viewer / plugins")

        # 4) 逐条随机走线，每条之间停顿
        for i in range(n_tracks):
            body = random_track_mm(rng)
            body["session"] = sid
            print(f"[demo] track[{i + 1}/{n_tracks}] req =", json.dumps(body, ensure_ascii=False))
            track = http_json("POST", f"{BASE}/api/pcb/track", body)
            print(
                f"[demo] track[{i + 1}/{n_tracks}] =",
                json.dumps(track.get("track"), ensure_ascii=False),
            )
            pause(PAUSE_AFTER_TRACK, "view track on canvas")

        # 5) 保存前再停一下
        pause(PAUSE_BEFORE_SAVE, "before save")
        saved = http_json("POST", f"{BASE}/api/pcb/save", {"session": sid})
        print("[demo] saved =", json.dumps(saved.get("saved"), ensure_ascii=False))

        # 6) 导出 Gerber zip（ORM → circuit-json → Gerber；无对话框）
        want_gerber = os.environ.get("PCB_DEMO_GERBER", "1").strip().lower() not in (
            "0",
            "false",
            "no",
            "off",
        )
        if want_gerber:
            pause(PAUSE_BEFORE_GERBER, "before gerber")
            out_env = os.environ.get("PCB_DEMO_GERBER_OUT", "").strip()
            gerber_out = Path(out_env) if out_env else DEFAULT_GERBER_OUT
            q = urllib.parse.urlencode({"session": sid})
            meta = http_download(f"{BASE}/api/pcb/gerber?{q}", gerber_out)
            print("[demo] gerber =", json.dumps(meta, ensure_ascii=False))
        else:
            print("[demo] gerber skipped (PCB_DEMO_GERBER=0)")

        print("[demo] done")
        return 0
    finally:
        if proc is not None:
            # 演示结束不强制关服，便于继续看浏览器
            pass


if __name__ == "__main__":
    raise SystemExit(main())
