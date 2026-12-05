import os
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from google import genai
from app.compiler_gate import detect_ast_cycles, run_compiler_gate

app = FastAPI(title="Oracle Modernisation Accelerator Backend", version="3.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


class DagRequest(BaseModel):
    oracle_sql: str


class ValidateBundleRequest(BaseModel):
    target_platform: str
    files: dict[str, str]


@app.get("/")
def health_check():
    return {"status": "Backend server is running cleanly!"}


@app.post("/api/v1/analyze-dag")
async def analyze_dag(req: DagRequest):
    result = detect_ast_cycles(req.oracle_sql)

    suggested_fix = None
    if result["hasLoop"]:
        api_key = os.environ.get("GEMINI_API_KEY")
        if not api_key:
            raise HTTPException(status_code=500, detail="GEMINI_API_KEY is not set on the server.")
        client = genai.Client(api_key=api_key)
        resp = client.models.generate_content(
            model="gemini-2.5-flash",
            contents=(
                "Untangle the circular dependency in this Oracle SQL into a linear DAG. "
                f"Detected cycles: {result['cycles']}.\n\n{req.oracle_sql}"
            ),
        )
        suggested_fix = resp.text

    return {
        **result,
        "suggestedCodeFix": suggested_fix,
        "requiresHumanApproval": result["hasLoop"],
    }


@app.post("/api/v1/validate-bundle")
async def validate_bundle(req: ValidateBundleRequest):
    return run_compiler_gate(req.target_platform, req.files)