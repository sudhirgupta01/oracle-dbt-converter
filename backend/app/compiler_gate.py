import re
import shutil
import subprocess
import tempfile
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

        # Merge existing or injected sources cleanly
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


def detect_ast_cycles(oracle_sql: str) -> dict:
    """Checks Oracle SQL for circular view dependencies using strict grammar rules."""
    edges = {}
    anti_patterns = []

    if "EXECUTE IMMEDIATE" in oracle_sql.upper():
        anti_patterns.append("DYNAMIC_SQL_EXECUTE_IMMEDIATE")
    if "@" in oracle_sql:
        anti_patterns.append("REMOTE_DB_LINK_DETECTED")

    try:
        statements = sqlglot.parse(oracle_sql, read="oracle")
        for stmt in statements:
            if not stmt:
                continue
            target = stmt.find(exp.Create)
            target_name = target.this.name.lower() if target and target.this else "anonymous_block"
            deps = {
                tbl.name.lower()
                for tbl in stmt.find_all(exp.Table)
                if tbl.name and tbl.name.lower() != target_name
            }
            edges[target_name] = list(deps)
    except Exception as exc:
        anti_patterns.append(f"AST_PARSE_WARNING: {str(exc)}")

    cycles = []
    for node, deps in edges.items():
        for dep in deps:
            if node in edges.get(dep, []):
                cycles.append(f"{node} <-> {dep}")

    return {
        "hasLoop": len(cycles) > 0,
        "cycles": list(set(cycles)),
        "edges": edges,
        "antiPatterns": anti_patterns,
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

        # Auto-register any {{ source('schema', 'table') }} missing from YAML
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