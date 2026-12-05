#!/usr/bin/env python3
"""登录数据字典，把 HQ PCB V5 表结构导出到 orm/generated。

覆盖写入：
  orm/generated/tableNames.ts
  orm/generated/tableMeta.ts
  orm/generated/HQPCBLite_Table_Initialization.sql

TypeScript 结构与现有文件一致：VIEW_TABLES / GERBER_TABLES，以及 TABLE_META、
getTableMeta、hasColumn、assertColumn、allTableNames。
SQL 为字典的表结构初始化脚本（SQLite DDL）。
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUT_DIR = ROOT / "orm" / "generated"

DEFAULT_BASE_URL = "http://101.132.109.189:8080/"
DEFAULT_USERNAME = "hqpcb"
DEFAULT_PASSWORD = "123"
DEFAULT_DICTIONARY = "HQ PCB V5 Data Dictionary"
INIT_SQL_NAME = "HQPCBLite_Table_Initialization.sql"

# 与现有 tableNames.ts / scripts/gen-orm-stub.mjs 中的 Gerber 优先表一致。
GERBER_CORE = [
    "layer",
    "layer_configuration",
    "layer_stack",
    "constraint_net",
    "area_figure",
    "area_figure_contour",
    "area_figure_segment",
    "trace_segment",
    "via",
    "component_pin",
    "symbol_pin_def",
    "graphic_path",
    "graphic_path_segment",
    "graphic_label",
    "copper_pour",
    "copper_pour_contour",
    "copper_pour_region",
    "copper_pour_segment",
    "copper_pour_geometry",
    "pad_geometry",
    "pad_geometry_contour",
    "pad_geometry_contour_segment",
    "drill_geometry",
    "component_def",
    "component_instance",
]


class DictionaryError(RuntimeError):
    pass


def request_bytes(url: str, method: str = "GET", body=None, token: str | None = None, timeout: int = 90, accept: str = "*/*"):
    data = None if body is None else json.dumps(body).encode("utf-8")
    headers = {"Accept": accept}
    if body is not None:
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers.items()), resp.read()
    except urllib.error.HTTPError as exc:
        raw = exc.read()
        headers_out = dict(exc.headers.items()) if exc.headers else {}
        return exc.code, headers_out, raw
    except urllib.error.URLError as exc:
        raise DictionaryError(f"{method} {url} 失败: {exc.reason}") from exc


def request_json(url: str, method: str = "GET", body=None, token: str | None = None, timeout: int = 90):
    status, _headers, raw = request_bytes(
        url, method=method, body=body, token=token, timeout=timeout, accept="application/json"
    )
    text = raw.decode("utf-8", "replace")
    if status >= 400:
        raise DictionaryError(f"{method} {url} -> HTTP {status}: {text[:500]}")
    if not text.strip():
        return None
    try:
        return json.loads(text)
    except json.JSONDecodeError as exc:
        raise DictionaryError(f"{method} {url} 返回的不是 JSON") from exc


def login(base_url: str, username: str, password: str) -> str:
    payload = request_json(
        base_url + "/api/login",
        method="POST",
        body={"username": username, "password": password},
    )
    token = (payload or {}).get("token")
    if not token:
        raise DictionaryError("登录成功但响应里没有 token")
    return token


def find_dictionary(base_url: str, token: str, display_name: str) -> dict:
    rows = request_json(base_url + "/api/custom-dictionaries", token=token)
    if not isinstance(rows, list):
        raise DictionaryError("自定义字典列表格式异常")
    matches = [row for row in rows if row.get("display_name") == display_name]
    if not matches:
        names = ", ".join(str(row.get("display_name")) for row in rows) or "(空)"
        raise DictionaryError(f"未找到数据字典「{display_name}」。当前有: {names}")
    if len(matches) > 1:
        raise DictionaryError(f"数据字典「{display_name}」匹配到 {len(matches)} 条，无法确定")
    return matches[0]


def load_tables(base_url: str, token: str, dictionary: dict) -> tuple[dict, list]:
    slug = dictionary.get("slug")
    if not slug:
        raise DictionaryError("字典记录缺少 slug")
    scope = dictionary.get("tables_scope") or "tables"
    prefix = f"{base_url}/api/custom-dictionaries/{urllib.parse.quote(slug)}"
    edition = request_json(prefix + "/edition", token=token) or {}
    edition_id = edition.get("id")
    query = {"dd_scope": scope}
    if edition_id:
        query["dd_edition_id"] = edition_id
    tables = request_json(prefix + "/pcb-tables?" + urllib.parse.urlencode(query), token=token)
    if not isinstance(tables, list) or not tables:
        raise DictionaryError("当前版本没有可导出的表结构")
    return edition, tables


def sql_name(table: dict) -> str:
    name = (table.get("sql_name") or table.get("name") or "").strip()
    if not name:
        raise DictionaryError(f"表缺少 sql_name: {table.get('id')}")
    return name


def normalize_tables(tables: list) -> list[dict]:
    ordered = sorted(
        tables,
        key=lambda table: (table.get("table_order") is None, table.get("table_order") or 0, sql_name(table)),
    )
    seen: dict[str, dict] = {}
    for table in ordered:
        name = sql_name(table)
        if name in seen:
            raise DictionaryError(f"sql_name 重复: {name}")
        columns = table.get("columns") or []
        if not isinstance(columns, list):
            raise DictionaryError(f"{name} 的 columns 不是数组")
        columns = sorted(
            columns,
            key=lambda column: (
                column.get("column_order") is None,
                column.get("column_order") or 0,
                column.get("name") or "",
            ),
        )
        normalized_columns = []
        for column in columns:
            col_name = (column.get("name") or "").strip()
            if not col_name:
                raise DictionaryError(f"{name} 存在空列名")
            default_value = column.get("default_value")
            if default_value is None:
                default_value = ""
            elif not isinstance(default_value, str):
                default_value = str(default_value)
            normalized_columns.append(
                {
                    "name": col_name,
                    "sqlType": column.get("column_type") or "TEXT",
                    "defaultValue": default_value,
                }
            )
        seen[name] = {"name": name, "columns": normalized_columns}
    return list(seen.values())


def ts_string(value: str) -> str:
    return json.dumps(value, ensure_ascii=False)


def render_table_names(view_tables: list[str], gerber_tables: list[str], source: str) -> str:
    return f"""/**
 * 数据字典导出：表名清单（Scene / Gerber / 只读 ORM）。
 * 源：{source}
 */
/** @type {{readonly string[]}} */
const VIEW_TABLES = Object.freeze({json.dumps(view_tables, ensure_ascii=False, indent=2)});

/** Gerber / circuit-json 映射优先表（子集）。 */
const GERBER_TABLES = Object.freeze({json.dumps(gerber_tables, ensure_ascii=False, indent=2)});

export {{ VIEW_TABLES, GERBER_TABLES }};
"""


def render_table_meta(tables: list[dict], source: str) -> str:
    blocks = []
    for table in tables:
        columns = ",\n".join(
            "    { name: "
            + ts_string(column["name"])
            + ", sqlType: "
            + ts_string(column["sqlType"])
            + ", defaultValue: "
            + ts_string(column["defaultValue"])
            + " }"
            for column in table["columns"]
        )
        name = ts_string(table["name"])
        blocks.append(
            f"  {name}: {{\n    name: {name},\n    columns: [\n{columns}\n    ],\n  }}"
        )
    body = ",\n".join(blocks)
    return f"""/**
 * 数据字典导出：表/列元数据。
 * 业务层经 getTableMeta / assertColumn 访问，勿硬编码列名散落。
 * 源：{source}
 */

export type SqlType = "INTEGER" | "REAL" | "TEXT" | "BLOB" | string;

export interface ColumnMeta {{
  name: string;
  sqlType: SqlType;
  defaultValue: string;
}}

export interface TableMeta {{
  name: string;
  columns: readonly ColumnMeta[];
}}

/** @type {{Readonly<Record<string, TableMeta>>}} */
const TABLE_META = Object.freeze({{
{body}
}});

/**
 * @param {{string}} table
 * @returns {{TableMeta | undefined}}
 */
function getTableMeta(table) {{
  return TABLE_META[String(table)];
}}

/**
 * @param {{string}} table
 * @param {{string}} column
 * @returns {{boolean}}
 */
function hasColumn(table, column) {{
  const meta = getTableMeta(table);
  if (!meta) return false;
  return meta.columns.some((c) => c.name === column);
}}

/**
 * @param {{string}} table
 * @param {{string}} column
 */
function assertColumn(table, column) {{
  if (!hasColumn(table, column)) {{
    throw new Error("orm: unknown column " + table + "." + column);
  }}
}}

function allTableNames() {{
  return Object.keys(TABLE_META);
}}

export {{ TABLE_META, getTableMeta, hasColumn, assertColumn, allTableNames }};
"""


def initialization_sql_url(base_url: str, dictionary: dict, edition: dict) -> str:
    slug = dictionary.get("slug")
    if not slug:
        raise DictionaryError("字典记录缺少 slug")
    scope = dictionary.get("tables_scope") or "tables"
    query = {"dd_scope": scope}
    if edition.get("id"):
        query["dd_edition_id"] = edition["id"]
    prefix = f"{base_url}/api/custom-dictionaries/{urllib.parse.quote(slug)}"
    return prefix + "/pcb-tables/export-initialization-file?" + urllib.parse.urlencode(query)


def skipped_summary(payload: dict) -> str:
    skipped = payload.get("skipped") if isinstance(payload, dict) else None
    if not isinstance(skipped, list) or not skipped:
        return ""
    lines = []
    for item in skipped:
        if isinstance(item, dict):
            lines.append(f"{item.get('table') or '未知表'}: {item.get('error') or '未知错误'}")
        else:
            lines.append(str(item))
    return "\n".join(lines)


def download_initialization_sql(base_url: str, token: str, dictionary: dict, edition: dict) -> str:
    url = initialization_sql_url(base_url, dictionary, edition)

    def post(body: dict) -> tuple[int, dict, bytes]:
        return request_bytes(url, method="POST", body=body, token=token, accept="application/sql, application/json")

    status, _headers, raw = post({})
    if status == 409:
        try:
            payload = json.loads(raw.decode("utf-8"))
        except json.JSONDecodeError as exc:
            raise DictionaryError("初始化 SQL 返回 409，但响应不是 JSON") from exc
        detail = skipped_summary(payload)
        generatable = int(payload.get("generatable_count") or 0)
        if generatable <= 0:
            message = payload.get("error") or "没有可导出的表结构初始化 SQL"
            if detail:
                message = f"{message}\n{detail}"
            raise DictionaryError(message)
        if detail:
            print("部分表无法导出，已继续导出其余表:\n" + detail, file=sys.stderr)
        status, _headers, raw = post({"continue": True})
    if status != 200:
        raise DictionaryError(
            f"导出初始化 SQL 失败 HTTP {status}: {raw.decode('utf-8', 'replace')[:500]}"
        )
    text = raw.decode("utf-8").replace("\r\n", "\n").replace("\r", "\n")
    if "CREATE TABLE" not in text:
        raise DictionaryError("初始化 SQL 响应里没有 CREATE TABLE")
    if not text.endswith("\n"):
        text += "\n"
    return text


def write_replace(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    # 旧版 Python 无 Path.write_text(newline=)；统一写成 LF。
    path.write_bytes(text.replace("\r\n", "\n").replace("\r", "\n").encode("utf-8"))


def export_orm(base_url: str, username: str, password: str, dictionary_name: str, out_dir: Path) -> None:
    base_url = base_url.rstrip("/")
    token = login(base_url, username, password)
    dictionary = find_dictionary(base_url, token, dictionary_name)
    edition, raw_tables = load_tables(base_url, token, dictionary)
    tables = normalize_tables(raw_tables)
    view_tables = [table["name"] for table in tables]
    present = set(view_tables)
    gerber_tables = [name for name in GERBER_CORE if name in present]
    missing_gerber = [name for name in GERBER_CORE if name not in present]
    source = (
        f"{dictionary.get('display_name')} / {edition.get('branch_name') or 'trunk'} "
        f"v{edition.get('version') or '?'}"
    )
    names_path = out_dir / "tableNames.ts"
    meta_path = out_dir / "tableMeta.ts"
    sql_path = out_dir / INIT_SQL_NAME
    write_replace(names_path, render_table_names(view_tables, gerber_tables, source))
    write_replace(meta_path, render_table_meta(tables, source))
    write_replace(sql_path, download_initialization_sql(base_url, token, dictionary, edition))
    column_count = sum(len(table["columns"]) for table in tables)
    print(f"已覆盖 {names_path}")
    print(f"已覆盖 {meta_path}")
    print(f"已覆盖 {sql_path}")
    print(f"字典: {source}")
    print(f"表 {len(tables)} 张，列 {column_count} 个，GERBER 子集 {len(gerber_tables)} 张")
    if missing_gerber:
        print("GERBER 子集中字典未包含: " + ", ".join(missing_gerber), file=sys.stderr)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="从数据字典导出 orm/generated 的 tableNames.ts、tableMeta.ts 与 HQPCBLite_Table_Initialization.sql"
    )
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL, help="数据字典地址")
    parser.add_argument("--username", default=DEFAULT_USERNAME, help="登录用户名")
    parser.add_argument("--password", default=DEFAULT_PASSWORD, help="登录密码")
    parser.add_argument("--dictionary", default=DEFAULT_DICTIONARY, help="字典显示名")
    parser.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR, help="输出目录，已有同名文件会被整文件替换")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    try:
        export_orm(args.base_url, args.username, args.password, args.dictionary, args.out_dir)
    except DictionaryError as exc:
        print(f"导出失败: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
