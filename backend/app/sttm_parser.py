import csv
import io
import json
import re
import openpyxl
from fastapi import HTTPException

HEADER_ALIASES = {
    "target_model": ["target_model", "target_table", "target_entity", "model_name", "mart_table", "target_object"],
    "target_layer": ["target_layer", "layer", "dbt_layer", "model_layer"],
    "target_column": ["target_column", "target_field", "column_name", "target_attribute", "target_col"],
    "data_type": ["data_type", "target_data_type", "target_type", "type", "datatype"],
    "source_schema": ["source_schema", "source_system", "raw_schema", "src_schema", "schema"],
    "source_table": ["source_table", "source_object", "source_entity", "src_table", "raw_table"],
    "source_column": ["source_column", "source_field", "src_column", "src_col", "source_attribute"],
    "transformation": [
        "transformation", "transformation_rule", "transformation_logic",
        "mapping_rule", "mapping_logic", "business_rule", "sql_expression", "expression", "logic",
    ],
    "join_filter": ["join_condition", "join_rule", "join_filter", "filter_condition", "where_clause", "join_key"],
    "validation": ["validation", "validation_rule", "dq_rule", "data_quality", "tests", "dbt_tests", "constraints"],
}


def _norm_header(val: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", str(val or "").strip().lower()).strip("_")


def _match_columns(header_row: list[str]) -> dict[str, int]:
    col_map = {}
    normalized = [_norm_header(h) for h in header_row]
    for canonical, aliases in HEADER_ALIASES.items():
        for idx, col_name in enumerate(normalized):
            if col_name in aliases:
                col_map[canonical] = idx
                break
    return col_map


def _extract_rows_from_file(filename: str, raw_bytes: bytes) -> list[list[str]]:
    lower_name = filename.lower()
    if lower_name.endswith(".xlsx"):
        wb = openpyxl.load_workbook(io.BytesIO(raw_bytes), data_only=True)
        sheet = wb.active
        for name in wb.sheetnames:
            if any(k in name.lower() for k in ("sttm", "map", "spec", "model")):
                sheet = wb[name]
                break
        rows = [
            ["" if cell is None else str(cell).strip() for cell in row]
            for row in sheet.iter_rows(values_only=True)
        ]
        wb.close()
        return rows

    if lower_name.endswith(".csv"):
        text = raw_bytes.decode("utf-8-sig", errors="replace")
        return [[cell.strip() for cell in row] for row in csv.reader(io.StringIO(text))]

    raise HTTPException(status_code=400, detail="Unsupported file format. Upload a .csv or .xlsx STTM file.")


def parse_sttm_bytes(filename: str, raw_bytes: bytes) -> dict:
    if len(raw_bytes) > 10 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="STTM file exceeds 10 MB limit.")

    rows = _extract_rows_from_file(filename, raw_bytes)
    if not rows:
        raise HTTPException(status_code=400, detail="Uploaded STTM spreadsheet is empty.")

    header_idx = None
    col_map = {}
    for idx in range(min(10, len(rows))):
        candidate = _match_columns(rows[idx])
        if "target_column" in candidate and ("source_table" in candidate or "transformation" in candidate):
            header_idx = idx
            col_map = candidate
            break

    if header_idx is None:
        raise HTTPException(
            status_code=400,
            detail=(
                "Could not find STTM headers. Include columns such as: "
                "Target Model, Target Layer, Target Column, Source Schema, Source Table, "
                "Source Column, Transformation Rule, Validation Rule."
            ),
        )

    def _cell(row: list[str], key: str, default: str = "") -> str:
        pos = col_map.get(key)
        if pos is None or pos >= len(row):
            return default
        return row[pos].strip() or default

    grouped_models = {}
    all_sources = set()
    valid_row_count = 0

    for row in rows[header_idx + 1 :]:
        if not any(row):
            continue
        tgt_col = _cell(row, "target_column")
        if not tgt_col:
            continue

        valid_row_count += 1
        raw_model = _cell(row, "target_model", "mart_sttm_output")
        tgt_model = re.sub(r"[^a-z0-9_]", "_", raw_model.lower()).strip("_") or "mart_sttm_output"
        raw_layer = _cell(row, "target_layer", "marts").lower()
        tgt_layer = raw_layer if raw_layer in ("staging", "intermediate", "marts") else "marts"

        src_schema = re.sub(r"[^a-z0-9_]", "_", _cell(row, "source_schema", "raw").lower()).strip("_") or "raw"
        src_table_raw = _cell(row, "source_table")
        src_table = re.sub(r"[^a-z0-9_]", "_", src_table_raw.lower()).strip("_") if src_table_raw else ""
        src_col = _cell(row, "source_column")
        dtype = _cell(row, "data_type", "VARCHAR")
        expr = _cell(row, "transformation", src_col or tgt_col)
        join_flt = _cell(row, "join_filter")
        dq_rule = _cell(row, "validation")

        model_entry = grouped_models.setdefault(
            tgt_model,
            {"layer": tgt_layer, "sources": set(), "joins": set(), "columns": []},
        )
        if src_table:
            model_entry["sources"].add(f"{src_schema}.{src_table}")
            all_sources.add(f"{src_schema}.{src_table}")
        if join_flt:
            model_entry["joins"].add(join_flt)

        model_entry["columns"].append(
            {
                "target_column": tgt_col.lower(),
                "data_type": dtype,
                "source_ref": f"{src_schema}.{src_table}.{src_col}".strip(".") if src_table else src_col,
                "transformation": expr,
                "validation": dq_rule,
            }
        )

    if valid_row_count == 0:
        raise HTTPException(status_code=400, detail="No valid mapping rows found under STTM headers.")

    # Build deterministic DAG lineage edges: raw_table -> stg_table -> target_model
    edges = {}
    target_model_names = set(grouped_models.keys())
    for m_name, m_data in grouped_models.items():
        deps = []
        for src_full in sorted(m_data["sources"]):
            _, tbl = src_full.split(".", 1)
            if tbl in target_model_names:
                deps.append(tbl)
            else:
                stg_name = tbl if tbl.startswith("stg_") else f"stg_{tbl}"
                deps.append(stg_name)
                edges.setdefault(stg_name, [tbl])
        edges[m_name] = sorted(set(deps))

    spec_lines = [
        "-- @STTM_SPEC_V1",
        f"-- SOURCE_FILE: {filename}",
        f"-- MAPPING_ROWS: {valid_row_count}",
        f"-- LINEAGE_EDGES_JSON: {json.dumps(edges)}",
        "",
    ]

    for m_name, m_data in grouped_models.items():
        spec_lines.append(f"=== TARGET MODEL: {m_name} (layer: {m_data['layer']}) ===")
        spec_lines.append(f"SOURCE TABLES: {', '.join(sorted(m_data['sources'])) or 'N/A'}")
        if m_data["joins"]:
            spec_lines.append(f"JOIN / FILTER RULES: {' | '.join(sorted(m_data['joins']))}")
        spec_lines.append("COLUMN MAPPINGS:")
        for c in m_data["columns"]:
            dq_str = f" [DQ: {c['validation']}]" if c["validation"] else ""
            spec_lines.append(
                f"  - {c['target_column']} ({c['data_type']}) <= {c['transformation']} "
                f"(src: {c['source_ref'] or 'derived'}){dq_str}"
            )
        spec_lines.append("")

    return {
        "filename": filename,
        "rowCount": valid_row_count,
        "targetModels": sorted(grouped_models.keys()),
        "sourceTables": sorted(all_sources),
        "sttmSpec": "\n".join(spec_lines).strip() + "\n",
    }


def is_sttm_input(text: str) -> bool:
    return bool(text and text.lstrip().startswith("-- @STTM_SPEC_V1"))


def analyze_sttm_dag(sttm_text: str) -> dict:
    edges = {}
    match = re.search(r"--\s*LINEAGE_EDGES_JSON:\s*(\{.*\})", sttm_text)
    if match:
        try:
            edges = json.loads(match.group(1))
        except Exception:
            edges = {}

    cycles = []
    for node, deps in edges.items():
        for dep in deps:
            if node in edges.get(dep, []):
                cycles.append(f"{node} <-> {dep}")

    return {
        "hasLoop": len(cycles) > 0,
        "cycles": sorted(set(cycles)),
        "edges": edges,
        "antiPatterns": [],
    }


def build_sample_sttm_xlsx() -> bytes:
    """Generates a sample BFSI Daily Card Settlement STTM Excel workbook for live demos."""
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "BFSI_Settlement_STTM"

    ws.append([
        "Target Model", "Target Layer", "Target Column", "Data Type",
        "Source Schema", "Source Table", "Source Column",
        "Transformation Rule", "Join Condition", "Validation Rule",
    ])

    sample_rows = [
        [
            "mart_card_settlement_daily", "marts", "settlement_txn_id", "VARCHAR(64)",
            "core_banking", "card_txn_raw", "txn_id",
            "t.txn_id", "", "PK, UNIQUE, NOT NULL",
        ],
        [
            "mart_card_settlement_daily", "marts", "merchant_id", "VARCHAR(32)",
            "core_banking", "card_txn_raw", "merchant_id",
            "t.merchant_id", "LEFT JOIN core_banking.merchant_master m ON t.merchant_id = m.merchant_id", "NOT NULL",
        ],
        [
            "mart_card_settlement_daily", "marts", "merchant_tier", "VARCHAR(20)",
            "core_banking", "merchant_master", "tier_code",
            "DECODE(m.tier_code, 'P1', 'Platinum', 'G1', 'Gold', 'Standard')", "", "IN ('Platinum', 'Gold', 'Standard')",
        ],
        [
            "mart_card_settlement_daily", "marts", "settled_amount_inr", "NUMERIC(18,2)",
            "core_banking", "card_txn_raw", "txn_amount",
            "ROUND(NVL(t.txn_amount, 0) * NVL(fx.inr_rate, 1), 2)",
            "LEFT JOIN core_banking.fx_rates_daily fx ON t.currency_code = fx.currency_code",
            "NOT NULL, >= 0",
        ],
        [
            "mart_card_settlement_daily", "marts", "interchange_fee_inr", "NUMERIC(18,2)",
            "core_banking", "card_txn_raw", "fee_amount",
            "NVL(t.fee_amount, 0) * NVL(fx.inr_rate, 1)", "", ">= 0",
        ],
        [
            "mart_card_settlement_daily", "marts", "settlement_status", "VARCHAR(20)",
            "core_banking", "card_txn_raw", "status_flag",
            "DECODE(t.status_flag, 'S', 'SETTLED', 'P', 'PENDING', 'REVERSED')", "",
            "IN ('SETTLED', 'PENDING', 'REVERSED')",
        ],
        [
            "mart_card_settlement_daily", "marts", "settlement_date", "DATE",
            "core_banking", "card_txn_raw", "txn_timestamp",
            "TRUNC(t.txn_timestamp)", "", "NOT NULL",
        ],
    ]
    for r in sample_rows:
        ws.append(r)

    buf = io.BytesIO()
    wb.save(buf)
    wb.close()
    return buf.getvalue()