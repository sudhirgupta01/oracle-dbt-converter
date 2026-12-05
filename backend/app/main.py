import io
import json
import os
import re
from pathlib import Path
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from google import genai
from google.genai import types
from app.compiler_gate import (
    detect_ast_cycles,
    extract_sources_from_sql,
    run_compiler_gate,
    sanitize_dbt_schema_yaml,
)
from app.sttm_parser import (
    analyze_sttm_dag,
    build_sample_sttm_xlsx,
    is_sttm_input,
    parse_sttm_bytes,
)

app = FastAPI(title="Oracle Modernisation Accelerator Orchestrator", version="3.2.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

PROMPTS_DIR = Path(__file__).resolve().parent.parent / "prompts"
SERVER_MODELS = ["gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-3.1-flash-lite"]


def load_prompt(filename: str) -> str:
    path = PROMPTS_DIR / filename
    if not path.exists():
        raise HTTPException(status_code=500, detail=f"Missing prompt governance file: {filename}")
    return path.read_text(encoding="utf-8")


def call_gemini_json(prompt_text: str, temperature: float = 0.1) -> dict:
    api_key = os.environ.get("GEMINI_API_KEY")
    if not api_key:
        raise HTTPException(
            status_code=500,
            detail="GEMINI_API_KEY is not set on the backend server. Export it in the backend terminal.",
        )

    client = genai.Client(api_key=api_key)
    last_err = None

    for model_name in SERVER_MODELS:
        try:
            resp = client.models.generate_content(
                model=model_name,
                contents=prompt_text,
                config=types.GenerateContentConfig(
                    temperature=temperature,
                    response_mime_type="application/json",
                ),
            )
            raw = resp.text or ""
            start = raw.find("{")
            end = raw.rfind("}")
            if start == -1 or end == -1:
                raise ValueError("Model response did not contain valid JSON.")
            return json.loads(raw[start : end + 1])
        except Exception as exc:
            last_err = exc

    raise HTTPException(status_code=502, detail=f"Server LLM Orchestrator Error: {str(last_err)}")


def _finalize_models_and_parity(parsed: dict) -> dict:
    """Sanitizes all model YAML via PyYAML, injects missing dbt sources, and aligns parity ref()."""
    models = parsed.get("models") or []
    for m in models:
        clean_name = re.sub(r"[^a-z0-9_]", "", str(m.get("name") or "stg_oracle_model").lower())
        m["name"] = clean_name or "stg_oracle_model"

    valid_names = {m["name"] for m in models}
    parity_sql = parsed.get("parityTestSql") or ""

    if parity_sql and models:
        primary_mart = models[-1]["name"]

        def _fix_ref(match):
            ref_target = match.group(1)
            return match.group(0) if ref_target in valid_names else f"{{{{ ref('{primary_mart}') }}}}"

        parity_sql = re.sub(r"\{\{\s*ref\(\s*['\"]([^'\"]+)['\"]\s*\)\s*\}\}", _fix_ref, parity_sql)
        parsed["parityTestSql"] = parity_sql

    sources_block = extract_sources_from_sql([m.get("sql", "") for m in models] + [parity_sql])

    for idx, m in enumerate(models):
        m["yaml"] = sanitize_dbt_schema_yaml(
            m.get("yaml", ""),
            fallback_model_name=m["name"],
            valid_models=valid_names,
            sources_block=sources_block if idx == 0 else None,
        )

    return parsed


class DagRequest(BaseModel):
    oracle_sql: str


class TranspileRequest(BaseModel):
    oracle_sql: str
    target_id: str
    target_label: str
    simulate_drift: bool = False


class ValidateBundleRequest(BaseModel):
    oracle_sql: str
    target_platform: str
    folder_prefix: str = "models"
    models: list[dict]
    files: dict[str, str]
    simulate_drift: bool = False


class SelfHealRequest(BaseModel):
    oracle_sql: str
    target_platform: str
    folder_prefix: str = "models"
    models: list[dict]
    parity_test_sql: str
    drift_type: str
    heal_action: str
    terminal_drift_log: str


@app.get("/")
def health_check():
    prompts = [p.name for p in sorted(PROMPTS_DIR.glob("*.md"))] if PROMPTS_DIR.exists() else []
    return {
        "status": "Backend orchestrator running cleanly!",
        "version": "3.2.0",
        "serverKeyConfigured": bool(os.environ.get("GEMINI_API_KEY")),
        "sttmIngestionEnabled": True,
        "promptRegistry": prompts,
    }


@app.post("/api/v1/parse-sttm")
async def upload_sttm(file: UploadFile = File(...)):
    raw_bytes = await file.read()
    return parse_sttm_bytes(file.filename or "sttm.csv", raw_bytes)


@app.get("/api/v1/sample-sttm.xlsx")
def download_sample_sttm():
    xlsx_bytes = build_sample_sttm_xlsx()
    return StreamingResponse(
        io.BytesIO(xlsx_bytes),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": 'attachment; filename="bfsi_card_settlement_sttm.xlsx"'},
    )


@app.post("/api/v1/analyze-dag")
async def analyze_dag(req: DagRequest):
    result = (
        analyze_sttm_dag(req.oracle_sql)
        if is_sttm_input(req.oracle_sql)
        else detect_ast_cycles(req.oracle_sql)
    )

    suggested_fix = None
    if result["hasLoop"]:
        template = load_prompt("01_dag_architect.md")
        prompt = f"{template}\n\nDetected cycles: {result['cycles']}\n\nSource Input:\n{req.oracle_sql}"
        parsed = call_gemini_json(prompt, temperature=0.0)
        suggested_fix = parsed.get("suggestedCodeFix")

    return {
        **result,
        "suggestedCodeFix": suggested_fix,
        "requiresHumanApproval": result["hasLoop"],
    }


@app.post("/api/v1/transpile")
async def transpile_sql(req: TranspileRequest):
    prompt_file = "05_sttm_transpiler.md" if is_sttm_input(req.oracle_sql) else "02_dbt_transpiler.md"
    template = load_prompt(prompt_file)

    oracle_override = ""
    if req.target_id == "oracle":
        oracle_override = (
            "\nSPECIAL TARGET OVERRIDE FOR ORACLE (dbt-oracle):\n"
            "- Target is Oracle Database using dbt-oracle.\n"
            "- PRESERVE native Oracle SQL functions (NVL, DECODE, SYSDATE, TRUNC, CONNECT BY PRIOR, .NEXTVAL).\n"
        )

    demo_drift_instruction = ""
    if req.simulate_drift:
        demo_drift_instruction = (
            "\nDEMO DRIFT SIMULATION ACTIVE:\n"
            "- Intentionally leave ONE nullable numeric addition or multiplication unguarded in the final mart model "
            "so Dual Run Validation catches a realistic NULL_SEMANTIC_DRIFT for live remediation demo.\n"
        )

    source_heading = "STTM Specification" if is_sttm_input(req.oracle_sql) else "Oracle Source"
    prompt = (
        template.replace("{{TARGET_LABEL}}", req.target_label)
        .replace("{{ORACLE_OVERRIDE}}", oracle_override)
        .replace("{{DEMO_DRIFT_INSTRUCTION}}", demo_drift_instruction)
        + f"\n\n{source_heading}:\n{req.oracle_sql}"
    )

    parsed = call_gemini_json(prompt, temperature=0.1)
    return _finalize_models_and_parity(parsed)


@app.post("/api/v1/validate-bundle")
async def validate_bundle(req: ValidateBundleRequest):
    gate = run_compiler_gate(req.target_platform, req.files)
    if not gate["compilerGatePassed"]:
        errors = " | ".join(gate["astErrors"] + gate["dbtParseErrors"])
        return {
            "hasDrift": True,
            "parityScore": "0.00% (Compile Fail)",
            "driftType": "COMPILER_DBT_PARSE_ERROR",
            "terminalDriftLog": f"[Deterministic Gate: sqlglot + dbt parse] {errors}",
            "healAction": "Patch SQL / YAML syntax to pass dbt parse compiler gate",
            "terminalHealLog": "Self-healing agent will fix deterministic compiler errors and re-compile.",
        }

    if req.simulate_drift:
        return {
            "hasDrift": True,
            "parityScore": "85.00%",
            "driftType": "NULL_SEMANTIC_DRIFT",
            "terminalDriftLog": (
                f"[sqlglot + dbt parse: PASSED] Semantic Auditor detected unguarded nullable arithmetic "
                f"in {req.target_platform} mart model (Oracle NVL/NULL propagation divergence)."
            ),
            "healAction": "Wrap nullable numeric columns in COALESCE(..., 0) & re-sync parity test",
            "terminalHealLog": f"Injecting defensive COALESCE guards across {req.target_platform} mart expressions.",
        }

    return {
        "hasDrift": False,
        "parityScore": "100.00%",
        "driftType": None,
        "terminalDriftLog": None,
        "healAction": None,
        "terminalHealLog": None,
    }


@app.post("/api/v1/self-heal")
async def self_heal_bundle(req: SelfHealRequest):
    template = load_prompt("04_self_healer.md")
    serialized_models = "\n\n".join(
        f"--- MODEL: {m.get('name')} ({m.get('layer')}) ---\nSQL:\n{m.get('sql')}\nYAML:\n{m.get('yaml')}"
        for m in req.models
    )
    prompt = (
        template.replace("{{TARGET_LABEL}}", req.target_platform)
        .replace("{{DRIFT_TYPE}}", req.drift_type)
        .replace("{{HEAL_ACTION}}", req.heal_action)
        .replace("{{TERMINAL_DRIFT_LOG}}", req.terminal_drift_log)
        + f"\n\nOriginal Source:\n{req.oracle_sql}\n\nCurrent Models:\n{serialized_models}"
        + f"\n\nCurrent Parity Test SQL:\n{req.parity_test_sql}"
    )

    healed = _finalize_models_and_parity(call_gemini_json(prompt, temperature=0.15))
    patched_models = healed.get("models", [])

    verify_files = {
        "dbt_project.yml": "name: 'verify_patch'\nversion: '1.0.0'\nconfig-version: 2\nprofile: 'migration_profile'\nmodel-paths: ['models']\n"
    }
    for m in patched_models:
        name = m.get("name", "model")
        layer = m.get("layer", "marts")
        verify_files[f"models/{layer}/{name}.sql"] = m.get("sql", "")
        if m.get("yaml"):
            verify_files[f"models/{layer}/schema_{name}.yml"] = m.get("yaml", "")

    recheck = run_compiler_gate(req.target_platform, verify_files)
    healed["compilerReVerified"] = recheck["compilerGatePassed"]
    return healed