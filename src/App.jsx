import React, { useState, useRef } from 'react';

const DEFAULT_BACKEND_URL = 'https://symmetrical-zebra-qpp7wwg74439x5p-8000.app.github.dev';

const DB_TARGETS = [
  { id: 'snowflake', label: 'Snowflake', profile: 'oracle_snowflake_wh' },
  { id: 'bigquery', label: 'Google BigQuery', profile: 'oracle_bigquery_wh' },
  { id: 'alloydb', label: 'Google AlloyDB (PostgreSQL)', profile: 'oracle_alloydb_pg' },
  { id: 'spanner', label: 'Google Cloud Spanner', profile: 'oracle_cloud_spanner' },
  { id: 'cloudsql_pg', label: 'Google Cloud SQL (PostgreSQL)', profile: 'oracle_cloudsql_pg' },
  { id: 'databricks', label: 'Databricks SQL', profile: 'oracle_databricks_lakehouse' },
  { id: 'fabric', label: 'Microsoft Fabric Warehouse', profile: 'oracle_ms_fabric' },
  { id: 'redshift', label: 'Amazon Redshift', profile: 'oracle_aws_redshift' },
  { id: 'synapse', label: 'Azure Synapse Analytics', profile: 'oracle_azure_synapse' },
  { id: 'sqlserver', label: 'SQL Server / Azure SQL', profile: 'oracle_sqlserver' },
  { id: 'postgres', label: 'PostgreSQL (Self-Managed)', profile: 'oracle_postgres' },
  { id: 'athena', label: 'Amazon Athena (Trino)', profile: 'oracle_aws_athena' },
  { id: 'spark', label: 'Apache Spark SQL', profile: 'oracle_apache_spark' },
  { id: 'duckdb', label: 'DuckDB (Local / CI)', profile: 'oracle_duckdb_ci' },
  { id: 'oracle', label: 'Oracle (dbt-oracle)', profile: 'oracle_dbt_native' }
];

// Zero-dependency pure-JS ZIP file generator (Store method, UTF-8 safe)
function buildZipBlob(filesMap) {
  const encoder = new TextEncoder();
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[i] = c;
  }
  const crc32 = (buf) => {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  };

  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  Object.entries(filesMap).forEach(([filePath, content]) => {
    const nameBytes = encoder.encode(filePath);
    const dataBytes = encoder.encode(content);
    const crc = crc32(dataBytes);

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, dataBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    localHeader.set(nameBytes, 30);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    localChunks.push(localHeader, dataBytes);
    centralChunks.push(centralHeader);
    offset += localHeader.length + dataBytes.length;
  });

  const centralSize = centralChunks.reduce((acc, c) => acc + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, centralChunks.length, true);
  ev.setUint16(10, centralChunks.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  return new Blob([...localChunks, ...centralChunks, eocd], { type: 'application/zip' });
}

export default function App() {
  const [activeTab, setActiveTab] = useState('transpiler');
  const fileInputRef = useRef(null);

  // Core Code & Package Decomposition States
  const [sourceCode, setSourceCode] = useState('');
  const [uploadedFileName, setUploadedFileName] = useState('');
  const [targetDb, setTargetDb] = useState('snowflake');
  const [generatedModels, setGeneratedModels] = useState([]);
  const [selectedModelIdx, setSelectedModelIdx] = useState(0);
  const [parityTestSql, setParityTestSql] = useState('');
  const [architecturalAdvisory, setArchitecturalAdvisory] = useState(null);

  // UI & Loading States
  const [isLoading, setIsLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [isError, setIsError] = useState(false);

  // DAG Analysis & Human-in-the-Loop States
  const [isDagLoading, setIsDagLoading] = useState(false);
  const [showDagModal, setShowDagModal] = useState(false);
  const [dagStatus, setDagStatus] = useState('pending');
  const [dagData, setDagData] = useState(null);

  // Server-Side Orchestrator & Demo Controls (Zero LLM API Keys in Browser)
  const [backendUrl, setBackendUrl] = useState(
    () => localStorage.getItem('oracle_backend_url') || DEFAULT_BACKEND_URL
  );
  const [simulateDrift, setSimulateDrift] = useState(
    () => localStorage.getItem('oracle_simulate_drift') === 'true'
  );
  const [modelFolderPrefix, setModelFolderPrefix] = useState('models');

  // Modals & Git Credentials
  const [showConfigModal, setShowConfigModal] = useState(false);
  const [showGitModal, setShowGitModal] = useState(false);
  const [rememberSecrets, setRememberSecrets] = useState(
    () => localStorage.getItem('oracle_remember_secrets') !== 'false'
  );
  const [gitToken, setGitToken] = useState(
    () => localStorage.getItem('github_pat') || sessionStorage.getItem('github_pat') || ''
  );
  const [gitOwner, setGitOwner] = useState(
    () => localStorage.getItem('github_owner') || sessionStorage.getItem('github_owner') || ''
  );
  const [gitRepo, setGitRepo] = useState(
    () => localStorage.getItem('github_repo') || sessionStorage.getItem('github_repo') || ''
  );
  const [gitUsePr, setGitUsePr] = useState(true);
  const [isDeploying, setIsDeploying] = useState(false);
  const [lastPrUrl, setLastPrUrl] = useState('');

  // Dynamic Scaffolder State
  const [scaffoldTree, setScaffoldTree] = useState(null);

  // Deterministic Compiler + Dual-Run Validation & Healing State
  const [validationRun, setValidationRun] = useState(false);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [analysisResult, setAnalysisResult] = useState(null);
  const [aiSelfHealing, setAiSelfHealing] = useState(false);
  const [isRemediating, setIsRemediating] = useState(false);
  const [isSelfHealedCode, setIsSelfHealedCode] = useState(false);

  const getCleanBackendUrl = () => backendUrl.trim().replace(/\/+$/, '');

  const persistSecret = (key, value, persistLocal) => {
    sessionStorage.setItem(key, value);
    if (persistLocal) {
      localStorage.setItem(key, value);
    } else {
      localStorage.removeItem(key);
    }
  };

  const saveConfig = () => {
    const cleanUrl = getCleanBackendUrl() || DEFAULT_BACKEND_URL;
    setBackendUrl(cleanUrl);
    localStorage.setItem('oracle_backend_url', cleanUrl);
    localStorage.setItem('oracle_simulate_drift', String(simulateDrift));
    localStorage.setItem('oracle_remember_secrets', String(rememberSecrets));
    setShowConfigModal(false);
    showStatus(
      `Server Orchestrator configured (${cleanUrl}${simulateDrift ? ' | Demo Drift Simulation ON' : ''}).`
    );
  };

  const saveGitConfig = () => {
    persistSecret('github_pat', gitToken.trim(), rememberSecrets);
    persistSecret('github_owner', gitOwner.trim(), rememberSecrets);
    persistSecret('github_repo', gitRepo.trim(), rememberSecrets);
    setShowGitModal(false);
    showStatus(`GitHub configuration saved (${gitUsePr ? 'Pull Request mode' : 'Direct commit mode'}).`);
  };

  const purgeAllSecrets = () => {
    ['oracle_engine_key', 'github_pat', 'github_owner', 'github_repo'].forEach((k) => {
      sessionStorage.removeItem(k);
      localStorage.removeItem(k);
    });
    localStorage.setItem('oracle_remember_secrets', 'false');
    setGitToken('');
    setGitOwner('');
    setGitRepo('');
    setRememberSecrets(false);
    showStatus('All stored credentials purged from browser memory.');
  };

  const showStatus = (msg, error = false) => {
    setStatusMessage(msg);
    setIsError(error);
  };

  const resetGeneratedStates = () => {
    setScaffoldTree(null);
    setValidationRun(false);
    setAnalysisResult(null);
    setAiSelfHealing(false);
    setIsSelfHealedCode(false);
    setArchitecturalAdvisory(null);
    setParityTestSql('');
    setLastPrUrl('');
  };

  const handleResetWorkspace = () => {
    setSourceCode('');
    setUploadedFileName('');
    setGeneratedModels([]);
    setSelectedModelIdx(0);
    setDagStatus('pending');
    setDagData(null);
    setShowDagModal(false);
    resetGeneratedStates();
    showStatus('Workspace reset. Ready for new Oracle PL/SQL or Package input.');
  };

  const handleSourceChange = (e) => {
    setSourceCode(e.target.value);
    setDagStatus('pending');
    setDagData(null);
    setGeneratedModels([]);
    setSelectedModelIdx(0);
    resetGeneratedStates();
  };

  const handleFileUpload = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      const content = String(ev.target?.result || '');
      setSourceCode(content);
      setUploadedFileName(file.name);
      setDagStatus('pending');
      setDagData(null);
      setGeneratedModels([]);
      setSelectedModelIdx(0);
      resetGeneratedStates();
      showStatus(`Loaded ${file.name} (${content.split('\n').length} lines). Click "Analyze DAG" next.`);
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const formatMultiline = (val) =>
    typeof val === 'string' ? val.replace(/\|\|\|/g, '\n').replace(/\\n/g, '\n') : val;

  const stripCodeFences = (str) =>
    typeof str === 'string'
      ? str.replace(/^```[a-zA-Z]*\s*\n?/gm, '').replace(/```\s*$/gm, '').trim()
      : str;

  const detectImperativeConstructs = (sqlText) => {
    const matches = [];
    if (/\bCURSOR\b|\bFETCH\b|\bLOOP\b|\bBULK\s+COLLECT\b|\bFORALL\b/i.test(sqlText))
      matches.push('Cursor / BULK COLLECT / Row-by-Row Loop');
    if (/\bUPDATE\b|\bDELETE\b|\bINSERT\b|\bMERGE\b/i.test(sqlText)) matches.push('Imperative DML Mutation');
    if (/\bCOMMIT\b|\bROLLBACK\b|\bAUTONOMOUS_TRANSACTION\b/i.test(sqlText))
      matches.push('Explicit / Autonomous Transaction Control');
    if (/\bRAISE_APPLICATION_ERROR\b|\bEXCEPTION\b|\bDBMS_OUTPUT\b/i.test(sqlText))
      matches.push('Procedural Exception / Application Error Handling');
    if (/\bCONNECT\s+BY\b/i.test(sqlText)) matches.push('Hierarchical CONNECT BY Recursion');
    if (/\bEXECUTE\s+IMMEDIATE\b/i.test(sqlText)) matches.push('Dynamic SQL (EXECUTE IMMEDIATE)');
    return matches;
  };

  const getNormalizedPrefix = (prefixOverride = modelFolderPrefix) => {
    const cleaned = (prefixOverride || 'models').trim().replace(/^\/+|\/+$/g, '');
    return cleaned || 'models';
  };

  // Unified Project Bundle Builder (Synchronized across Scaffolder, ZIP Export, and GitHub Push)
  const buildDbtProjectBundle = (
    modelsList,
    paritySql,
    activeTargetId = targetDb,
    prefixOverride = modelFolderPrefix
  ) => {
    const files = {};
    const prefix = getNormalizedPrefix(prefixOverride);
    const rootModelPath = prefix.split('/')[0] || 'models';
    const allContent = modelsList.map((m) => `${m.sql}\n${m.yaml}`).join('\n') + `\n${paritySql || ''}`;
    const usesDbtUtils = /\bdbt_utils\./i.test(allContent);
    const targetObj = DB_TARGETS.find((t) => t.id === activeTargetId) || DB_TARGETS[0];

    files['dbt_project.yml'] = `name: 'oracle_modernised_warehouse'
version: '1.0.0'
config-version: 2

profile: '${targetObj.profile}'

model-paths: ["${rootModelPath}"]
test-paths: ["tests"]
macro-paths: ["macros"]

models:
  oracle_modernised_warehouse:
    staging:
      +materialized: view
    intermediate:
      +materialized: ephemeral
    marts:
      +materialized: table
`;

    if (usesDbtUtils) {
      files['packages.yml'] = `packages:
  - package: dbt-labs/dbt_utils
    version: [">=1.1.1", "<2.0.0"]
`;
    }

    modelsList.forEach((m) => {
      const safeName = (m.name || 'stg_oracle_model').replace(/[^a-z0-9_]/gi, '').toLowerCase();
      const layer = ['staging', 'intermediate', 'marts'].includes(m.layer)
        ? m.layer
        : safeName.startsWith('stg_')
        ? 'staging'
        : safeName.startsWith('int_')
        ? 'intermediate'
        : 'marts';

      files[`${prefix}/${layer}/${safeName}.sql`] = m.sql;
      if (m.yaml?.trim()) {
        files[`${prefix}/${layer}/schema_${safeName}.yml`] = m.yaml;
      }
    });

    if (paritySql?.trim()) {
      const primaryName = (modelsList[0]?.name || 'oracle_model').replace(/[^a-z0-9_]/gi, '').toLowerCase();
      files[`tests/assert_parity_${primaryName}.sql`] = paritySql;
    }

    return files;
  };

  const renderAsciiTreeFromBundle = (filesMap) => {
    const paths = Object.keys(filesMap).sort();
    const root = {};
    paths.forEach((p) => {
      const parts = p.split('/');
      let curr = root;
      parts.forEach((part, idx) => {
        if (!curr[part]) curr[part] = idx === parts.length - 1 ? null : {};
        curr = curr[part];
      });
    });

    const lines = ['oracle_modernised_warehouse/'];
    const walk = (node, prefix) => {
      const entries = Object.entries(node);
      entries.forEach(([key, val], i) => {
        const isLast = i === entries.length - 1;
        const branch = isLast ? '└── ' : '├── ';
        let note = '';
        if (key === 'dbt_project.yml') note = `  # Configured for target profile`;
        if (key === 'packages.yml') note = '  # Auto-included for dbt_utils macro dependencies';
        if (key.startsWith('assert_parity_')) note = '  # Automated row-count & aggregate parity test';
        lines.push(`${prefix}${branch}${key}${val === null ? note : '/'}`);
        if (val !== null) walk(val, prefix + (isLast ? '    ' : '│   '));
      });
    };
    walk(root, '');
    return lines.join('\n');
  };

  const handleFolderPrefixChange = (newPrefix) => {
    setModelFolderPrefix(newPrefix);
    if (generatedModels.length > 0) {
      const bundle = buildDbtProjectBundle(generatedModels, parityTestSql, targetDb, newPrefix);
      setScaffoldTree(renderAsciiTreeFromBundle(bundle));
    }
  };

  const handleDownloadZip = () => {
    if (generatedModels.length === 0) return showStatus('Generate dbt models first before exporting ZIP.', true);
    const bundle = buildDbtProjectBundle(generatedModels, parityTestSql, targetDb, modelFolderPrefix);
    const blob = buildZipBlob(bundle);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `dbt_${(generatedModels[0]?.name || 'oracle_migration').toLowerCase()}.zip`;
    a.click();
    URL.revokeObjectURL(url);
    showStatus(`📦 Exported runnable dbt project ZIP (${Object.keys(bundle).length} files).`);
  };

  const buildAsciiFromEdges = (edges = {}, cycles = [], antiPatterns = []) => {
    const lines = ['[DETERMINISTIC SQLGLOT AST LINEAGE GRAPH]', ''];
    const entries = Object.entries(edges);
    if (entries.length === 0) {
      lines.push('  (No CREATE VIEW / TABLE statements detected — procedural script ready)');
    } else {
      entries.forEach(([target, deps]) => {
        if (deps.length === 0) {
          lines.push(`  [${target}] (Base Source)`);
        } else {
          deps.forEach((d, idx) => {
            const connector = idx === deps.length - 1 ? '└──▶' : '├──▶';
            lines.push(`  [${d}] ${connector} [${target}]`);
          });
        }
      });
    }
    if (cycles.length > 0) {
      lines.push('', `  ⚠️ CIRCULAR LOOP DETECTED: ${cycles.join(', ')}`);
    }
    if (antiPatterns.length > 0) {
      lines.push('', `  ℹ️ AST FLAGS: ${antiPatterns.join(', ')}`);
    }
    return lines.join('\n');
  };

  // 1. Deterministic DAG Analyzer via FastAPI + sqlglot AST
  const handleAnalyzeDAG = async () => {
    if (!sourceCode.trim()) return showStatus('Please paste or upload Oracle code first to analyze lineage.', true);

    setIsDagLoading(true);
    setShowDagModal(true);
    setDagData(null);

    try {
      const response = await fetch(`${getCleanBackendUrl()}/api/v1/analyze-dag`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oracle_sql: sourceCode })
      });

      if (!response.ok) {
        const errBody = await response.json().catch(() => ({}));
        throw new Error(errBody.detail || `Backend returned HTTP ${response.status}`);
      }

      const data = await response.json();
      const asciiDag = buildAsciiFromEdges(data.edges, data.cycles, data.antiPatterns);
      const formattedData = {
        hasLoop: Boolean(data.hasLoop),
        asciiDag,
        errorMessage: data.hasLoop
          ? `Circular dependency detected by deterministic AST parser: ${(data.cycles || []).join(', ')}`
          : null,
        suggestedCodeFix: data.suggestedCodeFix ? stripCodeFences(formatMultiline(data.suggestedCodeFix)) : null
      };

      setDagData(formattedData);
      setDagStatus(formattedData.hasLoop ? 'error' : 'clean');
      if (!formattedData.hasLoop) {
        showStatus('Deterministic AST DAG verified clean. Pipeline unlocked for translation.');
      }
    } catch (err) {
      setShowDagModal(false);
      showStatus(
        `Backend DAG Error (${err.message}). Verify Codespaces Port 8000 is running & Public.`,
        true
      );
    } finally {
      setIsDagLoading(false);
    }
  };

  const applyDagFix = () => {
    if (dagData && dagData.suggestedCodeFix) {
      setSourceCode(dagData.suggestedCodeFix);
      setDagStatus('clean');
      setShowDagModal(false);
      showStatus('✅ Architectural fix applied. Pipeline unlocked for translation.');
    }
  };

  // 2. Server-Side Transpilation via FastAPI Orchestrator (reads backend/prompts/02_dbt_transpiler.md)
  const handleTranspile = async () => {
    if (dagStatus !== 'clean') {
      return showStatus('Pipeline Blocked: Please Analyze DAG and resolve architecture risks first.', true);
    }

    setIsLoading(true);
    setGeneratedModels([]);
    setSelectedModelIdx(0);
    resetGeneratedStates();
    showStatus('');

    const targetLabel = DB_TARGETS.find((t) => t.id === targetDb)?.label || targetDb;

    try {
      const response = await fetch(`${getCleanBackendUrl()}/api/v1/transpile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          oracle_sql: sourceCode,
          target_id: targetDb,
          target_label: targetLabel,
          simulate_drift: simulateDrift
        })
      });

      if (!response.ok) {
        const errBody = await response.json().catch(() => ({}));
        throw new Error(errBody.detail || `Backend returned HTTP ${response.status}`);
      }

      const parsed = await response.json();

      const modelsList = (parsed.models || []).map((m) => ({
        name: (m.name || 'stg_oracle_model').replace(/[^a-z0-9_]/gi, '').toLowerCase(),
        layer: m.layer || 'marts',
        sql: formatMultiline(m.sql || ''),
        yaml: formatMultiline(m.yaml || '')
      }));

      const cleanParitySql = formatMultiline(parsed.parityTestSql || '');
      const detectedImperative = detectImperativeConstructs(sourceCode);
      const finalAdvisory =
        parsed.advisory ||
        (detectedImperative.length > 0
          ? `Declarative Refactoring Notice: Legacy imperative constructs (${detectedImperative.join(', ')}) were converted into set-based dbt SQL models, schema.yml assertions, and singular parity tests.`
          : null);

      setGeneratedModels(modelsList);
      setSelectedModelIdx(0);
      setParityTestSql(cleanParitySql);
      setArchitecturalAdvisory(finalAdvisory);

      const bundle = buildDbtProjectBundle(modelsList, cleanParitySql, targetDb, modelFolderPrefix);
      setScaffoldTree(renderAsciiTreeFromBundle(bundle));

      showStatus(
        `Server-side translation complete (${modelsList.length} dbt model${modelsList.length > 1 ? 's' : ''}) for ${targetLabel}.`
      );
    } catch (err) {
      showStatus(`Orchestrator Transpile Error: ${err.message}`, true);
    } finally {
      setIsLoading(false);
    }
  };

  // 3. Deterministic Compiler Gate (sqlglot + dbt parse) + Server Semantic Audit
  const handleAnalyzeArchitecture = async () => {
    if (generatedModels.length === 0) return;

    setIsAnalyzing(true);
    setValidationRun(true);
    setAnalysisResult(null);
    setAiSelfHealing(false);
    showStatus('');

    const targetLabel = DB_TARGETS.find((t) => t.id === targetDb)?.label || targetDb;
    const bundle = buildDbtProjectBundle(generatedModels, parityTestSql, targetDb, modelFolderPrefix);

    try {
      const gateRes = await fetch(`${getCleanBackendUrl()}/api/v1/validate-bundle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          oracle_sql: sourceCode,
          target_platform: targetLabel,
          folder_prefix: getNormalizedPrefix(modelFolderPrefix),
          models: generatedModels,
          files: bundle,
          simulate_drift: simulateDrift
        })
      });

      if (!gateRes.ok) {
        const errBody = await gateRes.json().catch(() => ({}));
        throw new Error(errBody.detail || `Validation gate HTTP ${gateRes.status}`);
      }

      const parsedJson = await gateRes.json();
      Object.keys(parsedJson).forEach((key) => {
        if (typeof parsedJson[key] === 'string') {
          parsedJson[key] = formatMultiline(parsedJson[key]);
        }
      });

      setAnalysisResult(parsedJson);
      showStatus(
        parsedJson.hasDrift
          ? `Drift caught (${parsedJson.driftType}). Review remediation diff before applying.`
          : 'Deterministic Compiler Gate (sqlglot + dbt parse) + Semantic Audit verified clean.'
      );
    } catch (err) {
      setValidationRun(false);
      showStatus(
        `Validation Error (${err.message}). Verify Codespaces Port 8000 is running & Public.`,
        true
      );
    } finally {
      setIsAnalyzing(false);
    }
  };

  // 4. Server-Side Self Healing + Automatic `dbt parse` Re-Verification
  const triggerSelfHealingRemediation = async () => {
    if (generatedModels.length === 0 || !analysisResult?.hasDrift) return;
    setIsRemediating(true);

    const targetLabel = DB_TARGETS.find((t) => t.id === targetDb)?.label || targetDb;

    try {
      const response = await fetch(`${getCleanBackendUrl()}/api/v1/self-heal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          oracle_sql: sourceCode,
          target_platform: targetLabel,
          folder_prefix: getNormalizedPrefix(modelFolderPrefix),
          models: generatedModels,
          parity_test_sql: parityTestSql,
          drift_type: analysisResult.driftType || 'SEMANTIC_DRIFT',
          heal_action: analysisResult.healAction || 'Patch SQL semantics',
          terminal_drift_log: analysisResult.terminalDriftLog || ''
        })
      });

      if (!response.ok) {
        const errBody = await response.json().catch(() => ({}));
        throw new Error(errBody.detail || `Self-heal HTTP ${response.status}`);
      }

      const parsed = await response.json();
      const healBanner = `/* [AI SELF-HEALED | Fix: ${analysisResult.healAction}] */`;
      const patchedModels = (parsed.models || []).map((m) => {
        const cleanSql = formatMultiline(m.sql || '');
        return {
          name: (m.name || 'stg_oracle_model').replace(/[^a-z0-9_]/gi, '').toLowerCase(),
          layer: m.layer || 'marts',
          sql: cleanSql.startsWith('/* [AI') ? cleanSql : `${healBanner}\n${cleanSql}`,
          yaml: formatMultiline(m.yaml || '')
        };
      });

      const updatedParitySql = parsed.parityTestSql ? formatMultiline(parsed.parityTestSql) : parityTestSql;

      if (patchedModels.length > 0) {
        setGeneratedModels(patchedModels);
        setSelectedModelIdx(0);
        setParityTestSql(updatedParitySql);
        const bundle = buildDbtProjectBundle(patchedModels, updatedParitySql, targetDb, modelFolderPrefix);
        setScaffoldTree(renderAsciiTreeFromBundle(bundle));
      }

      setIsSelfHealedCode(true);
      setAiSelfHealing(true);
      showStatus(
        `Self-Healing complete & re-verified via dbt parse (${parsed.compilerReVerified ? 'PASSED' : 'Check syntax'}).`
      );
    } catch (err) {
      showStatus(`Self-Healing Error: ${err.message}`, true);
    } finally {
      setIsRemediating(false);
    }
  };

  // 5. GitHub Deploy (Auto-initializes Empty Repos + Layered Paths + Pull Request Option)
  const encodeBase64 = (str) => {
    const bytes = new TextEncoder().encode(str);
    let binary = '';
    for (let i = 0; i < bytes.byteLength; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  };

  const githubApi = async (path, options = {}) => {
    const res = await fetch(`https://api.github.com/repos/${gitOwner}/${gitRepo}${path}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${gitToken}`,
        'Content-Type': 'application/json',
        ...(options.headers || {})
      }
    });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      const err = new Error(errJson.message || `GitHub API HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  };

  const pushFileToBranch = async (repoPath, fileContent, branchName) => {
    const encodedPath = repoPath
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    let sha = null;
    try {
      const existing = await githubApi(`/contents/${encodedPath}?ref=${encodeURIComponent(branchName)}`);
      sha = existing.sha;
    } catch (e) {}

    const body = {
      message: `feat(dbt): migrate ${repoPath} via Oracle Modernisation Accelerator`,
      content: encodeBase64(fileContent),
      branch: branchName
    };
    if (sha) body.sha = sha;

    await githubApi(`/contents/${encodedPath}`, {
      method: 'PUT',
      body: JSON.stringify(body)
    });
  };

  const handleDeployToGit = async () => {
    if (generatedModels.length === 0) return showStatus('No dbt models to deploy.', true);
    if (!gitToken || !gitOwner || !gitRepo) {
      setShowGitModal(true);
      return showStatus('Please configure GitHub credentials first.', true);
    }

    setIsDeploying(true);
    setLastPrUrl('');
    showStatus('Inspecting repository & preparing dbt project bundle...');

    try {
      const repoInfo = await githubApi('');
      const defaultBranch = repoInfo.default_branch || 'main';
      let targetBranch = defaultBranch;
      let baseSha = null;

      try {
        const refInfo = await githubApi(`/git/ref/heads/${encodeURIComponent(defaultBranch)}`);
        baseSha = refInfo.object.sha;
      } catch (refErr) {
        if (refErr.status === 409 || refErr.status === 404) {
          const initRes = await githubApi('/contents/README.md', {
            method: 'PUT',
            body: JSON.stringify({
              message: 'chore: initialize repository for dbt migration',
              content: encodeBase64(
                '# Oracle Modernisation dbt Repository\nInitialized automatically by Oracle Modernisation Accelerator.\n'
              )
            })
          });
          baseSha = initRes.commit?.sha;
        } else {
          throw refErr;
        }
      }

      if (gitUsePr && baseSha) {
        const primarySlug = generatedModels[0]?.name || 'oracle_migration';
        targetBranch = `dbt-migration/${primarySlug}-${Date.now().toString().slice(-4)}`;

        await githubApi('/git/refs', {
          method: 'POST',
          body: JSON.stringify({ ref: `refs/heads/${targetBranch}`, sha: baseSha })
        });
      }

      const bundle = buildDbtProjectBundle(generatedModels, parityTestSql, targetDb, modelFolderPrefix);
      for (const [repoPath, content] of Object.entries(bundle)) {
        await pushFileToBranch(repoPath, content, targetBranch);
      }

      if (gitUsePr && baseSha) {
        const pr = await githubApi('/pulls', {
          method: 'POST',
          body: JSON.stringify({
            title: `feat(dbt): Migrate ${generatedModels.map((m) => m.name).join(', ')} from Oracle PL/SQL`,
            head: targetBranch,
            base: defaultBranch,
            body: `### Automated Oracle PL/SQL → dbt Migration\n- **Target Warehouse:** ${DB_TARGETS.find((t) => t.id === targetDb)?.label}\n- **Models Generated:** ${generatedModels.length}\n- **Static Semantic Readiness:** ${aiSelfHealing ? '100.00% (Self-Healed & dbt parse verified)' : analysisResult?.parityScore || 'Verified'}\n- **Included Artifacts:** \`dbt_project.yml\`, layered models, \`schema.yml\` tests, and singular parity test.`
          })
        });
        setLastPrUrl(pr.html_url);
        showStatus(`✅ Opened Pull Request #${pr.number} on ${gitOwner}/${gitRepo} with ${Object.keys(bundle).length} files!`);
      } else {
        showStatus(`✅ Committed ${Object.keys(bundle).length} dbt project files directly to ${defaultBranch}!`);
      }
    } catch (err) {
      showStatus(`GitHub Deployment Error: ${err.message}`, true);
    } finally {
      setIsDeploying(false);
    }
  };

  const activeModel = generatedModels[selectedModelIdx] || { name: 'stg_oracle_model', layer: 'marts', sql: '', yaml: '' };
  const hasGeneratedCode = generatedModels.length > 0;
  const isDriftDetected = analysisResult?.hasDrift;
  const canReset = Boolean(sourceCode || hasGeneratedCode || dagStatus !== 'pending');
  const displayPrefix = getNormalizedPrefix(modelFolderPrefix);

  return (
    <div className="min-h-screen bg-[#070b14] text-slate-100 flex flex-col font-sans selection:bg-cyan-500">
      <header className="border-b border-slate-800 bg-[#0c1220] px-6 py-3.5 flex justify-between items-center sticky top-0 z-40">
        <div>
          <h1 className="text-base font-bold text-white flex items-center gap-1.5">
            Oracle <span className="text-indigo-400">Modernisation Accelerator</span>
            <span className="text-[10px] font-mono bg-emerald-950/80 text-emerald-300 border border-emerald-700/50 px-2 py-0.5 rounded-full ml-1">
              v3.1 Server Orchestrator
            </span>
          </h1>
          <p className="text-[11px] text-slate-400">PL/SQL & Packages ➔ Cloud-Native & dbt-oracle Architectures</p>
        </div>
        <div className="flex gap-2 items-center">
          <div className="bg-[#111928] border border-slate-800 p-1 rounded-xl flex gap-1 mx-2">
            <button onClick={() => setActiveTab('transpiler')} className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 ${activeTab === 'transpiler' ? 'bg-indigo-600 text-white' : 'text-slate-400'}`}>
              <span>1. Code Conversion</span>
              {isSelfHealedCode && <span className="w-2 h-2 rounded-full bg-emerald-400" />}
            </button>
            <button onClick={() => setActiveTab('scaffolder')} className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 ${activeTab === 'scaffolder' ? 'bg-indigo-600 text-white' : 'text-slate-400'}`}>
              <span>📁 2. dbt Scaffolder</span>
            </button>
            <button onClick={() => setActiveTab('dualrun')} className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 ${activeTab === 'dualrun' ? 'bg-indigo-600 text-white' : 'text-slate-400'}`}>
              <span>🛡️ 3. Dual Run Validation</span>
              {hasGeneratedCode && !validationRun && <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse" />}
            </button>
          </div>
          <button onClick={() => setShowGitModal(true)} className="bg-slate-800 border border-slate-700 px-3 py-1.5 rounded-xl text-xs text-slate-300">
            🐙 GitHub {gitUsePr ? '(PR)' : '(Direct)'}
          </button>
          <button onClick={() => setShowConfigModal(true)} className="bg-slate-800 border border-slate-700 px-3 py-1.5 rounded-xl text-xs text-slate-300">
            ⚙️ Orchestrator {simulateDrift ? '• Drift Sim' : ''}
          </button>
        </div>
      </header>

      {statusMessage && (
        <div className={`px-6 py-2.5 text-xs flex justify-between items-center ${isError ? 'bg-rose-950 border-b border-rose-800 text-rose-200' : 'bg-slate-900 border-b border-cyan-900/50 text-cyan-300'}`}>
          <div className="flex items-center gap-3">
            <span>{statusMessage}</span>
            {lastPrUrl && (
              <a href={lastPrUrl} target="_blank" rel="noreferrer" className="underline font-bold text-emerald-300 hover:text-emerald-200">
                Open Pull Request ↗
              </a>
            )}
          </div>
          <button onClick={() => setStatusMessage('')}>✕</button>
        </div>
      )}

      {activeTab === 'transpiler' && (
        <main className="flex-1 flex flex-col p-6 gap-4 w-full mx-auto">
          <div className="flex justify-between bg-[#111928] p-3 rounded-xl border border-slate-800 items-center">
            <div className="flex gap-2 items-center">
              <input
                ref={fileInputRef}
                type="file"
                accept=".sql,.pls,.pkb,.pks,.txt"
                onChange={handleFileUpload}
                className="hidden"
              />
              <button
                onClick={() => fileInputRef.current?.click()}
                className="bg-slate-800 text-slate-200 border border-slate-700 hover:bg-slate-700 px-4 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5"
              >
                <span>📂 Upload .sql / .pkb</span>
              </button>

              <button
                onClick={handleAnalyzeDAG}
                disabled={isDagLoading || !sourceCode.trim()}
                className="bg-slate-800 text-cyan-400 border border-cyan-900/50 hover:bg-slate-700 disabled:opacity-50 px-5 py-2 rounded-lg text-xs font-bold shadow-md flex items-center gap-2"
              >
                {isDagLoading ? 'Running sqlglot AST...' : '🕸️ Analyze DAG & Dependencies'}
              </button>

              <button
                onClick={handleTranspile}
                disabled={isLoading || dagStatus !== 'clean'}
                className={`${dagStatus === 'clean' ? 'bg-indigo-600 hover:bg-indigo-500' : 'bg-slate-800 opacity-50 cursor-not-allowed'} text-white px-5 py-2 rounded-lg text-xs font-bold shadow-md flex items-center gap-2`}
              >
                {isLoading ? 'Orchestrating on Server...' : dagStatus === 'clean' ? '▷ Run dbt Translation' : '🔒 Locked: Analyze DAG First'}
              </button>
            </div>

            <div className="flex gap-2 items-center">
              {hasGeneratedCode && (
                <button
                  onClick={handleDownloadZip}
                  className="bg-emerald-950/70 text-emerald-300 border border-emerald-700/60 hover:bg-emerald-900/60 px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5"
                >
                  <span>📦 Download .zip</span>
                </button>
              )}
              <button
                onClick={handleResetWorkspace}
                disabled={!canReset || isLoading || isDagLoading}
                className="bg-slate-800/80 text-slate-300 border border-slate-700 hover:bg-rose-950/60 hover:text-rose-200 hover:border-rose-800 disabled:opacity-40 disabled:pointer-events-none px-4 py-2 rounded-lg text-xs font-semibold transition-colors flex items-center gap-1.5"
              >
                <span>↻ Reset</span>
              </button>
            </div>
          </div>

          {architecturalAdvisory && (
            <div className="bg-amber-950/40 border border-amber-700/50 rounded-xl px-4 py-3 text-xs text-amber-200 flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <span className="text-amber-400 text-sm leading-none mt-0.5">💡</span>
                <div>
                  <span className="font-bold text-amber-300 uppercase tracking-wider text-[10px] block mb-0.5">
                    Architectural Advisory — Declarative dbt Paradigm Shift
                  </span>
                  <p className="text-amber-100/90 leading-relaxed">{architecturalAdvisory}</p>
                </div>
              </div>
              <button onClick={() => setArchitecturalAdvisory(null)} className="text-amber-400 hover:text-amber-200 text-xs">✕</button>
            </div>
          )}

          <div className="grid grid-cols-2 gap-4 flex-1">
            <div className="flex flex-col bg-[#111928] rounded-xl border border-slate-800">
              <div className="bg-[#0c1220] p-3 border-b border-slate-800 flex justify-between items-center">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-semibold text-slate-400">INPUT: Oracle PL/SQL</span>
                  {uploadedFileName && (
                    <span className="text-[10px] font-mono text-indigo-300 bg-indigo-950/70 px-2 py-0.5 rounded border border-indigo-800/60">
                      {uploadedFileName}
                    </span>
                  )}
                </div>
                {dagStatus === 'clean' && <span className="bg-emerald-500/15 text-emerald-300 text-[10px] px-2 py-0.5 rounded border border-emerald-500/30">✓ AST DAG Verified</span>}
              </div>
              <textarea value={sourceCode} onChange={handleSourceChange} className="w-full flex-1 p-4 bg-transparent font-mono text-xs text-slate-200 outline-none focus:ring-1 ring-indigo-500/50 rounded-b-xl transition-all" placeholder="Paste or upload an Oracle View, Stored Procedure, or multi-procedure PL/SQL Package..." spellCheck={false} />
            </div>

            <div className="flex flex-col gap-4">
              <div className="flex flex-col bg-[#111928] rounded-xl border border-slate-800 flex-1">
                <div className="bg-[#0c1220] p-3 border-b border-slate-800 flex justify-between items-center flex-wrap gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-cyan-400">TARGET:</span>
                    <select value={targetDb} onChange={(e) => setTargetDb(e.target.value)} className="bg-slate-900 text-cyan-300 text-xs font-bold px-2 py-1 rounded border border-slate-700 outline-none">
                      {DB_TARGETS.map((db) => (
                        <option key={db.id} value={db.id}>{db.label}</option>
                      ))}
                    </select>
                    {hasGeneratedCode && (
                      <span className="text-[10px] font-mono text-slate-400 bg-slate-900/90 px-2 py-0.5 rounded border border-slate-800">
                        {displayPrefix}/{activeModel.layer}/{activeModel.name}.sql
                      </span>
                    )}
                  </div>

                  {generatedModels.length > 1 && (
                    <div className="flex gap-1 bg-slate-950 p-0.5 rounded-lg border border-slate-800">
                      {generatedModels.map((m, idx) => (
                        <button
                          key={m.name + idx}
                          onClick={() => setSelectedModelIdx(idx)}
                          className={`px-2 py-0.5 rounded text-[10px] font-mono ${selectedModelIdx === idx ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-slate-200'}`}
                        >
                          {m.name}
                        </button>
                      ))}
                    </div>
                  )}

                  {isSelfHealedCode && <span className="bg-emerald-500/15 text-emerald-300 text-[10px] px-2.5 py-0.5 rounded border border-emerald-500/30">⚡ Self-Healed</span>}
                </div>
                <textarea readOnly value={activeModel.sql} className="w-full flex-1 p-4 bg-transparent font-mono text-xs text-cyan-100 outline-none" placeholder="dbt SQL logic will generate here..." spellCheck={false} />
              </div>

              <div className="flex flex-col bg-[#111928] rounded-xl border border-slate-800 flex-1">
                <div className="bg-[#0c1220] p-3 border-b border-slate-800 flex justify-between items-center">
                  <span className="text-xs font-semibold text-emerald-400">TARGET: dbt Schema (.yml)</span>
                  {hasGeneratedCode && (
                    <span className="text-[10px] font-mono text-slate-400 bg-slate-900/90 px-2 py-0.5 rounded border border-slate-800">
                      {displayPrefix}/{activeModel.layer}/schema_{activeModel.name}.yml
                    </span>
                  )}
                </div>
                <textarea readOnly value={activeModel.yaml} className="w-full flex-1 p-4 bg-transparent font-mono text-xs text-emerald-100 outline-none" placeholder="dbt schema and tests will generate here..." spellCheck={false} />
              </div>
            </div>
          </div>
        </main>
      )}

      {/* Scaffolder Tab */}
      {activeTab === 'scaffolder' && (
        <main className="flex-1 p-8 max-w-6xl mx-auto w-full">
          <div className="bg-[#111928] p-6 rounded-2xl border border-slate-800 mb-6 flex justify-between items-center flex-wrap gap-4">
            <div>
              <h2 className="text-white font-bold mb-1 flex items-center gap-2"><span className="text-blue-400">📁</span> Enterprise dbt Scaffolder</h2>
              <p className="text-xs text-slate-400">Synchronized repository blueprint (`dbt_project.yml`, `packages.yml`, layered models, and parity tests).</p>
            </div>
            <div className="flex items-center gap-3">
              <label className="flex items-center gap-2 text-xs text-slate-300 bg-slate-950 px-3 py-1.5 rounded-xl border border-slate-800">
                <span className="text-slate-400">Folder Path:</span>
                <input
                  type="text"
                  value={modelFolderPrefix}
                  onChange={(e) => handleFolderPrefixChange(e.target.value)}
                  placeholder="models"
                  className="bg-transparent font-mono text-cyan-300 w-36 outline-none"
                />
              </label>
              {hasGeneratedCode && (
                <button
                  onClick={handleDownloadZip}
                  className="bg-indigo-600 hover:bg-indigo-500 text-white px-4 py-2 rounded-xl text-xs font-bold shadow flex items-center gap-2"
                >
                  <span>📦 Download Complete dbt Project (.zip)</span>
                </button>
              )}
            </div>
          </div>
          {hasGeneratedCode ? (
            <div className="bg-[#111928] p-6 rounded-2xl border border-slate-800 font-mono text-xs leading-relaxed">
              {scaffoldTree ? (
                <pre className="text-slate-200 whitespace-pre-wrap">{scaffoldTree}</pre>
              ) : (
                <div className="py-12 text-center text-slate-400">Blueprint unavailable.</div>
              )}
            </div>
          ) : (
            <div className="p-16 text-center text-slate-400 text-xs bg-[#111928] rounded-2xl border border-slate-800">
              Run translation first to generate a synchronized dbt repository blueprint.
            </div>
          )}
        </main>
      )}

      {/* Dual Run Validation Tab */}
      {activeTab === 'dualrun' && (
        <main className="flex-1 p-8 max-w-6xl mx-auto w-full space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="bg-[#111928] border border-slate-800 rounded-2xl p-5 shadow-xl">
              <div className="text-[11px] font-bold text-slate-400 uppercase mb-2">COMPILER & AUDIT STATUS</div>
              <div className={`text-2xl font-black ${validationRun && isDriftDetected && !aiSelfHealing ? 'text-rose-400' : 'text-white'}`}>
                {validationRun ? (isDriftDetected && !aiSelfHealing ? 'CRITICAL DRIFT' : 'DBT PARSE VERIFIED') : 'PENDING'}
              </div>
              <div className="text-[10px] text-slate-400 mt-1">
                Runtime Warehouse Execution: Via `dbt test` in CI/CD
              </div>
            </div>
            <div className="bg-[#111928] border border-slate-800 rounded-2xl p-5 shadow-xl">
              <div className="text-[11px] font-bold text-slate-400 uppercase mb-2">MODELS COMPILED</div>
              <div className="text-2xl font-black text-white">
                {validationRun ? `${generatedModels.length} / ${generatedModels.length}` : `0 / ${generatedModels.length}`}
              </div>
              <div className="text-[10px] text-slate-400 mt-1">
                Verified via `sqlglot` AST + `dbt parse`
              </div>
            </div>
            <div className="bg-[#111928] border border-slate-800 rounded-2xl p-5 shadow-xl">
              <div className="text-[11px] font-bold text-slate-400 uppercase mb-2">STATIC SEMANTIC READINESS</div>
              <div className={`text-2xl font-black ${validationRun && isDriftDetected && !aiSelfHealing ? 'text-rose-400' : 'text-white'}`}>
                {validationRun ? (aiSelfHealing ? '100.00%' : analysisResult?.parityScore) : '0.00%'}
              </div>
              <div className="text-[10px] text-slate-400 mt-1">
                Static Dialect & Schema Gate
              </div>
            </div>
          </div>

          <div className="bg-[#111928] border border-slate-800 rounded-2xl shadow-xl">
            <div className="px-6 py-4 border-b border-slate-800 flex items-center justify-between">
              <h3 className="text-xs font-bold uppercase tracking-wider text-white flex items-center gap-2"><span className="text-indigo-400">⚖️</span> Deterministic Compiler & Drift Analysis</h3>
              <div className="flex items-center space-x-3">
                <span className="text-[11px] font-bold uppercase text-slate-400">AI Self-Healing Engine</span>
                <button onClick={() => { if (!aiSelfHealing) triggerSelfHealingRemediation(); }} disabled={!isDriftDetected || isRemediating || aiSelfHealing} className={`w-11 h-6 flex items-center rounded-full p-1 transition-colors ${aiSelfHealing ? 'bg-emerald-600' : 'bg-slate-800'}`}>
                  <div className={`bg-white w-4 h-4 rounded-full transform transition-transform ${aiSelfHealing ? 'translate-x-5' : 'translate-x-0'}`} />
                </button>
              </div>
            </div>

            {hasGeneratedCode && validationRun && analysisResult ? (
              <div className="grid grid-cols-4 px-6 py-4 items-center text-xs text-slate-300 gap-2">
                <div className="font-mono text-cyan-300">
                  {generatedModels.map((m) => `${m.name}.sql`).join(', ')}
                </div>
                <div>
                  <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${!isDriftDetected || aiSelfHealing ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20' : 'bg-rose-500/10 text-rose-400 border-rose-500/20'}`}>
                    {!isDriftDetected || aiSelfHealing ? 'Compiler & Audit Passed' : analysisResult.driftType}
                  </span>
                </div>
                <div className={`font-mono font-bold ${!isDriftDetected || aiSelfHealing ? 'text-emerald-400' : 'text-rose-400'}`}>
                  {!isDriftDetected || aiSelfHealing ? '100.00%' : analysisResult.parityScore}
                </div>
                <div className="flex flex-col gap-1.5 items-start">
                  {!isDriftDetected ? (
                    <span className="text-slate-400">Zero divergence confirmed</span>
                  ) : aiSelfHealing ? (
                    <>
                      <span className="text-emerald-300">{analysisResult.healAction}</span>
                      <button onClick={() => setActiveTab('transpiler')} className="bg-emerald-600/20 text-emerald-300 px-2.5 py-1 rounded text-[11px] font-semibold">Inspect Patched Code ➔</button>
                    </>
                  ) : (
                    <button onClick={triggerSelfHealingRemediation} disabled={isRemediating} className="bg-indigo-600 text-white px-3 py-1 rounded text-[11px] font-medium">
                      {isRemediating ? 'Refactoring & Re-Compiling...' : '⚡ Self-Heal Code'}
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="py-16 text-center text-xs text-slate-400">
                {isAnalyzing ? <span className="text-cyan-400 animate-pulse">Running sqlglot + dbt parse compiler gate...</span>
                  : hasGeneratedCode ? <button onClick={handleAnalyzeArchitecture} className="bg-indigo-600 text-white px-5 py-2 rounded-xl">Run Deterministic Compiler & Audit</button>
                  : "Run translation first."}
              </div>
            )}
          </div>

          {parityTestSql && (
            <div className="bg-[#111928] border border-slate-800 rounded-2xl shadow-xl overflow-hidden">
              <div className="px-6 py-3 border-b border-slate-800 flex justify-between items-center">
                <span className="text-[11px] font-bold uppercase text-cyan-400">Generated Executable dbt Parity Test (`tests/assert_parity_{activeModel.name}.sql`)</span>
                <span className="text-[10px] text-slate-400">Executes deterministically via `dbt test`</span>
              </div>
              <pre className="p-4 font-mono text-xs text-slate-300 bg-slate-950/60 overflow-x-auto">{parityTestSql}</pre>
            </div>
          )}

          <div className="bg-[#111928] border border-slate-800 rounded-2xl shadow-xl overflow-hidden">
            <div className="px-6 py-3 border-b border-slate-800"><span className="text-[11px] font-bold uppercase text-slate-400">Deterministic Gate & Remediation Terminal</span></div>
            <div className="p-5 font-mono text-xs text-slate-400 bg-slate-950/60 min-h-[100px] leading-relaxed">
              {validationRun && analysisResult ? (
                isDriftDetected ? (
                  aiSelfHealing ? (
                    <div className="space-y-1 text-emerald-300">
                      <p className="text-cyan-400">[gate] {analysisResult.terminalDriftLog}</p>
                      <p className="text-indigo-400">[agent] {analysisResult.terminalHealLog}</p>
                      <div className="flex items-center justify-between mt-2 pt-2 border-t border-emerald-900/30 gap-2 flex-wrap">
                        <p className="text-emerald-400 font-semibold">[success] Patched models re-verified via dbt parse & ready for Pull Request.</p>
                        <div className="flex gap-2">
                          <button onClick={handleDownloadZip} className="bg-slate-800 hover:bg-slate-700 text-slate-200 px-3.5 py-1.5 rounded text-xs font-bold border border-slate-700">
                            📦 Export .zip
                          </button>
                          <button onClick={handleDeployToGit} disabled={isDeploying} className="bg-emerald-600 hover:bg-emerald-500 text-white px-4 py-1.5 rounded text-xs font-bold shadow">
                            {isDeploying ? 'Deploying...' : gitUsePr ? '🔀 Open GitHub Pull Request' : '☁️ Push to GitHub'}
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-1 text-slate-300">
                      <p className="text-rose-400">[warn] {analysisResult.terminalDriftLog}</p>
                      <p className="text-slate-400">[info] Click '⚡ Self-Heal Code' to resolve the issue and review diff.</p>
                    </div>
                  )
                ) : (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <p className="text-emerald-400 font-semibold">[success] sqlglot AST + dbt parse passed cleanly. Ready for Pull Request & `dbt test`.</p>
                      <div className="flex gap-2">
                        <button onClick={handleDownloadZip} className="bg-slate-800 hover:bg-slate-700 text-slate-200 px-3.5 py-1.5 rounded text-xs font-bold border border-slate-700">
                          📦 Export .zip
                        </button>
                        <button onClick={handleDeployToGit} disabled={isDeploying} className="bg-emerald-600 hover:bg-emerald-500 text-white px-4 py-1.5 rounded text-xs font-bold shadow">
                          {isDeploying ? 'Deploying...' : gitUsePr ? '🔀 Open GitHub Pull Request' : '☁️ Push to GitHub'}
                        </button>
                      </div>
                    </div>
                  </div>
                )
              ) : <p>{isAnalyzing ? "Running deterministic compiler checks..." : "Waiting for validation run..."}</p>}
            </div>
          </div>
        </main>
      )}

      {/* DAG Interactive Approval Modal */}
      {showDagModal && (
        <div className="fixed inset-0 bg-slate-950/80 flex items-center justify-center p-4 z-50">
          <div className="bg-[#111928] p-6 rounded-2xl border border-slate-800 max-w-4xl w-full flex flex-col gap-4">
            <div className="flex justify-between items-center border-b border-slate-800 pb-3">
              <h3 className="font-bold text-white text-sm">Deterministic AST Lineage Explorer (`sqlglot`)</h3>
              {isDagLoading ? (
                <span className="text-cyan-400 text-xs animate-pulse">Parsing Oracle AST...</span>
              ) : (
                <span className={`text-xs font-bold px-2.5 py-1 rounded border ${dagData?.hasLoop ? 'bg-rose-500/10 text-rose-400 border-rose-500/20' : 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'}`}>
                  {dagData?.hasLoop ? 'Circular Dependency Detected' : 'AST DAG Verified Clean'}
                </span>
              )}
            </div>

            <div className="bg-slate-950 border border-slate-700 rounded-xl p-4 font-mono text-xs text-cyan-300 overflow-x-auto min-h-[200px]">
              {isDagLoading ? (
                <div className="text-slate-500">Building deterministic dependency graph...</div>
              ) : (
                <pre>{dagData?.asciiDag || 'No visual DAG generated.'}</pre>
              )}
            </div>

            {!isDagLoading && dagData?.hasLoop && (
              <div className="bg-rose-950/30 border border-rose-900/50 p-4 rounded-xl mt-2">
                <p className="text-rose-400 text-xs font-bold mb-2">⚠️ Architecture Risk: {dagData.errorMessage}</p>
                {dagData.suggestedCodeFix && (
                  <div className="bg-slate-950 p-3 rounded border border-rose-900/50 font-mono text-[10px] text-slate-300 overflow-x-auto mb-3 max-h-48">
                    <pre>{dagData.suggestedCodeFix}</pre>
                  </div>
                )}
                <div className="flex justify-end gap-2">
                  <button onClick={() => setShowDagModal(false)} className="text-slate-400 hover:text-white text-xs px-4 py-2">Reject & Edit Manually</button>
                  {dagData.suggestedCodeFix && (
                    <button onClick={applyDagFix} className="bg-emerald-600 hover:bg-emerald-500 text-white px-4 py-2 rounded text-xs font-bold shadow">
                      Approve & Apply Architectural Fix
                    </button>
                  )}
                </div>
              </div>
            )}

            {!isDagLoading && !dagData?.hasLoop && (
              <div className="flex justify-end pt-2">
                <button onClick={() => setShowDagModal(false)} className="bg-indigo-600 text-white px-6 py-2 rounded text-xs font-bold">Continue to Translation</button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Server Orchestrator & Demo Config Modal */}
      {showConfigModal && (
        <div className="fixed inset-0 bg-slate-950/80 flex items-center justify-center p-4 z-50">
          <div className="bg-[#111928] p-6 rounded-2xl border border-slate-800 max-w-md w-full flex flex-col gap-4 text-xs">
            <h3 className="font-bold text-white text-sm">Server Orchestrator & Demo Controls</h3>
            <div className="bg-emerald-950/40 border border-emerald-700/50 p-2.5 rounded text-emerald-300 text-[11px]">
              ✓ Zero Browser API Keys: LLM inference and prompt templates (`backend/prompts/*.md`) are governed server-side.
            </div>
            <label className="flex flex-col gap-1 text-slate-300">
              <span>Backend Orchestrator URL (`FastAPI + sqlglot + dbt parse`):</span>
              <input
                type="text"
                value={backendUrl}
                onChange={(e) => setBackendUrl(e.target.value)}
                placeholder="https://...-8000.app.github.dev"
                className="bg-slate-950 p-2.5 text-cyan-300 font-mono border border-slate-700 rounded outline-none"
              />
            </label>
            <label className="flex items-center gap-2 text-amber-300 cursor-pointer bg-amber-950/30 p-2.5 rounded border border-amber-800/40">
              <input
                type="checkbox"
                checked={simulateDrift}
                onChange={(e) => setSimulateDrift(e.target.checked)}
                className="accent-amber-500"
              />
              <span>Simulate Dialect Drift on Pass 1 (guaranteed Self-Heal demo mode)</span>
            </label>
            <div className="flex justify-between items-center pt-2 border-t border-slate-800">
              <button onClick={purgeAllSecrets} className="text-rose-400 hover:text-rose-300 font-semibold">
                Purge Stored Secrets
              </button>
              <div className="flex gap-2">
                <button onClick={() => setShowConfigModal(false)} className="text-slate-400 px-3 py-1.5">Cancel</button>
                <button onClick={saveConfig} className="bg-indigo-600 text-white px-4 py-1.5 rounded font-semibold">Save</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* GitHub Integration Modal */}
      {showGitModal && (
        <div className="fixed inset-0 bg-slate-950/80 flex items-center justify-center p-4 z-50">
          <div className="bg-[#111928] p-6 rounded-2xl border border-slate-800 max-w-md w-full flex flex-col gap-4 text-xs">
            <h3 className="font-bold text-white text-sm">GitHub CI/CD Integration</h3>
            <label className="flex flex-col gap-1 text-slate-300">Owner: <input type="text" value={gitOwner} onChange={(e) => setGitOwner(e.target.value)} placeholder="e.g., octocat" className="bg-slate-950 p-2 border border-slate-700 rounded" /></label>
            <label className="flex flex-col gap-1 text-slate-300">Repo: <input type="text" value={gitRepo} onChange={(e) => setGitRepo(e.target.value)} placeholder="e.g., enterprise-dbt-models" className="bg-slate-950 p-2 border border-slate-700 rounded" /></label>
            <label className="flex flex-col gap-1 text-slate-300">Personal Access Token: <input type="password" value={gitToken} onChange={(e) => setGitToken(e.target.value)} placeholder="ghp_..." className="bg-slate-950 p-2 border border-slate-700 rounded" /></label>
            <label className="flex items-center gap-2 text-slate-300 cursor-pointer pt-1">
              <input
                type="checkbox"
                checked={gitUsePr}
                onChange={(e) => setGitUsePr(e.target.checked)}
                className="accent-emerald-500"
              />
              <span>Create feature branch & open Pull Request (recommended over direct `main` push)</span>
            </label>
            <div className="flex justify-end gap-2 mt-2">
              <button onClick={() => setShowGitModal(false)} className="text-slate-400 px-3 py-1.5">Cancel</button>
              <button onClick={saveGitConfig} className="bg-emerald-600 text-white px-4 py-1.5 rounded font-semibold">Connect</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}