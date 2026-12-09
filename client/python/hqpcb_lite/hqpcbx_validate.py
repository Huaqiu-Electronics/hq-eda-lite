# -*- coding: utf-8 -*-
"""Validate HQPCB Lite `.hqpcbx` plaintext table dump (stdlib only).

Aligns with orm/openHqpcbxProject.ts `inspectHqpcbx` + board/sections.parseSections:
frame header, table begin/end nesting, column specs, project_meta.dict_version.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
COL_TYPES = ("INTEGER", "REAL", "TEXT", "BLOB")


@dataclass
class Issue:
    level: str  # error | warning
    code: str
    message: str
    line: Optional[int] = None  # 1-based

    def to_dict(self) -> Dict[str, Any]:
        d: Dict[str, Any] = {
            "level": self.level,
            "code": self.code,
            "message": self.message,
        }
        if self.line is not None:
            d["line"] = self.line
        return d


@dataclass
class TableInfo:
    name: str
    header_line: int
    columns: List[Dict[str, str]]
    row_count: int = 0
    end_line: Optional[int] = None


@dataclass
class ValidateResult:
    ok: bool
    path: Optional[str] = None
    dict_version: Optional[str] = None
    file_version: Optional[str] = None
    encoding: Optional[str] = None
    table_count: int = 0
    row_count: int = 0
    tables: List[str] = field(default_factory=list)
    issues: List[Issue] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "ok": self.ok,
            "path": self.path,
            "dict_version": self.dict_version,
            "file_version": self.file_version,
            "encoding": self.encoding,
            "table_count": self.table_count,
            "row_count": self.row_count,
            "tables": self.tables,
            "issues": [i.to_dict() for i in self.issues],
        }


def split_pipe(line: str, expected_fields: Optional[int] = None) -> List[str]:
    """Split `|` fields with `\\` `\\n` `\\|` `\\b` and optional V5 `|/` decode."""

    def mode(decode_pipe_slash: bool) -> List[str]:
        out: List[str] = []
        cur = ""
        i = 0
        while i < len(line):
            ch = line[i]
            if ch == "\\" and i + 1 < len(line):
                n = line[i + 1]
                if n == "\\":
                    cur += "\\"
                    i += 2
                    continue
                if n == "n":
                    cur += "\n"
                    i += 2
                    continue
                if n == "|":
                    cur += "|"
                    i += 2
                    continue
                if n == "b":
                    cur += "\\b"
                    i += 2
                    continue
            if (
                decode_pipe_slash
                and ch == "|"
                and i + 1 < len(line)
                and line[i + 1] == "/"
            ):
                cur += "|"
                i += 2
                continue
            if ch == "|":
                out.append(cur)
                cur = ""
                i += 1
                continue
            cur += ch
            i += 1
        out.append(cur)
        return out

    if "|/" not in line:
        return mode(False)
    plain = mode(False)
    decoded = mode(True)
    want = expected_fields if expected_fields and expected_fields > 0 else 0
    if want > 0:
        plain_ok = len(plain) == want
        decoded_ok = len(decoded) == want
        if decoded_ok and not plain_ok:
            return decoded
        if plain_ok and not decoded_ok:
            return plain
        if plain_ok and decoded_ok:
            return plain
        plain_dist = abs(len(plain) - want)
        decoded_dist = abs(len(decoded) - want)
        if plain_dist != decoded_dist:
            return plain if plain_dist < decoded_dist else decoded
        return plain
    if len(plain) > len(decoded):
        return decoded
    return plain


def parse_column_spec(spec: str) -> Optional[Dict[str, str]]:
    first = spec.find(":")
    if first <= 0:
        return None
    name = spec[:first]
    rest = spec[first + 1 :]
    second = rest.find(":")
    typ = rest[:second] if second >= 0 else rest
    default = rest[second + 1 :] if second >= 0 else ""
    if default in ("''", '""'):
        default = ""
    if not name or not typ:
        return None
    return {"name": name, "type": typ, "def": default}


def parse_frame_header(line: str) -> Tuple[Optional[str], Optional[str], Optional[str]]:
    """Return (file_version, encoding, error)."""
    if not line.startswith("file:hq-pcbx|"):
        return None, None, "missing file:hq-pcbx header"
    if "|version:" not in line:
        return None, None, "missing file:hq-pcbx header"
    parts = split_pipe(line)
    version = encoding = None
    for p in parts[1:]:
        if p.startswith("version:"):
            version = p[len("version:") :]
        elif p.startswith("encoding:"):
            encoding = p[len("encoding:") :]
    if not version:
        return None, None, "missing |version: in frame header"
    return version, encoding, None


def read_dictionary_version(sql_path: Optional[Path] = None) -> Optional[str]:
    candidates: List[Path] = []
    if sql_path:
        candidates.append(sql_path)
    here = Path(__file__).resolve()
    # client/python/hqpcb_lite → lite/
    lite_root = here.parents[3] if len(here.parents) >= 4 else here.parents[-1]
    candidates.extend(
        [
            lite_root / "orm" / "generated" / "HQPCBLite_Table_Initialization.sql",
            lite_root / "dist" / "orm" / "generated" / "HQPCBLite_Table_Initialization.sql",
            Path.cwd() / "orm" / "generated" / "HQPCBLite_Table_Initialization.sql",
            Path.cwd() / "dist" / "orm" / "generated" / "HQPCBLite_Table_Initialization.sql",
        ]
    )
    for path in candidates:
        try:
            if not path.is_file():
                continue
            text = path.read_text(encoding="utf-8")
            m = re.search(r"^--\s*Version:\s*(\S+)\s*$", text, re.M)
            if m:
                return m.group(1)
        except OSError:
            continue
    return None


def validate_hqpcbx_text(
    text: str,
    *,
    path: Optional[str] = None,
    expect_dict_version: Optional[str] = None,
    strict_rows: bool = False,
    known_tables: Optional[Sequence[str]] = None,
) -> ValidateResult:
    """Validate `.hqpcbx` text. `ok` is False if any error-level issue exists."""
    result = ValidateResult(ok=True, path=path)
    if text is None or not str(text).strip():
        result.ok = False
        result.issues.append(Issue("error", "empty", "empty project"))
        return result

    raw_lines = str(text).replace("\ufeff", "").splitlines()
    # non-empty lines with original 1-based numbers (inspectHqpcbx uses trimmed list for frame)
    nonempty: List[Tuple[int, str]] = [
        (i + 1, line) for i, line in enumerate(raw_lines) if line.strip() != ""
    ]
    if not nonempty:
        result.ok = False
        result.issues.append(Issue("error", "empty", "empty project"))
        return result

    file_ver, encoding, herr = parse_frame_header(nonempty[0][1])
    if herr:
        result.ok = False
        result.issues.append(Issue("error", "frame_header", herr, nonempty[0][0]))
    else:
        result.file_version = file_ver
        result.encoding = encoding

    if nonempty[-1][1] != "file:finish":
        result.ok = False
        result.issues.append(
            Issue(
                "error",
                "file_finish",
                "missing file:finish",
                nonempty[-1][0],
            )
        )

    finish_count = sum(1 for _, ln in nonempty if ln == "file:finish")
    if finish_count > 1:
        result.issues.append(
            Issue("warning", "file_finish_dup", f"file:finish appears {finish_count} times")
        )

    known = set(known_tables) if known_tables else None
    tables: Dict[str, TableInfo] = {}
    current: Optional[TableInfo] = None
    dict_version: Optional[str] = None

    for lineno, line in enumerate(raw_lines, start=1):
        if line.startswith("begin:"):
            parts = split_pipe(line[6:])
            name = parts[0] if parts else ""
            if current is not None:
                result.ok = False
                result.issues.append(
                    Issue(
                        "error",
                        "nested_begin",
                        f"invalid or duplicate table: {name or '?'}",
                        lineno,
                    )
                )
                continue
            if not name or not IDENT.match(name) or name in tables:
                result.ok = False
                result.issues.append(
                    Issue(
                        "error",
                        "bad_table",
                        f"invalid or duplicate table: {name or '?'}",
                        lineno,
                    )
                )
                # still try to track to recover end matching
                current = TableInfo(name=name or f"__bad_{lineno}", header_line=lineno, columns=[])
                tables[current.name] = current
                continue
            columns: List[Dict[str, str]] = []
            bad_col = False
            for spec in parts[1:]:
                col = parse_column_spec(spec)
                if (
                    not col
                    or not IDENT.match(col["name"])
                    or not col["type"]
                ):
                    bad_col = True
                    break
                columns.append(col)
            if bad_col:
                result.ok = False
                result.issues.append(
                    Issue(
                        "error",
                        "bad_header",
                        "invalid table header: " + line[:120],
                        lineno,
                    )
                )
            if known is not None and name not in known:
                result.issues.append(
                    Issue(
                        "warning",
                        "unknown_table",
                        f"table not in known dictionary list: {name}",
                        lineno,
                    )
                )
            for col in columns:
                typ_u = col["type"].upper()
                if not any(t in typ_u for t in COL_TYPES):
                    result.issues.append(
                        Issue(
                            "warning",
                            "col_type",
                            f"{name}.{col['name']}: unusual type {col['type']}",
                            lineno,
                        )
                    )
            current = TableInfo(name=name, header_line=lineno, columns=columns)
            tables[name] = current
            continue

        if line.startswith("end:"):
            end_name = line[4:]
            if current is None or end_name != current.name:
                result.ok = False
                result.issues.append(
                    Issue(
                        "error",
                        "unexpected_end",
                        f"unexpected table end: {line}",
                        lineno,
                    )
                )
                current = None
                continue
            current.end_line = lineno
            current = None
            continue

        if current is None:
            continue
        if not line.strip():
            # blank rows inside table are kept by parseSections; count as empty row
            current.row_count += 1
            continue
        if line.startswith("file:"):
            result.issues.append(
                Issue(
                    "warning",
                    "file_inside_table",
                    f"file: line inside table {current.name}",
                    lineno,
                )
            )
        fields = split_pipe(line, len(current.columns) if current.columns else None)
        # 与 bindPositional 一致：缺列用默认值；多列才算格式错。
        if strict_rows and current.columns and len(fields) > len(current.columns):
            result.ok = False
            result.issues.append(
                Issue(
                    "error",
                    "row_width",
                    f"{current.name}: row has {len(fields)} fields, expected ≤ {len(current.columns)}",
                    lineno,
                )
            )
        if current.name == "project_meta" and current.columns:
            # bind positional like TS
            row: Dict[str, str] = {}
            for i, col in enumerate(current.columns):
                raw = fields[i] if i < len(fields) else ""
                row[col["name"]] = raw if raw != "" else col.get("def", "")
            if row.get("key") == "dict_version" and str(row.get("value") or "").strip():
                dict_version = str(row["value"]).strip()
        current.row_count += 1

    if current is not None:
        result.ok = False
        result.issues.append(
            Issue(
                "error",
                "incomplete_table",
                f"incomplete table: {current.name}",
                current.header_line,
            )
        )

    if not tables:
        result.ok = False
        result.issues.append(Issue("error", "no_tables", "no project tables"))

    meta = tables.get("project_meta")
    if meta:
        names = {c["name"] for c in meta.columns}
        if "key" not in names or "value" not in names:
            result.ok = False
            result.issues.append(
                Issue(
                    "error",
                    "project_meta_cols",
                    "project_meta must have key and value columns",
                    meta.header_line,
                )
            )
    if not dict_version:
        result.ok = False
        result.issues.append(
            Issue("error", "dict_version", "missing project_meta.dict_version")
        )
    else:
        result.dict_version = dict_version
        if expect_dict_version and dict_version != expect_dict_version:
            result.ok = False
            result.issues.append(
                Issue(
                    "error",
                    "dict_version_mismatch",
                    f"dict_version {dict_version!r} != expected {expect_dict_version!r}",
                )
            )

    result.table_count = len(tables)
    result.row_count = sum(t.row_count for t in tables.values())
    result.tables = sorted(tables.keys())
    if any(i.level == "error" for i in result.issues):
        result.ok = False
    return result


def validate_hqpcbx_file(
    file_path: str | Path,
    *,
    expect_dict_version: Optional[str] = None,
    check_dictionary: bool = False,
    dictionary_sql: Optional[str | Path] = None,
    strict_rows: bool = False,
    known_tables: Optional[Sequence[str]] = None,
) -> ValidateResult:
    path = Path(file_path)
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as e:
        r = ValidateResult(ok=False, path=str(path))
        r.issues.append(Issue("error", "io", str(e)))
        return r
    expect = expect_dict_version
    if check_dictionary and not expect:
        expect = read_dictionary_version(
            Path(dictionary_sql) if dictionary_sql else None
        )
        if not expect:
            r = validate_hqpcbx_text(
                text,
                path=str(path),
                strict_rows=strict_rows,
                known_tables=known_tables,
            )
            r.ok = False
            r.issues.append(
                Issue(
                    "error",
                    "dictionary_missing",
                    "could not read -- Version: from HQPCBLite_Table_Initialization.sql",
                )
            )
            return r
    return validate_hqpcbx_text(
        text,
        path=str(path),
        expect_dict_version=expect,
        strict_rows=strict_rows,
        known_tables=known_tables,
    )


def _print_human(result: ValidateResult) -> None:
    status = "OK" if result.ok else "FAIL"
    loc = result.path or "<text>"
    print(f"{status}  {loc}")
    if result.file_version:
        print(f"  file_version={result.file_version}  encoding={result.encoding or '-'}")
    if result.dict_version:
        print(f"  dict_version={result.dict_version}")
    print(f"  tables={result.table_count}  rows={result.row_count}")
    for issue in result.issues:
        where = f"L{issue.line}: " if issue.line else ""
        print(f"  [{issue.level}] {issue.code}: {where}{issue.message}")


def main(argv: Optional[Sequence[str]] = None) -> int:
    ap = argparse.ArgumentParser(
        description="Validate HQPCB Lite .hqpcbx plaintext format"
    )
    ap.add_argument("paths", nargs="+", help=".hqpcbx file(s)")
    ap.add_argument(
        "--strict-rows",
        action="store_true",
        help="require each data row field count == column count",
    )
    ap.add_argument(
        "--check-dictionary",
        action="store_true",
        help="require dict_version == ORM SQL -- Version:",
    )
    ap.add_argument(
        "--expect-dict-version",
        default=None,
        help="require this dict_version (overrides auto from SQL if set)",
    )
    ap.add_argument(
        "--dictionary-sql",
        default=None,
        help="path to HQPCBLite_Table_Initialization.sql",
    )
    ap.add_argument("--json", action="store_true", help="print JSON results")
    args = ap.parse_args(list(argv) if argv is not None else None)

    results: List[ValidateResult] = []
    for p in args.paths:
        results.append(
            validate_hqpcbx_file(
                p,
                expect_dict_version=args.expect_dict_version,
                check_dictionary=args.check_dictionary,
                dictionary_sql=args.dictionary_sql,
                strict_rows=args.strict_rows,
            )
        )

    if args.json:
        payload = results[0].to_dict() if len(results) == 1 else [r.to_dict() for r in results]
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        for r in results:
            _print_human(r)
            if len(results) > 1:
                print()

    return 0 if all(r.ok for r in results) else 1


if __name__ == "__main__":
    sys.exit(main())
