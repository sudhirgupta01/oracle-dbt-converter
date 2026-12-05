import re
import shutil
import subprocess
import tempfile
from collections import defaultdict
from pathlib import Path
import yaml
import sqlglot
from sqlglot import exp

DIALECT_MAP = {
    "Google BigQuery": "bigquery",
    "Snowflake": "snowflake",
    "Databricks SQL": "databricks",
    "PostgreSQL (Self-Managed)": "postgres",
    "Google Cloud SQL (PostgreSQL)": "postgres",
    "Google AlloyDB (PostgreSQL)": "postgres",
    "Google Cloud Spanner": "postgres",
    "Amazon Redshift": "redshift",
    "Microsoft Fabric Warehouse": "tsql",
    "Azure Synapse Analytics": "tsql",
    "SQL Server / Azure SQL": "tsql",
    "Amazon Athena (Trino)": "trino",
    "Apache Spark SQL": "spark",
    "DuckDB (Local / CI)": "duckdb",
    "Oracle (dbt-oracle)": "oracle",
}

PKG_CACHE_DIR = Path(tempfile.gettempdir()) / "dbt_packages_cache"

SIMPLE_TESTS = {
    "unique",
    "not_null",
    "dbt_utils.not_empty_string",
    "dbt_utils.at_least_one",
    "dbt_utils.not_constant",
}

IGNORED_TABLES = {"dual", ""}

SQLPLUS_LINE_RE = re.compile(
    r"(?im)^\s*(?:SET\s+\w+.*|PROMPT\b.*|SPOOL\b.*|SHOW\s+ERR.*|WHENEVER\b.*|"
    r"DEFINE\b.*|UNDEFINE\b.*|ACCEPT\b.*|EXIT\b.*|QUIT\b.*|ALTER\s+SESSION\b.*|/\s*)$"
)

SQL_START_RE = re.compile(
    r"(?is)^(?:"
    r"WITH\b|SELECT\b|INSERT\b|MERGE\b|UPDATE\b|DELETE\b|CURSOR\b|EXECUTE\s+IMMEDIATE\b|"
    r"CREATE\s+(?:OR\s+REPLACE\s+)?(?:FORCE\s+|NOFORCE\s+)?(?:EDITIONABLE\s+|NONEDITIONABLE\s+)?"
    r"(?:GLOBAL\s+TEMPORARY\s+|PRIVATE\s+TEMPORARY\s+)?(?:MATERIALIZED\s+VIEW|VIEW|TABLE)\b"
    r")"
)


def extract_sources_from_sql(sql_texts: list) -> list:
    """Finds all {{ source('schema', 'table') }} calls across SQL files and builds a dbt sources list."""
    grouped = {}
    pattern = re.compile(r"\{\{\s*source\(\s*['\"]([^'\"]+)['\"]\s*,\s*['\"]([^'\"]+)['\"]\s*\)\s*\}\}")
    for text in sql_texts:
        if not text:
            continue
        for src_name, tbl_name in pattern.findall(text):
            grouped.setdefault(src_name.strip(), set()).add(tbl_name.strip())

    return [
        {"name": src, "tables": [{"name": tbl} for tbl in sorted(tbls)]}
        for src, tbls in sorted(grouped.items())
    ]


def _clean_test_entry(entry, valid_models=None):
    """Converts any raw or malformed test entry into strict dbt 1.12 format."""
    if isinstance(entry, str):
        name = entry.strip().rstrip(":").strip()
        return name if name in SIMPLE_TESTS else None

    if not isinstance(entry, dict) or not entry:
        return None

    # Repair 2-key sibling bug: {'dbt_utils.expression_is_true': None, 'expression': '>= 0'}
    if len(entry) > 1:
        none_keys = [k for k, v in entry.items() if v is None]
        if len(none_keys) == 1:
            t_key = none_keys[0]
            rest = {k: v for k, v in entry.items() if k != t_key}
            entry = {t_key: rest}
        else:
            return None

    test_name, raw_body = next(iter(entry.items()))
    test_name = str(test_name).strip().rstrip(":").strip()

    if raw_body is None:
        return test_name if test_name in SIMPLE_TESTS else None

    if not isinstance(raw_body, dict):
        return None

    if "arguments" in raw_body and isinstance(raw_body["arguments"], dict):
        args = dict(raw_body["arguments"])
        cfg = raw_body.get("config") if isinstance(raw_body.get("config"), dict) else None
    else:
        cfg = raw_body.get("config") if isinstance(raw_body.get("config"), dict) else None
        args = {k: v for k, v in raw_body.items() if k not in ("config", "arguments")}

    if test_name in SIMPLE_TESTS:
        if not args and not cfg:
            return test_name
        body = {}
        if args:
            body["arguments"] = args
        if cfg:
            body["config"] = cfg
        return {test_name: body}

    if test_name == "accepted_values":
        if not isinstance(args.get("values"), list) or len(args["values"]) == 0:
            return None
    elif test_name == "relationships":
        if not args.get("to") or not args.get("field"):
            return None
        ref_match = re.search(r"ref\(\s*['\"]([^'\"]+)['\"]\s*\)", str(args["to"]))
        if ref_match and valid_models and ref_match.group(1) not in valid_models:
            return None
    elif test_name == "dbt_utils.expression_is_true":
        expr = str(args.get("expression", "")).strip()
        if not expr:
            return None
        args = {"expression": expr}
    elif test_name == "dbt_utils.unique_combination_of_columns":
        if not isinstance(args.get("combination_of_columns"), list) or not args["combination_of_columns"]:
            return None
    elif test_name == "dbt_utils.accepted_range":
        if "min_value" not in args and "max_value" not in args:
            return None
    else:
        return None

    out_body = {"arguments": args}
    if cfg:
        out_body["config"] = cfg
    return {test_name: out_body}


def _parse_flattened_yaml_to_dict(raw_yaml: str, fallback_model_name: str) -> dict:
    """Fallback parser when LLM strips leading spaces before '-' list items."""
    models = []
    current_model = None
    current_col = None
    current_test_dict = None
    current_list_key = None
    scope = "root"

    for raw_line in raw_yaml.replace("\r\n", "\n").split("\n"):
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#") or stripped.startswith("version:"):
            continue

        if stripped == "models:":
            scope = "model"
            current_col = None
            current_test_dict = None
            current_list_key = None
            continue

        if stripped == "columns:":
            scope = "columns"
            current_col = None
            current_test_dict = None
            current_list_key = None
            continue

        if stripped in ("tests:", "data_tests:"):
            scope = "col_tests" if current_col is not None else "model_tests"
            current_test_dict = None
            current_list_key = None
            continue

        if re.match(r"^-\s+name\s*:", stripped):
            val = stripped.split(":", 1)[1].strip().strip("'\"")
            current_test_dict = None
            current_list_key = None
            if scope == "model":
                current_model = {"name": val or fallback_model_name, "columns": [], "tests": []}
                models.append(current_model)
                current_col = None
            else:
                scope = "columns"
                if current_model is None:
                    current_model = {"name": fallback_model_name, "columns": [], "tests": []}
                    models.append(current_model)
                current_col = {"name": val, "tests": []}
                current_model["columns"].append(current_col)
            continue

        if stripped.startswith("description:"):
            desc = stripped.split(":", 1)[1].strip().strip("'\"")
            if scope == "columns" and current_col is not None:
                current_col["description"] = desc
            elif scope == "model" and current_model is not None:
                current_model["description"] = desc
            continue

        if scope in ("col_tests", "model_tests"):
            if current_model is None:
                current_model = {"name": fallback_model_name, "columns": [], "tests": []}
                models.append(current_model)
            target_tests = (
                current_col["tests"]
                if (scope == "col_tests" and current_col is not None)
                else current_model["tests"]
            )

            if stripped.startswith("- "):
                item = stripped[2:].strip()
                is_known_test = bool(
                    re.match(r"^(unique|not_null|accepted_values|relationships|dbt_utils\.)", item)
                )
                if current_test_dict is not None and current_list_key and not is_known_test and ":" not in item:
                    t_key = next(iter(current_test_dict))
                    current_test_dict[t_key].setdefault(current_list_key, []).append(item.strip("'\""))
                    continue

                current_list_key = None
                if ":" in item:
                    t_name, rest = item.split(":", 1)
                    t_name = t_name.strip()
                    rest = rest.strip()
                    if not rest:
                        if t_name in SIMPLE_TESTS:
                            target_tests.append(t_name)
                            current_test_dict = None
                        else:
                            current_test_dict = {t_name: {}}
                            target_tests.append(current_test_dict)
                    else:
                        try:
                            loaded = yaml.safe_load(f"{t_name}: {rest}")
                            if isinstance(loaded, dict):
                                target_tests.append(loaded)
                        except Exception:
                            pass
                        current_test_dict = None
                else:
                    target_tests.append(item)
                    current_test_dict = None
                continue

            if current_test_dict is not None and ":" in stripped:
                k, v = stripped.split(":", 1)
                k = k.strip()
                v = v.strip()
                t_key = next(iter(current_test_dict))
                if k in ("arguments", "config") and not v:
                    continue
                if not v:
                    current_test_dict[t_key][k] = []
                    current_list_key = k
                else:
                    current_list_key = None
                    try:
                        parsed_v = yaml.safe_load(v)
                    except Exception:
                        parsed_v = v.strip("'\"")
                    current_test_dict[t_key][k] = parsed_v

    if not models:
        models = [{"name": fallback_model_name}]
    return {"version": 2, "models": models}


def sanitize_dbt_schema_yaml(
    raw_yaml: str,
    fallback_model_name: str = "stg_oracle_model",
    valid_models=None,
    sources_block=None,
) -> str:
    """Guarantees 100% valid dbt 1.12 schema.yml serialized via PyYAML safe_dump."""
    try:
        parsed = None
        if raw_yaml and raw_yaml.strip():
            try:
                candidate = yaml.safe_load(raw_yaml)
                if isinstance(candidate, dict) and isinstance(candidate.get("models"), list):
                    parsed = candidate
            except Exception:
                parsed = None

            if parsed is None:
                parsed = _parse_flattened_yaml_to_dict(raw_yaml, fallback_model_name)
        else:
            parsed = {"version": 2, "models": [{"name": fallback_model_name}]}

        clean_doc = {"version": 2}

        merged_sources = {}
        for src_list in (parsed.get("sources") or [], sources_block or []):
            if not isinstance(src_list, list):
                continue
            for src in src_list:
                if not isinstance(src, dict) or not src.get("name"):
                    continue
                s_name = str(src["name"]).strip()
                tbl_set = merged_sources.setdefault(s_name, set())
                for tbl in src.get("tables") or []:
                    if isinstance(tbl, dict) and tbl.get("name"):
                        tbl_set.add(str(tbl["name"]).strip())

        if merged_sources:
            clean_doc["sources"] = [
                {"name": s, "tables": [{"name": t} for t in sorted(tbls)]}
                for s, tbls in sorted(merged_sources.items())
            ]

        clean_models = []
        for m in parsed.get("models") or []:
            if not isinstance(m, dict):
                continue
            m_out = {"name": str(m.get("name") or fallback_model_name).strip()}
            if m.get("description"):
                m_out["description"] = str(m["description"]).strip()

            raw_m_tests = m.get("tests") or m.get("data_tests") or []
            if isinstance(raw_m_tests, list):
                cleaned_m_tests = [
                    ct for ct in (_clean_test_entry(t, valid_models) for t in raw_m_tests) if ct is not None
                ]
                if cleaned_m_tests:
                    m_out["tests"] = cleaned_m_tests

            clean_cols = []
            for col in m.get("columns") or []:
                if not isinstance(col, dict) or not col.get("name"):
                    continue
                c_out = {"name": str(col["name"]).strip()}
                if col.get("description"):
                    c_out["description"] = str(col["description"]).strip()

                raw_c_tests = col.get("tests") or col.get("data_tests") or []
                if isinstance(raw_c_tests, list):
                    cleaned_c_tests = []
                    seen_simple = set()
                    for t in raw_c_tests:
                        ct = _clean_test_entry(t, valid_models)
                        if ct is None:
                            continue
                        if isinstance(ct, str):
                            if ct in seen_simple:
                                continue
                            seen_simple.add(ct)
                        cleaned_c_tests.append(ct)
                    if cleaned_c_tests:
                        c_out["tests"] = cleaned_c_tests
                clean_cols.append(c_out)

            if clean_cols:
                m_out["columns"] = clean_cols
            clean_models.append(m_out)

        if not clean_models:
            clean_models = [{"name": fallback_model_name}]
        clean_doc["models"] = clean_models

        return yaml.safe_dump(clean_doc, sort_keys=False, default_flow_style=False, indent=2)
    except Exception:
        fallback_doc = {"version": 2}
        if sources_block:
            fallback_doc["sources"] = sources_block
        fallback_doc["models"] = [{"name": fallback_model_name}]
        return yaml.safe_dump(fallback_doc, sort_keys=False, default_flow_style=False, indent=2)


def _prepare_sql_for_ast(content: str) -> str:
    """Replaces dbt Jinja tags with valid SQL placeholders so sqlglot can verify SQL grammar."""
    cleaned = re.sub(r"\{\{\s*config\s*\([\s\S]*?\)\s*\}\}", "", content, flags=re.IGNORECASE)
    cleaned = re.sub(
        r"\{%\s*if\s+is_incremental\(\)[\s\S]*?\{%\s*endif\s*%\}",
        "",
        cleaned,
        flags=re.IGNORECASE,
    )
    cleaned = re.sub(r"\{%[\s\S]*?%\}", "", cleaned)
    cleaned = re.sub(r"\{\{[\s\S]*?\}\}", "__dbt_ref__", cleaned)
    return cleaned.strip()


# ---------------------------------------------------------------------------
# Universal Deterministic Oracle SQL / PL/SQL DAG & Cycle Analyzer
# ---------------------------------------------------------------------------

def _normalize_obj_name(raw: str) -> str:
    if not raw:
        return ""
    cleaned = raw.strip().strip('"').strip("'").strip("`")
    if "@" in cleaned:
        cleaned = cleaned.split("@", 1)[0]
    if "." in cleaned:
        cleaned = cleaned.split(".")[-1]
    cleaned = cleaned.strip().strip('"').strip("'").lower()
    return "" if cleaned in IGNORED_TABLES else cleaned


def _strip_comments_preserve_strings(sql: str) -> str:
    """Removes -- and /* */ comments without corrupting quoted strings."""
    out = []
    i, n = 0, len(sql)
    in_single = False
    while i < n:
        ch = sql[i]
        nxt = sql[i + 1] if i + 1 < n else ""
        if in_single:
            out.append(ch)
            if ch == "'" and nxt == "'":
                out.append(nxt)
                i += 2
                continue
            if ch == "'":
                in_single = False
            i += 1
            continue
        if ch == "'":
            in_single = True
            out.append(ch)
            i += 1
        elif ch == "-" and nxt == "-":
            while i < n and sql[i] != "\n":
                i += 1
        elif ch == "/" and nxt == "*":
            i += 2
            while i + 1 < n and not (sql[i] == "*" and sql[i + 1] == "/"):
                i += 1
            i += 2
            out.append(" ")
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _split_sql_statements(sql: str) -> list:
    """Quote-aware semicolon splitter."""
    stmts = []
    buf = []
    i, n = 0, len(sql)
    in_single = False
    while i < n:
        ch = sql[i]
        nxt = sql[i + 1] if i + 1 < n else ""
        if in_single:
            buf.append(ch)
            if ch == "'" and nxt == "'":
                buf.append(nxt)
                i += 2
                continue
            if ch == "'":
                in_single = False
            i += 1
            continue
        if ch == "'":
            in_single = True
            buf.append(ch)
        elif ch == ";":
            chunk = "".join(buf).strip()
            if chunk:
                stmts.append(chunk)
            buf = []
        else:
            buf.append(ch)
        i += 1
    tail = "".join(buf).strip()
    if tail:
        stmts.append(tail)
    return stmts


def _extract_tables_from_node(node, exclude_ctes: set) -> set:
    tables = set()
    if node is None:
        return tables
    for tbl in node.find_all(exp.Table):
        name = _normalize_obj_name(tbl.name)
        if name and name not in exclude_ctes:
            tables.add(name)
    return tables


def _extract_target_name(node) -> str:
    if node is None:
        return ""
    if isinstance(node, exp.Schema):
        node = node.this
    if isinstance(node, exp.Table):
        return _normalize_obj_name(node.name)
    if isinstance(node, exp.Identifier):
        return _normalize_obj_name(node.name)
    return ""


def _regex_fallback_lineage(stmt: str) -> list:
    """Deterministic fallback for Oracle-specific syntax (INSERT ALL/FIRST, PIVOT, MODEL)."""
    results = []
    ctes = {
        _normalize_obj_name(m)
        for m in re.findall(r"(?i)(?:WITH|,)\s+([a-zA-Z0-9_$\"]+)\s+AS\s*\(", stmt)
    }

    source_tables = {
        _normalize_obj_name(m)
        for m in re.findall(
            r"(?i)\b(?:FROM|JOIN|USING)\s+([a-zA-Z0-9_$.@\"]+)(?!\s*\()", stmt
        )
    }
    for from_clause in re.findall(
        r"(?is)\bFROM\s+([\s\S]+?)(?:\bWHERE\b|\bGROUP\s+BY\b|\bORDER\s+BY\b|\bHAVING\b|\bCONNECT\s+BY\b|\bUNION\b|\)|$)",
        stmt,
    ):
        for part in from_clause.split(","):
            tokens = re.findall(r"[a-zA-Z0-9_$.@\"]+", part.strip())
            if tokens and tokens[0].upper() not in {"SELECT", "LATERAL", "TABLE", "XMLTABLE", "JSON_TABLE"}:
                name = _normalize_obj_name(tokens[0])
                if name:
                    source_tables.add(name)

    source_tables = {t for t in source_tables if t and t not in ctes}

    if re.match(r"(?is)^CREATE\s+(?:OR\s+REPLACE\s+)?(?:FORCE\s+|NOFORCE\s+)?(?:MATERIALIZED\s+VIEW|VIEW)\s+([a-zA-Z0-9_$.\"]+)", stmt):
        m = re.match(r"(?is)^CREATE\s+(?:OR\s+REPLACE\s+)?(?:FORCE\s+|NOFORCE\s+)?(?:MATERIALIZED\s+VIEW|VIEW)\s+([a-zA-Z0-9_$.\"]+)", stmt)
        tgt = _normalize_obj_name(m.group(1))
        if tgt:
            results.append((tgt, source_tables))
    elif re.match(r"(?is)^CREATE\s+(?:GLOBAL\s+TEMPORARY\s+|PRIVATE\s+TEMPORARY\s+)?TABLE\s+([a-zA-Z0-9_$.\"]+)", stmt):
        m = re.match(r"(?is)^CREATE\s+(?:GLOBAL\s+TEMPORARY\s+|PRIVATE\s+TEMPORARY\s+)?TABLE\s+([a-zA-Z0-9_$.\"]+)", stmt)
        tgt = _normalize_obj_name(m.group(1))
        if tgt and "SELECT" in stmt.upper():
            results.append((tgt, source_tables))
    elif re.match(r"(?is)^MERGE\s+INTO\s+([a-zA-Z0-9_$.\"]+)", stmt):
        m = re.match(r"(?is)^MERGE\s+INTO\s+([a-zA-Z0-9_$.\"]+)", stmt)
        tgt = _normalize_obj_name(m.group(1))
        if tgt:
            results.append((tgt, source_tables))
    elif re.match(r"(?is)^INSERT\s+(?:ALL|FIRST)\b", stmt):
        tgts = [_normalize_obj_name(t) for t in re.findall(r"(?i)\bINTO\s+([a-zA-Z0-9_$.\"]+)", stmt)]
        for tgt in dict.fromkeys(t for t in tgts if t):
            results.append((tgt, source_tables))
    elif re.match(r"(?is)^INSERT\s+INTO\s+([a-zA-Z0-9_$.\"]+)", stmt):
        m = re.match(r"(?is)^INSERT\s+INTO\s+([a-zA-Z0-9_$.\"]+)", stmt)
        tgt = _normalize_obj_name(m.group(1))
        if tgt:
            results.append((tgt, source_tables))
    elif re.match(r"(?is)^UPDATE\s+([a-zA-Z0-9_$.\"]+)", stmt):
        m = re.match(r"(?is)^UPDATE\s+([a-zA-Z0-9_$.\"]+)", stmt)
        tgt = _normalize_obj_name(m.group(1))
        if tgt:
            results.append((tgt, source_tables - {tgt}))
    elif re.match(r"(?is)^DELETE\s+(?:FROM\s+)?([a-zA-Z0-9_$.\"]+)", stmt):
        m = re.match(r"(?is)^DELETE\s+(?:FROM\s+)?([a-zA-Z0-9_$.\"]+)", stmt)
        tgt = _normalize_obj_name(m.group(1))
        if tgt and (source_tables - {tgt}):
            results.append((tgt, source_tables - {tgt}))

    return results


def _parse_single_oracle_stmt(stmt: str, flags: list) -> list:
    """Extracts (target, upstream_sources_set) tuples from a single SQL statement."""
    if re.match(r"(?is)^INSERT\s+(?:ALL|FIRST)\b", stmt):
        flags.append("ORACLE_MULTI_TABLE_INSERT_DETECTED")
        return _regex_fallback_lineage(stmt)

    try:
        ast = sqlglot.parse_one(stmt, read="oracle")
    except Exception as exc:
        fallback = _regex_fallback_lineage(stmt)
        if fallback:
            flags.append("REGEX_LINEAGE_FALLBACK_USED")
            return fallback
        flags.append(f"AST_PARSE_WARNING: {str(exc).splitlines()[0]}")
        return []

    cte_names = {_normalize_obj_name(c.alias) for c in ast.find_all(exp.CTE) if c.alias}
    results = []

    if isinstance(ast, exp.Create):
        tgt = _extract_target_name(ast.this)
        kind = str(ast.args.get("kind") or "").upper()
        sources = _extract_tables_from_node(ast.expression, cte_names)
        if tgt and (sources or "VIEW" in kind):
            results.append((tgt, sources))

    elif isinstance(ast, exp.Merge):
        tgt = _extract_target_name(ast.this)
        sources = set()
        using_node = ast.args.get("using")
        if using_node is not None:
            sources |= _extract_tables_from_node(using_node, cte_names)
        for when_node in ast.args.get("whens") or []:
            for subq in when_node.find_all((exp.Select, exp.Subquery)):
                sources |= _extract_tables_from_node(subq, cte_names)
        if tgt:
            results.append((tgt, sources))

    elif isinstance(ast, exp.Insert):
        tgt = _extract_target_name(ast.this)
        sources = _extract_tables_from_node(ast.expression, cte_names)
        if tgt:
            results.append((tgt, sources))

    elif isinstance(ast, exp.Update):
        tgt = _extract_target_name(ast.this)
        sources = set()
        for arg_key in ("from", "from_", "joins", "where", "expressions"):
            arg_val = ast.args.get(arg_key)
            if isinstance(arg_val, list):
                for item in arg_val:
                    sources |= _extract_tables_from_node(item, cte_names)
            elif isinstance(arg_val, exp.Expression):
                sources |= _extract_tables_from_node(arg_val, cte_names)
        if tgt:
            results.append((tgt, sources))

    elif isinstance(ast, exp.Delete):
        tgt = _extract_target_name(ast.this)
        sources = _extract_tables_from_node(ast.args.get("where"), cte_names)
        if tgt and sources:
            results.append((tgt, sources))

    elif isinstance(ast, (exp.Select, exp.Union)):
        sources = _extract_tables_from_node(ast, cte_names)
        if sources:
            results.append(("__standalone_select__", sources))

    return results


def _unwrap_plsql_prefix(chunk: str, cursor_sources: dict, loop_stack: list, flags: list):
    """Strips PL/SQL procedural wrappers (PROCEDURE/PACKAGE/TRIGGER/BEGIN/IF/LOOP) to expose inner SQL."""
    text = chunk.strip()

    if re.match(r"(?is)^END\s+LOOP\b", text):
        if loop_stack:
            loop_stack.pop()
        return "", set()

    for _ in range(15):
        text = text.strip()
        if not text or SQL_START_RE.match(text):
            break

        # Strip <<label>>
        m = re.match(r"(?is)^<<\s*\w+\s*>>\s*", text)
        if m:
            text = text[m.end():]
            continue

        # Trigger header
        m = re.match(
            r"(?is)^CREATE\s+(?:OR\s+REPLACE\s+)?(?:EDITIONABLE\s+|NONEDITIONABLE\s+)?TRIGGER\b[\s\S]*?(?=\b(?:DECLARE|BEGIN)\b)",
            text,
        )
        if m:
            flags.append("PLSQL_TRIGGER_DETECTED")
            text = text[m.end():]
            continue

        # Procedure / Function / Package header (standalone or nested inside PACKAGE BODY)
        m = re.match(
            r"(?is)^(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:EDITIONABLE\s+|NONEDITIONABLE\s+)?)?"
            r"(?:PROCEDURE|FUNCTION|PACKAGE(?:\s+BODY)?)\b[\s\S]*?\b(?:AS|IS)\b\s*",
            text,
        )
        if m:
            flags.append("PLSQL_PROCEDURAL_BLOCK_UNWRAPPED")
            text = text[m.end():]
            continue

        # FOR rec IN (SELECT ...) LOOP
        m = re.match(r"(?is)^FOR\s+\w+\s+IN\s*\(([\s\S]*?)\)\s*LOOP\s*", text)
        if m:
            inner_deps = _parse_single_oracle_stmt(m.group(1).strip(), flags)
            srcs = set()
            for _, s in inner_deps:
                srcs |= s
            loop_stack.append(srcs)
            flags.append("PLSQL_CURSOR_LOOP_DETECTED")
            text = text[m.end():]
            continue

        # FOR rec IN cursor_name LOOP
        m = re.match(r"(?is)^FOR\s+\w+\s+IN\s+(\w+)(?:\([^)]*\))?\s*LOOP\s*", text)
        if m:
            cname = m.group(1).lower()
            loop_stack.append(set(cursor_sources.get(cname, set())))
            flags.append("PLSQL_CURSOR_LOOP_DETECTED")
            text = text[m.end():]
            continue

        # WHILE ... LOOP
        m = re.match(r"(?is)^WHILE\b[\s\S]*?\bLOOP\b\s*", text)
        if m:
            loop_stack.append(set())
            text = text[m.end():]
            continue

        # IF / ELSIF / WHEN ... THEN
        m = re.match(r"(?is)^(?:ELSIF|IF|WHEN)\b[\s\S]*?\bTHEN\b\s*", text)
        if m:
            text = text[m.end():]
            continue

        # Block keywords
        m = re.match(r"(?is)^(?:DECLARE|BEGIN|ELSE|LOOP|EXCEPTION)\b\s*", text)
        if m:
            text = text[m.end():]
            continue

        break

    inherited = set()
    for s in loop_stack:
        inherited |= s
    return text, inherited


def _find_all_cycles(edges: dict) -> list:
    """Detects 2-node loops, multi-hop cycles (A -> B -> C -> A), and self-referencing DML (A -> A)."""
    formatted_cycles = []
    seen_canonical = set()

    # 1. Self-referencing loops (e.g., MERGE/INSERT reading from same target table)
    for node in sorted(edges.keys()):
        if node in edges[node]:
            formatted_cycles.append(f"{node} -> {node} (self-referencing DML)")

    # 2. Multi-node simple cycles via DFS
    nodes = sorted(edges.keys())

    def dfs(start: str, current: str, path: list, visited: set):
        for nxt in sorted(edges.get(current, [])):
            if nxt == current:
                continue
            if nxt == start and len(path) >= 2:
                min_idx = path.index(min(path))
                canonical = tuple(path[min_idx:] + path[:min_idx])
                if canonical not in seen_canonical:
                    seen_canonical.add(canonical)
                    if len(path) == 2:
                        formatted_cycles.append(f"{path[0]} <-> {path[1]}")
                    else:
                        formatted_cycles.append(" -> ".join(path + [start]))
            elif nxt not in visited and nxt in edges:
                visited.add(nxt)
                dfs(start, nxt, path + [nxt], visited)
                visited.remove(nxt)

    for node in nodes:
        dfs(node, node, [node], {node})

    return formatted_cycles


def detect_ast_cycles(oracle_sql: str) -> dict:
    """Universal deterministic Oracle SQL / PL/SQL dependency & cycle detector."""
    if not oracle_sql or not oracle_sql.strip():
        return {"hasLoop": False, "cycles": [], "edges": {}, "antiPatterns": []}

    cleaned = _strip_comments_preserve_strings(oracle_sql)
    cleaned = SQLPLUS_LINE_RE.sub("", cleaned)

    anti_patterns = []
    if re.search(r"(?i)\bEXECUTE\s+IMMEDIATE\b", cleaned):
        anti_patterns.append("DYNAMIC_SQL_EXECUTE_IMMEDIATE")
    # Flag Oracle DB links (table@dblink) outside quoted string literals
    no_strings = re.sub(r"'(?:[^']|'')*'", "", cleaned)
    if re.search(r"[a-zA-Z0-9_\"]@[a-zA-Z0-9_]", no_strings):
        anti_patterns.append("REMOTE_DB_LINK_DETECTED")

    chunks = _split_sql_statements(cleaned)
    edges_set = defaultdict(set)
    cursor_sources = {}
    loop_stack = []
    standalone_reads = set()

    for chunk in chunks:
        stripped = chunk.strip()
        if not stripped:
            continue

        if re.match(r"(?is)^(?:COMMIT|ROLLBACK|SAVEPOINT)\b", stripped):
            anti_patterns.append("TRANSACTION_CONTROL_COMMIT_ROLLBACK")
            continue

        if re.match(r"(?is)^(?:END(?:\s+(?:IF|CASE|[a-zA-Z0-9_$\"]+))?|DBMS_OUTPUT\.|RAISE\b|NULL\b|CLOSE\b|OPEN\b|FETCH\b)", stripped):
            continue

        stmt, inherited_sources = _unwrap_plsql_prefix(
            stripped, cursor_sources, loop_stack, anti_patterns
        )
        if not stmt:
            continue

        # Track CURSOR declarations for downstream loop lineage
        m_cur = re.match(r"(?is)^CURSOR\s+(\w+)(?:\([^)]*\))?\s+IS\s+([\s\S]+)$", stmt)
        if m_cur:
            cname = m_cur.group(1).lower()
            c_deps = _parse_single_oracle_stmt(m_cur.group(2).strip(), anti_patterns)
            c_srcs = set()
            for _, s in c_deps:
                c_srcs |= s
            cursor_sources[cname] = c_srcs
            continue

        # Unwrap EXECUTE IMMEDIATE '...'
        m_dyn = re.match(r"(?is)^EXECUTE\s+IMMEDIATE\s+'((?:[^']|'')+)'", stmt)
        if m_dyn:
            dyn_sql = m_dyn.group(1).replace("''", "'")
            parsed_items = _parse_single_oracle_stmt(dyn_sql, anti_patterns)
        elif SQL_START_RE.match(stmt):
            parsed_items = _parse_single_oracle_stmt(stmt, anti_patterns)
        else:
            # Skip PL/SQL variable declarations / assignments cleanly
            continue

        for tgt, srcs in parsed_items:
            if tgt == "__standalone_select__":
                standalone_reads |= srcs
                continue
            edges_set[tgt] |= srcs | inherited_sources

    edges = {k: sorted(v) for k, v in sorted(edges_set.items())}
    if not edges and standalone_reads:
        edges["query_output"] = sorted(standalone_reads)

    cycles = _find_all_cycles(edges)
    unique_flags = list(dict.fromkeys(anti_patterns))

    return {
        "hasLoop": len(cycles) > 0,
        "cycles": cycles,
        "edges": edges,
        "antiPatterns": unique_flags,
    }


def run_compiler_gate(target_platform: str, files: dict) -> dict:
    """Validates generated dbt files using sqlglot grammar + `dbt deps` + `dbt parse`."""
    dialect = DIALECT_MAP.get(target_platform, "postgres")
    ast_errors = []

    valid_models = {
        Path(p).stem for p in files.keys() if p.endswith(".sql") and not p.startswith("tests/")
    }

    for path, content in files.items():
        if path.endswith(".sql") and not path.startswith("tests/"):
            clean_sql = _prepare_sql_for_ast(content)
            if not clean_sql:
                continue
            try:
                sqlglot.transpile(clean_sql, read=dialect, write=dialect)
            except Exception as exc:
                ast_errors.append(f"{path}: {str(exc)}")

    dbt_errors = []
    with tempfile.TemporaryDirectory() as tmpdir:
        root = Path(tmpdir)

        dbt_proj_text = files.get("dbt_project.yml", "")
        profile_match = re.search(r"profile:\s*['\"]?([^'\"\s]+)['\"]?", dbt_proj_text)
        profile_name = profile_match.group(1) if profile_match else "migration_profile"

        model_path_match = re.search(r"model-paths:\s*\[\s*['\"]([^'\"]+)['\"]", dbt_proj_text)
        model_root_dir = model_path_match.group(1) if model_path_match else "models"

        (root / "profiles.yml").write_text(
            f"{profile_name}:\n"
            "  target: dev\n"
            "  outputs:\n"
            "    dev:\n"
            "      type: postgres\n"
            "      host: localhost\n"
            "      user: stub\n"
            "      pass: stub\n"
            "      port: 5432\n"
            "      dbname: stub\n"
            "      schema: analytics\n",
            encoding="utf-8",
        )

        declared_sources = {}
        needs_dbt_utils = False

        for rel_path, content in files.items():
            out_content = content
            if Path(rel_path).name.startswith("schema_") and rel_path.endswith(".yml"):
                fallback_name = Path(rel_path).stem.replace("schema_", "")
                out_content = sanitize_dbt_schema_yaml(content, fallback_name, valid_models)
                try:
                    loaded_yml = yaml.safe_load(out_content) or {}
                    for src in loaded_yml.get("sources") or []:
                        s_set = declared_sources.setdefault(src["name"], set())
                        for tbl in src.get("tables") or []:
                            s_set.add(tbl["name"])
                except Exception:
                    pass

            if "dbt_utils." in out_content:
                needs_dbt_utils = True

            full_path = root / rel_path
            full_path.parent.mkdir(parents=True, exist_ok=True)
            full_path.write_text(out_content, encoding="utf-8")

        all_sql_sources = extract_sources_from_sql(
            [c for p, c in files.items() if p.endswith(".sql")]
        )
        missing_sources = []
        for src in all_sql_sources:
            existing_tbls = declared_sources.get(src["name"], set())
            missing_tbls = [t for t in src["tables"] if t["name"] not in existing_tbls]
            if missing_tbls:
                missing_sources.append({"name": src["name"], "tables": missing_tbls})

        if missing_sources:
            auto_src_path = root / model_root_dir / "_auto_sources.yml"
            auto_src_path.parent.mkdir(parents=True, exist_ok=True)
            auto_src_path.write_text(
                yaml.safe_dump(
                    {"version": 2, "sources": missing_sources},
                    sort_keys=False,
                    default_flow_style=False,
                    indent=2,
                ),
                encoding="utf-8",
            )

        if needs_dbt_utils and not (root / "packages.yml").exists():
            (root / "packages.yml").write_text(
                "packages:\n  - package: dbt-labs/dbt_utils\n    version: ['>=1.1.1', '<2.0.0']\n",
                encoding="utf-8",
            )

        if (root / "dbt_project.yml").exists():
            if (root / "packages.yml").exists():
                if PKG_CACHE_DIR.exists() and any(PKG_CACHE_DIR.iterdir()):
                    shutil.copytree(PKG_CACHE_DIR, root / "dbt_packages", dirs_exist_ok=True)
                else:
                    deps_proc = subprocess.run(
                        ["dbt", "deps", "--profiles-dir", str(root), "--no-use-colors"],
                        cwd=str(root),
                        capture_output=True,
                        text=True,
                        timeout=45,
                    )
                    if deps_proc.returncode == 0 and (root / "dbt_packages").exists():
                        shutil.copytree(root / "dbt_packages", PKG_CACHE_DIR, dirs_exist_ok=True)

            proc = subprocess.run(
                [
                    "dbt",
                    "parse",
                    "--profiles-dir",
                    str(root),
                    "--no-partial-parse",
                    "--no-use-colors",
                ],
                cwd=str(root),
                capture_output=True,
                text=True,
                timeout=30,
            )
            if proc.returncode != 0:
                dbt_errors.append(proc.stdout.strip() or proc.stderr.strip())

    passed = len(ast_errors) == 0 and len(dbt_errors) == 0
    return {
        "compilerGatePassed": passed,
        "targetDialect": dialect,
        "astErrors": ast_errors,
        "dbtParseErrors": dbt_errors,
        "staticAuditStatus": "PASSED (sqlglot + dbt parse verified)" if passed else "COMPILER_DRIFT_DETECTED",
    }
