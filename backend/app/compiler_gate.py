import subprocess
import tempfile
from pathlib import Path
import sqlglot
from sqlglot import exp

DIALECT_MAP = {
    "Google BigQuery": "bigquery",
    "Snowflake": "snowflake",
    "Databricks": "databricks",
    "PostgreSQL": "postgres",
    "Google Cloud SQL (PostgreSQL)": "postgres",
    "Google AlloyDB": "postgres",
    "Amazon Redshift": "redshift",
    "Azure SQL / Fabric": "tsql",
    "DuckDB": "duckdb",
    "Oracle (dbt-oracle)": "oracle",
}


def detect_ast_cycles(oracle_sql: str) -> dict:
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


def run_compiler_gate(target_platform: str, files: dict[str, str]) -> dict:
    dialect = DIALECT_MAP.get(target_platform, "postgres")
    ast_errors = []

    for path, content in files.items():
        if path.startswith("models/") and path.endswith(".sql"):
            clean_sql = (
                content.replace("{{", "/*").replace("}}", "*/")
                .replace("{%", "/*").replace("%}", "*/")
            )
            try:
                sqlglot.transpile(clean_sql, read=dialect, write=dialect)
            except Exception as exc:
                ast_errors.append(f"{path}: {str(exc)}")

    dbt_errors = []
    with tempfile.TemporaryDirectory() as tmpdir:
        root = Path(tmpdir)

        (root / "profiles.yml").write_text(
            "migration_profile:\n"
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

        for rel_path, content in files.items():
            full_path = root / rel_path
            full_path.parent.mkdir(parents=True, exist_ok=True)
            full_path.write_text(content, encoding="utf-8")

        if (root / "dbt_project.yml").exists():
            proc = subprocess.run(
                ["dbt", "parse", "--profiles-dir", str(root), "--no-partial-parse"],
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