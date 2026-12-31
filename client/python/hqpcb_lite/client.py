# -*- coding: utf-8 -*-
"""hqpcb-lite REST 客户端（由 scripts/gen-python-client.js 根据 OpenAPI 生成，勿手改）。"""
from __future__ import annotations

import gzip
import json
from typing import Any, Dict, Optional
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit, urlunsplit
from urllib.request import Request, urlopen

SAMPLE_BOARD = "samples/04_all_basics.hqpcbx"
SAMPLE_SCH = "samples/music.HQSch"
OPENAPI_TITLE = "hqpcb-lite"
OPENAPI_VERSION = "0.1.1.20261214"


class HqpcbLiteError(RuntimeError):
    """HTTP / 协议错误。"""

    def __init__(self, message: str, status: int = 0, body: Any = None) -> None:
        super().__init__(message)
        self.status = status
        self.body = body


class HqpcbLiteClient:
    """hqpcb-lite OpenAPI 客户端（stdlib urllib，无第三方依赖）。"""

    def __init__(self, base_url: str, timeout: float = 30.0) -> None:
        """base_url 形如 http://127.0.0.1:PORT ；timeout 单位秒。"""
        self.base_url = str(base_url or "").rstrip("/") + "/"
        self.timeout = float(timeout)

    def _url(self, path: str, query: Optional[Dict[str, str]] = None) -> str:
        p = str(path or "")
        if not p.startswith("/"):
            p = "/" + p
        parts = urlsplit(self.base_url)
        url = urlunsplit((parts.scheme, parts.netloc, p, "", ""))
        if query:
            url = url + "?" + urlencode(query)
        return url

    def _request(
        self,
        method: str,
        path: str,
        query: Optional[Dict[str, str]] = None,
        json_body: Any = None,
        raw: bool = False,
        **kwargs: Any,
    ) -> Any:
        if "raw" in kwargs:
            raw = bool(kwargs.pop("raw"))
        url = self._url(path, query)
        data = None
        headers = {"Accept": "*/*"}
        if json_body is not None:
            data = json.dumps(json_body).encode("utf-8")
            headers["Content-Type"] = "application/json; charset=utf-8"
        req = Request(url, data=data, headers=headers, method=str(method).upper())
        try:
            with urlopen(req, timeout=self.timeout) as resp:
                blob = resp.read()
                ctype = (resp.headers.get("Content-Type") or "").lower()
                cenc = (resp.headers.get("Content-Encoding") or "").lower()
                if raw:
                    return blob
                if "gzip" in cenc or (len(blob) >= 2 and blob[0] == 0x1F and blob[1] == 0x8B):
                    try:
                        blob = gzip.decompress(blob)
                    except Exception:
                        pass
                if "application/json" in ctype or (blob[:1] in (b"{", b"[")):
                    try:
                        return json.loads(blob.decode("utf-8"))
                    except Exception:
                        return blob
                if ctype.startswith("text/") or "javascript" in ctype or "ndjson" in ctype:
                    return blob.decode("utf-8", errors="replace")
                return blob
        except HTTPError as e:
            try:
                raw_body = e.read()
                try:
                    body: Any = json.loads(raw_body.decode("utf-8"))
                except Exception:
                    body = raw_body.decode("utf-8", errors="replace")
            except Exception:
                body = ""
            raise HqpcbLiteError(
                "HTTP %s %s: %s" % (e.code, method, path),
                status=int(e.code),
                body=body,
            ) from e
        except URLError as e:
            raise HqpcbLiteError("request failed: %s" % (e.reason,)) from e

    # --- OpenAPI operations ---

    def get_health(self, **kwargs: Any) -> Any:
        """健康检查 (GET /api/health)."""
        path = "/api/health"
        payload = None
        return self._request("GET", path, json_body=payload, **kwargs)

    def get_info(self, **kwargs: Any) -> Any:
        """进程与会话信息 (GET /api/info)."""
        path = "/api/info"
        payload = None
        return self._request("GET", path, json_body=payload, **kwargs)

    def list_sessions(self, **kwargs: Any) -> Any:
        """列举会话 (GET /api/session)."""
        path = "/api/session"
        payload = None
        return self._request("GET", path, json_body=payload, **kwargs)

    def create_session(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """申请会话（一会话 = 一文档 + 一 viewUrl） (POST /api/session)."""
        path = "/api/session"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def get_session(self, id: str, **kwargs: Any) -> Any:
        """查询会话 (GET /api/session/{id})."""
        path = "/api/session/{id}".replace("{id}", quote(str(id), safe=""))
        payload = None
        return self._request("GET", path, json_body=payload, **kwargs)

    def delete_session(self, id: str, **kwargs: Any) -> Any:
        """关闭会话 (DELETE /api/session/{id})."""
        path = "/api/session/{id}".replace("{id}", quote(str(id), safe=""))
        payload = None
        return self._request("DELETE", path, json_body=payload, **kwargs)

    def discard_board_edits(self, id: str, **kwargs: Any) -> Any:
        """放弃同一工程全部未保存修改，所有共享会话恢复磁盘版本 (POST /api/session/{id}/discard)."""
        path = "/api/session/{id}/discard".replace("{id}", quote(str(id), safe=""))
        payload = None
        return self._request("POST", path, json_body=payload, **kwargs)

    def undo_board_edit(self, id: str, **kwargs: Any) -> Any:
        """撤销同一工程最近一步未保存编辑并增量刷新视图 (POST /api/session/{id}/undo)."""
        path = "/api/session/{id}/undo".replace("{id}", quote(str(id), safe=""))
        payload = None
        return self._request("POST", path, json_body=payload, **kwargs)

    def redo_board_edit(self, id: str, **kwargs: Any) -> Any:
        """重做同一工程最近一次撤销的编辑并增量刷新视图 (POST /api/session/{id}/redo)."""
        path = "/api/session/{id}/redo".replace("{id}", quote(str(id), safe=""))
        payload = None
        return self._request("POST", path, json_body=payload, **kwargs)

    def export_session_html(self, id: str, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """导出单一自包含 HTML（PCB、Sch 或 Gerber） (POST /api/session/{id}/export/html)."""
        path = "/api/session/{id}/export/html".replace("{id}", quote(str(id), safe=""))
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def export_pcb_html(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """导出 PCB 单一 HTML (POST /api/pcb/html)."""
        path = "/api/pcb/html"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def export_sch_html(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """导出 Sch 单一 HTML (POST /api/sch/html)."""
        path = "/api/sch/html"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def export_sch_png(self, session: Optional[str] = None, path: Optional[str] = None, page: Optional[str] = None, pageIndex: Optional[str] = None, pageName: Optional[str] = None, out: Optional[str] = None, scale: Optional[str] = None, width: Optional[str] = None, height: Optional[str] = None, padding: Optional[str] = None, theme: Optional[str] = None, background: Optional[str] = None, grid: Optional[str] = None, **kwargs: Any) -> Any:
        """按页导出 Sch PNG（GET） (GET /api/sch/png)."""
        endpoint = "/api/sch/png"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        if page is not None:
            q["page"] = str(page)
        if pageIndex is not None:
            q["pageIndex"] = str(pageIndex)
        if pageName is not None:
            q["pageName"] = str(pageName)
        if out is not None:
            q["out"] = str(out)
        if scale is not None:
            q["scale"] = str(scale)
        if width is not None:
            q["width"] = str(width)
        if height is not None:
            q["height"] = str(height)
        if padding is not None:
            q["padding"] = str(padding)
        if theme is not None:
            q["theme"] = str(theme)
        if background is not None:
            q["background"] = str(background)
        if grid is not None:
            q["grid"] = str(grid)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def export_sch_png_post(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """按页导出 Sch PNG（POST） (POST /api/sch/png)."""
        path = "/api/sch/png"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def get_scene(self, session: Optional[str] = None, path: Optional[str] = None, **kwargs: Any) -> Any:
        """Cloud Scene（gzip NDJSON） (GET /api/pcb/scene)."""
        endpoint = "/api/pcb/scene"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def export_sch_netlist(self, session: Optional[str] = None, path: Optional[str] = None, format: Optional[str] = None, out: Optional[str] = None, **kwargs: Any) -> Any:
        """导出 HQPCB 网表（.vnt） (GET /api/sch/netlist)."""
        endpoint = "/api/sch/netlist"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        if format is not None:
            q["format"] = str(format)
        if out is not None:
            q["out"] = str(out)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def export_sch_netlist_post(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """导出 HQPCB 网表（.vnt） (POST /api/sch/netlist)."""
        path = "/api/sch/netlist"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def list_sch_pages(self, session: Optional[str] = None, path: Optional[str] = None, **kwargs: Any) -> Any:
        """列举原理图页面 (GET /api/sch/pages)."""
        endpoint = "/api/sch/pages"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def add_sch_page(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """新建空白页面 (POST /api/sch/pages)."""
        path = "/api/sch/pages"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def delete_sch_page(self, session: Optional[str] = None, schematic: Optional[str] = None, page: Optional[str] = None, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """删除原理图页面 (DELETE /api/sch/pages)."""
        path = "/api/sch/pages"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if schematic is not None:
            q["schematic"] = str(schematic)
        if page is not None:
            q["page"] = str(page)
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("DELETE", path, query=q, json_body=payload, **kwargs)

    def delete_sch_page_post(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """删除原理图页面（POST 别名） (POST /api/sch/page/delete)."""
        path = "/api/sch/page/delete"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def rename_sch_page(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """重命名原理图页面 (POST /api/sch/page/rename)."""
        path = "/api/sch/page/rename"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def get_api_sch_graphic(self, session: Optional[str] = None, path: Optional[str] = None, page: Optional[str] = None, schematic: Optional[str] = None, kind: Optional[str] = None, id: Optional[str] = None, **kwargs: Any) -> Any:
        """列举纸面基础图元 (GET /api/sch/graphic)."""
        endpoint = "/api/sch/graphic"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        if page is not None:
            q["page"] = str(page)
        if schematic is not None:
            q["schematic"] = str(schematic)
        if kind is not None:
            q["kind"] = str(kind)
        if id is not None:
            q["id"] = str(id)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def post_api_sch_graphic(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """放置纸面图元 (POST /api/sch/graphic)."""
        path = "/api/sch/graphic"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def delete_api_sch_graphic(self, session: Optional[str] = None, id: Optional[str] = None, page: Optional[str] = None, schematic: Optional[str] = None, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """删除纸面图元 (DELETE /api/sch/graphic)."""
        path = "/api/sch/graphic"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if id is not None:
            q["id"] = str(id)
        if page is not None:
            q["page"] = str(page)
        if schematic is not None:
            q["schematic"] = str(schematic)
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("DELETE", path, query=q, json_body=payload, **kwargs)

    def post_api_sch_graphic_update(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """修改纸面图元 (POST /api/sch/graphic/update)."""
        path = "/api/sch/graphic/update"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def post_api_sch_graphic_delete(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """删除纸面图元（POST 别名） (POST /api/sch/graphic/delete)."""
        path = "/api/sch/graphic/delete"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def list_sch_pins(self, session: Optional[str] = None, path: Optional[str] = None, page: Optional[str] = None, ref: Optional[str] = None, number: Optional[str] = None, name: Optional[str] = None, **kwargs: Any) -> Any:
        """查询纸面管脚热点 (GET /api/sch/pins)."""
        endpoint = "/api/sch/pins"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        if page is not None:
            q["page"] = str(page)
        if ref is not None:
            q["ref"] = str(ref)
        if number is not None:
            q["number"] = str(number)
        if name is not None:
            q["name"] = str(name)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def list_sch_wires(self, session: Optional[str] = None, path: Optional[str] = None, page: Optional[str] = None, net: Optional[str] = None, **kwargs: Any) -> Any:
        """查询纸面导线段与端点 (GET /api/sch/wire)."""
        endpoint = "/api/sch/wire"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        if page is not None:
            q["page"] = str(page)
        if net is not None:
            q["net"] = str(net)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def place_sch_wire(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """放置导线（.HQSch） (POST /api/sch/wire)."""
        path = "/api/sch/wire"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def delete_sch_wire(self, session: Optional[str] = None, id: Optional[str] = None, ids: Optional[str] = None, page: Optional[str] = None, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """删除导线（.HQSch） (DELETE /api/sch/wire)."""
        path = "/api/sch/wire"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if id is not None:
            q["id"] = str(id)
        if ids is not None:
            q["ids"] = str(ids)
        if page is not None:
            q["page"] = str(page)
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("DELETE", path, query=q, json_body=payload, **kwargs)

    def delete_sch_wire_post(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """删除导线（POST 别名） (POST /api/sch/wire/delete)."""
        path = "/api/sch/wire/delete"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def list_sch_parts(self, session: Optional[str] = None, path: Optional[str] = None, page: Optional[str] = None, ref: Optional[str] = None, schematic: Optional[str] = None, **kwargs: Any) -> Any:
        """列举纸面元件实例 (GET /api/sch/part)."""
        endpoint = "/api/sch/part"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        if page is not None:
            q["page"] = str(page)
        if ref is not None:
            q["ref"] = str(ref)
        if schematic is not None:
            q["schematic"] = str(schematic)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def place_sch_part(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """放置元件（.HQSch） (POST /api/sch/part)."""
        path = "/api/sch/part"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def delete_sch_part(self, session: Optional[str] = None, id: Optional[str] = None, ref: Optional[str] = None, page: Optional[str] = None, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """删除元件 (DELETE /api/sch/part)."""
        path = "/api/sch/part"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if id is not None:
            q["id"] = str(id)
        if ref is not None:
            q["ref"] = str(ref)
        if page is not None:
            q["page"] = str(page)
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("DELETE", path, query=q, json_body=payload, **kwargs)

    def delete_sch_part_post(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """删除元件（POST 别名） (POST /api/sch/part/delete)."""
        path = "/api/sch/part/delete"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def post_api_sch_part_rotate(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """旋转元件 (POST /api/sch/part/rotate)."""
        path = "/api/sch/part/rotate"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def move_sch_part(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """移动元件 (POST /api/sch/part/move)."""
        path = "/api/sch/part/move"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def get_api_sch_part_attrs(self, session: Optional[str] = None, path: Optional[str] = None, schematic: Optional[str] = None, page: Optional[str] = None, id: Optional[str] = None, ref: Optional[str] = None, key: Optional[str] = None, **kwargs: Any) -> Any:
        """列举元件实例属性 (GET /api/sch/part/attrs)."""
        endpoint = "/api/sch/part/attrs"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        if schematic is not None:
            q["schematic"] = str(schematic)
        if page is not None:
            q["page"] = str(page)
        if id is not None:
            q["id"] = str(id)
        if ref is not None:
            q["ref"] = str(ref)
        if key is not None:
            q["key"] = str(key)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def post_api_sch_part_attr(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """添加元件属性 (POST /api/sch/part/attr)."""
        path = "/api/sch/part/attr"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def post_api_sch_part_attr_update(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """修改元件属性 (POST /api/sch/part/attr/update)."""
        path = "/api/sch/part/attr/update"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def post_api_sch_part_attr_delete(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """删除元件属性 (POST /api/sch/part/attr/delete)."""
        path = "/api/sch/part/attr/delete"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def get_api_sch_symbol_attrs(self, session: Optional[str] = None, schematic: Optional[str] = None, page: Optional[str] = None, kind: Optional[str] = None, id: Optional[str] = None, key: Optional[str] = None, **kwargs: Any) -> Any:
        """列举连接符号实例属性 (GET /api/sch/symbol/attrs)."""
        path = "/api/sch/symbol/attrs"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if schematic is not None:
            q["schematic"] = str(schematic)
        if page is not None:
            q["page"] = str(page)
        if kind is not None:
            q["kind"] = str(kind)
        if id is not None:
            q["id"] = str(id)
        if key is not None:
            q["key"] = str(key)
        payload = None
        return self._request("GET", path, query=q, json_body=payload, **kwargs)

    def post_api_sch_symbol_attr(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """添加连接符号属性 (POST /api/sch/symbol/attr)."""
        path = "/api/sch/symbol/attr"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def post_api_sch_symbol_attr_update(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """修改连接符号属性 (POST /api/sch/symbol/attr/update)."""
        path = "/api/sch/symbol/attr/update"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def post_api_sch_symbol_attr_delete(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """删除连接符号属性 (POST /api/sch/symbol/attr/delete)."""
        path = "/api/sch/symbol/attr/delete"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def list_sch_symbols(self, session: Optional[str] = None, path: Optional[str] = None, page: Optional[str] = None, schematic: Optional[str] = None, kind: Optional[str] = None, symbol: Optional[str] = None, **kwargs: Any) -> Any:
        """列举纸面连接符号 (GET /api/sch/symbol)."""
        endpoint = "/api/sch/symbol"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        if page is not None:
            q["page"] = str(page)
        if schematic is not None:
            q["schematic"] = str(schematic)
        if kind is not None:
            q["kind"] = str(kind)
        if symbol is not None:
            q["symbol"] = str(symbol)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def place_sch_symbol(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """放置连接符号（.HQSch） (POST /api/sch/symbol)."""
        path = "/api/sch/symbol"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def delete_sch_symbol(self, session: Optional[str] = None, id: Optional[str] = None, symbol: Optional[str] = None, net: Optional[str] = None, kind: Optional[str] = None, page: Optional[str] = None, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """删除连接符号 (DELETE /api/sch/symbol)."""
        path = "/api/sch/symbol"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if id is not None:
            q["id"] = str(id)
        if symbol is not None:
            q["symbol"] = str(symbol)
        if net is not None:
            q["net"] = str(net)
        if kind is not None:
            q["kind"] = str(kind)
        if page is not None:
            q["page"] = str(page)
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("DELETE", path, query=q, json_body=payload, **kwargs)

    def delete_sch_symbol_post(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """删除连接符号（POST 别名） (POST /api/sch/symbol/delete)."""
        path = "/api/sch/symbol/delete"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def post_api_sch_symbol_rotate(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """旋转连接符号 (POST /api/sch/symbol/rotate)."""
        path = "/api/sch/symbol/rotate"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def move_sch_symbol(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """移动连接符号 (POST /api/sch/symbol/move)."""
        path = "/api/sch/symbol/move"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def list_sch_blocks(self, session: Optional[str] = None, path: Optional[str] = None, page: Optional[str] = None, schematic: Optional[str] = None, ref: Optional[str] = None, cview: Optional[str] = None, **kwargs: Any) -> Any:
        """列举纸面层次块 (GET /api/sch/block)."""
        endpoint = "/api/sch/block"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        if page is not None:
            q["page"] = str(page)
        if schematic is not None:
            q["schematic"] = str(schematic)
        if ref is not None:
            q["ref"] = str(ref)
        if cview is not None:
            q["cview"] = str(cview)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def place_sch_block(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """新建层次块（.HQSch） (POST /api/sch/block)."""
        path = "/api/sch/block"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def delete_sch_block(self, session: Optional[str] = None, id: Optional[str] = None, ref: Optional[str] = None, cview: Optional[str] = None, page: Optional[str] = None, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """删除层次块 (DELETE /api/sch/block)."""
        path = "/api/sch/block"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if id is not None:
            q["id"] = str(id)
        if ref is not None:
            q["ref"] = str(ref)
        if cview is not None:
            q["cview"] = str(cview)
        if page is not None:
            q["page"] = str(page)
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("DELETE", path, query=q, json_body=payload, **kwargs)

    def delete_sch_block_post(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """删除层次块（POST 别名） (POST /api/sch/block/delete)."""
        path = "/api/sch/block/delete"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def move_sch_block(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """移动层次块 (POST /api/sch/block/move)."""
        path = "/api/sch/block/move"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def list_sch_lib(self, path: Optional[str] = None, session: Optional[str] = None, **kwargs: Any) -> Any:
        """列举库 / design cache 条目 (GET /api/sch/lib)."""
        endpoint = "/api/sch/lib"
        q: Dict[str, str] = {}
        if path is not None:
            q["path"] = str(path)
        if session is not None:
            q["session"] = str(session)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def create_sch_lib(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """新建空白 .HQSchLib (POST /api/sch/lib)."""
        path = "/api/sch/lib"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def create_sch_lib_part(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """新建空白元件（package） (POST /api/sch/lib/part)."""
        path = "/api/sch/lib/part"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def create_sch_lib_symbol(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """新建连接符号 (POST /api/sch/lib/symbol)."""
        path = "/api/sch/lib/symbol"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def get_sch_scene(self, session: Optional[str] = None, path: Optional[str] = None, theme: Optional[str] = None, **kwargs: Any) -> Any:
        """HQSch Scene（gzip JSON，fmt=sch-dto-1） (GET /api/sch/scene)."""
        endpoint = "/api/sch/scene"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        if theme is not None:
            q["theme"] = str(theme)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def get_step(self, def_: str, session: Optional[str] = None, path: Optional[str] = None, **kwargs: Any) -> Any:
        """按 def 取 STEP 二进制 (GET /api/pcb/step)."""
        endpoint = "/api/pcb/step"
        q: Dict[str, str] = {}
        q["def"] = str(def_)
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def get_events(self, session: Optional[str] = None, patch: Optional[str] = None, **kwargs: Any) -> Any:
        """SSE 事件流 (GET /api/pcb/events)."""
        path = "/api/pcb/events"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if patch is not None:
            q["patch"] = str(patch)
        payload = None
        return self._request("GET", path, query=q, json_body=payload, **kwargs)

    def get_sch_events(self, session: Optional[str] = None, **kwargs: Any) -> Any:
        """SCH SSE 事件流 (GET /api/sch/events)."""
        path = "/api/sch/events"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        payload = None
        return self._request("GET", path, query=q, json_body=payload, **kwargs)

    def post_sch_notify(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """推送 SCH scene.reload (POST /api/sch/notify)."""
        path = "/api/sch/notify"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def post_api_pcb_drc_run(self, session: str, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """执行 DRC（统一 33 规则 AI 路由 + 兼容 V5 Settings 模式） (POST /api/pcb/drc/run)."""
        path = "/api/pcb/drc/run"
        q: Dict[str, str] = {}
        q["session"] = str(session)
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, query=q, json_body=payload, **kwargs)

    def export_gerber(self, session: Optional[str] = None, path: Optional[str] = None, out: Optional[str] = None, vendor: Optional[str] = None, **kwargs: Any) -> Any:
        """导出 Gerber zip（GET） (GET /api/pcb/gerber)."""
        endpoint = "/api/pcb/gerber"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        if out is not None:
            q["out"] = str(out)
        if vendor is not None:
            q["vendor"] = str(vendor)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def export_gerber_post(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """导出 Gerber zip（POST） (POST /api/pcb/gerber)."""
        path = "/api/pcb/gerber"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def export_png(self, session: Optional[str] = None, path: Optional[str] = None, out: Optional[str] = None, scale: Optional[str] = None, dpi: Optional[str] = None, layer: Optional[str] = None, layers: Optional[str] = None, background: Optional[str] = None, regionX: Optional[str] = None, regionY: Optional[str] = None, regionWidth: Optional[str] = None, regionHeight: Optional[str] = None, **kwargs: Any) -> Any:
        """导出 PNG（GET） (GET /api/pcb/png)."""
        endpoint = "/api/pcb/png"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        if out is not None:
            q["out"] = str(out)
        if scale is not None:
            q["scale"] = str(scale)
        if dpi is not None:
            q["dpi"] = str(dpi)
        if layer is not None:
            q["layer"] = str(layer)
        if layers is not None:
            q["layers"] = str(layers)
        if background is not None:
            q["background"] = str(background)
        if regionX is not None:
            q["regionX"] = str(regionX)
        if regionY is not None:
            q["regionY"] = str(regionY)
        if regionWidth is not None:
            q["regionWidth"] = str(regionWidth)
        if regionHeight is not None:
            q["regionHeight"] = str(regionHeight)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def export_png_post(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """导出 PNG（POST） (POST /api/pcb/png)."""
        path = "/api/pcb/png"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def list_line_figures(self, session: str, id: Optional[str] = None, limit: Optional[str] = None, **kwargs: Any) -> Any:
        """查询板级图形线、线宽及包围盒（mm） (GET /api/pcb/line)."""
        path = "/api/pcb/line"
        q: Dict[str, str] = {}
        q["session"] = str(session)
        if id is not None:
            q["id"] = str(id)
        if limit is not None:
            q["limit"] = str(limit)
        payload = None
        return self._request("GET", path, query=q, json_body=payload, **kwargs)

    def create_line_figure(self, session: str, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """按毫米点列创建独立图形线，默认线宽 0.2 mm (POST /api/pcb/line)."""
        path = "/api/pcb/line"
        q: Dict[str, str] = {}
        q["session"] = str(session)
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, query=q, json_body=payload, **kwargs)

    def update_line_width(self, session: str, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """修改未锁定的板级图形线宽，保留原始线段 (PATCH /api/pcb/line)."""
        path = "/api/pcb/line"
        q: Dict[str, str] = {}
        q["session"] = str(session)
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("PATCH", path, query=q, json_body=payload, **kwargs)

    def get_board_metadata(self, session: Optional[str] = None, path: Optional[str] = None, **kwargs: Any) -> Any:
        """查询板内网络、合格过孔焊盘栈及封装符号元数据 (GET /api/pcb/metadata)."""
        endpoint = "/api/pcb/metadata"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def get_component_footprint(self, session: str, id: str, **kwargs: Any) -> Any:
        """读取器件实例的引脚、焊盘栈和分层几何 (GET /api/pcb/components/footprint)."""
        path = "/api/pcb/components/footprint"
        q: Dict[str, str] = {}
        q["session"] = str(session)
        q["id"] = str(id)
        payload = None
        return self._request("GET", path, query=q, json_body=payload, **kwargs)

    def edit_component_footprint(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """按版本原子写回指定实例的封装引脚、焊盘尺寸和轮廓 (POST /api/pcb/components/footprint)."""
        path = "/api/pcb/components/footprint"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def patch_component(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """移动、翻面或锁定器件 (PATCH /api/pcb/component)."""
        path = "/api/pcb/component"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("PATCH", path, json_body=payload, **kwargs)

    def list_components(self, session: Optional[str] = None, id: Optional[str] = None, path: Optional[str] = None, ref: Optional[str] = None, limit: Optional[str] = None, **kwargs: Any) -> Any:
        """查询器件实例 (GET /api/pcb/components)."""
        endpoint = "/api/pcb/components"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if id is not None:
            q["id"] = str(id)
        if path is not None:
            q["path"] = str(path)
        if ref is not None:
            q["ref"] = str(ref)
        if limit is not None:
            q["limit"] = str(limit)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def edit_component(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """放置、导入新封装、平移、旋转、翻面、取消放置或删除器件 (POST /api/pcb/components)."""
        path = "/api/pcb/components"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def list_vias(self, session: Optional[str] = None, id: Optional[str] = None, path: Optional[str] = None, netId: Optional[str] = None, limit: Optional[str] = None, **kwargs: Any) -> Any:
        """按对象 ID 或网络查询过孔 (GET /api/pcb/vias)."""
        endpoint = "/api/pcb/vias"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if id is not None:
            q["id"] = str(id)
        if path is not None:
            q["path"] = str(path)
        if netId is not None:
            q["netId"] = str(netId)
        if limit is not None:
            q["limit"] = str(limit)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def edit_via(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """新增、移动、更新属性或删除独立过孔 (POST /api/pcb/vias)."""
        path = "/api/pcb/vias"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def stitch_vias(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """在指定区域（多边形/包围盒）按网格或边界阵列批量生成缝合过孔（支持 dryRun 预览） (POST /api/pcb/vias/stitch)."""
        path = "/api/pcb/vias/stitch"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def slide_track(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """平移直线段并按选项推挤过孔与修整相关走线（毫米） (POST /api/pcb/track/slide)."""
        path = "/api/pcb/track/slide"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def export_dsn(self, session: Optional[str] = None, path: Optional[str] = None, out: Optional[str] = None, **kwargs: Any) -> Any:
        """导出 Specctra DSN (GET /api/pcb/dsn)."""
        endpoint = "/api/pcb/dsn"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        if out is not None:
            q["out"] = str(out)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def export_dsn_post(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """导出 Specctra DSN (POST /api/pcb/dsn)."""
        path = "/api/pcb/dsn"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def export_dsn_alias(self, session: Optional[str] = None, path: Optional[str] = None, out: Optional[str] = None, **kwargs: Any) -> Any:
        """导出 Specctra DSN (GET /api/pcb/export/dsn)."""
        endpoint = "/api/pcb/export/dsn"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        if out is not None:
            q["out"] = str(out)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def export_dsn_alias_post(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """导出 Specctra DSN (POST /api/pcb/export/dsn)."""
        path = "/api/pcb/export/dsn"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def import_ses(self, session: Optional[str] = None, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """向 PCB 会话追加 Specctra SES 走线与过孔 (POST /api/pcb/import/ses)."""
        path = "/api/pcb/import/ses"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, query=q, json_body=payload, **kwargs)

    def get_copper_create_options(self, session: str, **kwargs: Any) -> Any:
        """查询多边形铺铜可选层和网络 (GET /api/pcb/copper/create)."""
        path = "/api/pcb/copper/create"
        q: Dict[str, str] = {}
        q["session"] = str(session)
        payload = None
        return self._request("GET", path, query=q, json_body=payload, **kwargs)

    def create_polygon_copper(self, session: str, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """创建多边形铜区并首次铺铜 (POST /api/pcb/copper/create)."""
        path = "/api/pcb/copper/create"
        q: Dict[str, str] = {}
        q["session"] = str(session)
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, query=q, json_body=payload, **kwargs)

    def list_copper_repour_targets(self, session: str, **kwargs: Any) -> Any:
        """查询可重铺动态铜区 (GET /api/pcb/copper/repour)."""
        path = "/api/pcb/copper/repour"
        q: Dict[str, str] = {}
        q["session"] = str(session)
        payload = None
        return self._request("GET", path, query=q, json_body=payload, **kwargs)

    def repour_copper(self, session: str, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """重新铺铜：单区、指定批次或全部 (POST /api/pcb/copper/repour)."""
        path = "/api/pcb/copper/repour"
        q: Dict[str, str] = {}
        q["session"] = str(session)
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, query=q, json_body=payload, **kwargs)

    def post_api_pcb_track(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """增加走线（.hqpcbx） (POST /api/pcb/track)."""
        path = "/api/pcb/track"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def post_api_pcb_create(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """新建 .hqpcbx 工程 (POST /api/pcb/create)."""
        path = "/api/pcb/create"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def list_library_categories(self, **kwargs: Any) -> Any:
        """查询芯灵在线器件库分类树 (GET /api/pcb/library/categories)."""
        path = "/api/pcb/library/categories"
        payload = None
        return self._request("GET", path, json_body=payload, **kwargs)

    def search_library_parts(self, desc: str, cateId: Optional[str] = None, pageNum: Optional[str] = None, pageSize: Optional[str] = None, **kwargs: Any) -> Any:
        """分页检索芯灵在线器件与封装（GET） (GET /api/pcb/library/search)."""
        path = "/api/pcb/library/search"
        q: Dict[str, str] = {}
        q["desc"] = str(desc)
        if cateId is not None:
            q["cateId"] = str(cateId)
        if pageNum is not None:
            q["pageNum"] = str(pageNum)
        if pageSize is not None:
            q["pageSize"] = str(pageSize)
        payload = None
        return self._request("GET", path, query=q, json_body=payload, **kwargs)

    def search_library_parts_post(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """分页检索芯灵在线器件与封装（POST） (POST /api/pcb/library/search)."""
        path = "/api/pcb/library/search"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def get_library_part_detail(self, strHtml: Optional[str] = None, manufacturer_id: Optional[str] = None, manufacturerId: Optional[str] = None, mpn: Optional[str] = None, mfgMpnCode: Optional[str] = None, **kwargs: Any) -> Any:
        """查询芯灵器件详情与 CAD/3D STEP 资产链接（GET） (GET /api/pcb/library/detail)."""
        path = "/api/pcb/library/detail"
        q: Dict[str, str] = {}
        if strHtml is not None:
            q["strHtml"] = str(strHtml)
        if manufacturer_id is not None:
            q["manufacturer_id"] = str(manufacturer_id)
        if manufacturerId is not None:
            q["manufacturerId"] = str(manufacturerId)
        if mpn is not None:
            q["mpn"] = str(mpn)
        if mfgMpnCode is not None:
            q["mfgMpnCode"] = str(mfgMpnCode)
        payload = None
        return self._request("GET", path, query=q, json_body=payload, **kwargs)

    def get_library_part_detail_post(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """查询芯灵器件详情与 CAD/3D STEP 资产链接（POST） (POST /api/pcb/library/detail)."""
        path = "/api/pcb/library/detail"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def post_api_pcb_load(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """加载网表和封装 (POST /api/pcb/load)."""
        path = "/api/pcb/load"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def post_api_pcb_open(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """打开 .hqpcbx 工程文本 (POST /api/pcb/open)."""
        path = "/api/pcb/open"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def post_api_pcb_import_altium(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """导入 Altium 二进制 PcbDoc → hqpcbx 并打开会话 (POST /api/pcb/import/altium)."""
        path = "/api/pcb/import/altium"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def post_api_pcb_import_allegro(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """导入 Allegro .brd → hqpcbx 并打开会话 (POST /api/pcb/import/allegro)."""
        path = "/api/pcb/import/allegro"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def post_api_pcb_import_kicad(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """导入 KiCad PCB → hqpcbx 并打开会话 (POST /api/pcb/import/kicad)."""
        path = "/api/pcb/import/kicad"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def save_sch(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """保存 / 另存 HQSch (POST /api/sch/save)."""
        path = "/api/sch/save"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def create_sch(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """新建空白 HQSch 并打开会话 (POST /api/sch/new)."""
        path = "/api/sch/new"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def post_api_sch_import_kicad(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """导入 KiCad 原理图 → hqsch (POST /api/sch/import/kicad)."""
        path = "/api/sch/import/kicad"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def post_api_sch_import_altium(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """导入 Altium 原理图（.SchDoc / .PrjPcb）→ hqsch (POST /api/sch/import/altium)."""
        path = "/api/sch/import/altium"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def post_api_sch_lib_import_kicad(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """导入 KiCad 符号库 → HQSchLib (POST /api/sch/lib/import/kicad)."""
        path = "/api/sch/lib/import/kicad"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def post_api_pcb_save(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """保存工程（.hqpcbx） (POST /api/pcb/save)."""
        path = "/api/pcb/save"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def post_notify(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """推送 scene.reload / patch (POST /api/pcb/notify)."""
        path = "/api/pcb/notify"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def post_shutdown(self, **kwargs: Any) -> Any:
        """关闭 lite 进程 (POST /api/pcb/shutdown)."""
        path = "/api/pcb/shutdown"
        payload = None
        return self._request("POST", path, json_body=payload, **kwargs)

    def list_plugins(self, **kwargs: Any) -> Any:
        """插件清单 (GET /api/plugins)."""
        path = "/api/plugins"
        payload = None
        return self._request("GET", path, json_body=payload, **kwargs)

    def get_plugin_file(self, id: str, file: str, **kwargs: Any) -> Any:
        """插件静态文件 (GET /api/plugins/{id}/{file})."""
        path = "/api/plugins/{id}/{file}".replace("{id}", quote(str(id), safe="")).replace("{file}", quote(str(file), safe=""))
        payload = None
        return self._request("GET", path, json_body=payload, **kwargs)

    def post_plugin_host(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """兑现 Guest host op（本机独立） (POST /api/plugin/host)."""
        path = "/api/plugin/host"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def pull_plugin_host(self, wait: Optional[str] = None, **kwargs: Any) -> Any:
        """拉取挂起的 host 任务（可选桥） (GET /api/plugin/host/pull)."""
        path = "/api/plugin/host/pull"
        q: Dict[str, str] = {}
        if wait is not None:
            q["wait"] = str(wait)
        payload = None
        return self._request("GET", path, query=q, json_body=payload, **kwargs)

    def reply_plugin_host(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """回复 host 任务 (POST /api/plugin/host/reply)."""
        path = "/api/plugin/host/reply"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def get_openapi(self, **kwargs: Any) -> Any:
        """本 OpenAPI 文档 (GET /openapi.json)."""
        path = "/openapi.json"
        payload = None
        return self._request("GET", path, json_body=payload, **kwargs)

    def get_swagger(self, **kwargs: Any) -> Any:
        """Swagger UI 页面 (GET /swagger)."""
        path = "/swagger"
        payload = None
        return self._request("GET", path, json_body=payload, **kwargs)

    def get_pcbview(self, session: Optional[str] = None, path: Optional[str] = None, readonly: Optional[str] = None, **kwargs: Any) -> Any:
        """lite 自有 PCB 查看器 (GET /pcbview)."""
        endpoint = "/pcbview"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        if readonly is not None:
            q["readonly"] = str(readonly)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def get_schview(self, session: Optional[str] = None, path: Optional[str] = None, readonly: Optional[str] = None, **kwargs: Any) -> Any:
        """lite HQSch 查看器 (GET /schview)."""
        endpoint = "/schview"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        if readonly is not None:
            q["readonly"] = str(readonly)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def get_gerber_preview(self, session: Optional[str] = None, path: Optional[str] = None, **kwargs: Any) -> Any:
        """读取光绘与钻孔图层 (GET /api/gerber/preview)."""
        endpoint = "/api/gerber/preview"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def get_gerber_html(self, session: Optional[str] = None, path: Optional[str] = None, out: Optional[str] = None, title: Optional[str] = None, theme: Optional[str] = None, lang: Optional[str] = None, **kwargs: Any) -> Any:
        """导出 Gerber 单文件 HTML (GET /api/gerber/html)."""
        endpoint = "/api/gerber/html"
        q: Dict[str, str] = {}
        if session is not None:
            q["session"] = str(session)
        if path is not None:
            q["path"] = str(path)
        if out is not None:
            q["out"] = str(out)
        if title is not None:
            q["title"] = str(title)
        if theme is not None:
            q["theme"] = str(theme)
        if lang is not None:
            q["lang"] = str(lang)
        payload = None
        return self._request("GET", endpoint, query=q, json_body=payload, **kwargs)

    def export_gerber_html(self, body: Optional[Dict[str, Any]] = None, **kwargs: Any) -> Any:
        """导出 Gerber 单文件 HTML (POST /api/gerber/html)."""
        path = "/api/gerber/html"
        payload = body if body is not None else kwargs.pop("json", None)
        return self._request("POST", path, json_body=payload, **kwargs)

    def create_session_sample(self, readonly: bool = False) -> Any:
        """用捆绑样例 samples/04_all_basics.hqpcbx 申请会话。"""
        board = SAMPLE_BOARD
        try:
            info = self.get_info()
            if isinstance(info, dict) and info.get("sampleBoard"):
                board = str(info["sampleBoard"])
        except Exception:
            pass
        return self.create_session(body={"board": board, "readonly": bool(readonly)})

    def create_session_sample_sch(self, readonly: bool = True) -> Any:
        """用捆绑样例 samples/music.HQSch 申请原理图会话。"""
        board = SAMPLE_SCH
        try:
            info = self.get_info()
            if isinstance(info, dict) and info.get("sampleSch"):
                board = str(info["sampleSch"])
        except Exception:
            pass
        return self.create_session(body={"board": board, "readonly": bool(readonly)})
