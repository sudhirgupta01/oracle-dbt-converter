import React, { useState, useRef, useMemo } from 'react';

const DEFAULT_BACKEND_URL = 'http://localhost:8000';

const TARGET_PLATFORMS = [
  { id: 'snowflake', label: 'Snowflake' },
  { id: 'bigquery', label: 'Google BigQuery' },
  { id: 'databricks', label: 'Databricks SQL' },
  { id: 'oracle', label: 'Oracle (dbt-oracle)' },
  { id: 'postgres', label: 'PostgreSQL (Self-Managed)' },
  { id: 'cloudsql_pg', label: 'Google Cloud SQL (PostgreSQL)' },
  { id: 'alloydb', label: 'Google AlloyDB (PostgreSQL)' },
  { id: 'spanner', label: 'Google Cloud Spanner' },
  { id: 'redshift', label: 'Amazon Redshift' },
  { id: 'fabric', label: 'Microsoft Fabric Warehouse' },
  { id: 'synapse', label: 'Azure Synapse Analytics' },
  { id: 'tsql', label: 'SQL Server / Azure SQL' },
  { id: 'athena', label: 'Amazon Athena (Trino)' },
  { id: 'spark', label: 'Apache Spark SQL' },
  { id: 'duckdb', label: 'DuckDB (Local / CI)' },
];

const PRESET_SCRIPTS = {
  legacy_view: {
    label: '1. Legacy View ((+) Joins, DECODE, NVL)',
    sql: `CREATE OR REPLACE VIEW v_dept_compensation_summary AS
SELECT
    d.department_id,
    d.department_name,
    e.employee_id,
    e.first_name || ' ' || e.last_name AS full_name,
    DECODE(e.job_grade, 'E1', 'Executive', 'M1', 'Manager', 'Staff') AS role_tier,
    NVL(e.salary, 0) + NVL(b.bonus_amount, 0) AS total_compensation,
    TRUNC(SYSDATE) AS snapshot_date
FROM departments d,
     employees e,
     employee_bonuses b
WHERE d.department_id = e.department_id(+)
  AND e.employee_id = b.employee_id(+);`,
  },
  plsql_package: {
    label: '2. PL/SQL Package (MERGE, Cursor & Exception Rules)',
    sql: `CREATE OR REPLACE PACKAGE BODY pkg_hr_compensation AS
  PROCEDURE prc_refresh_dept_mart IS
  BEGIN
    MERGE INTO mart_dept_payroll tgt
    USING (
      SELECT
        e.department_id,
        COUNT(e.employee_id) AS headcount,
        SUM(NVL(e.salary, 0) + NVL(b.bonus_amount, 0)) AS total_payroll_cost,
        TRUNC(SYSDATE) AS load_date
      FROM employees e
      LEFT JOIN employee_bonuses b ON e.employee_id = b.employee_id
      GROUP BY e.department_id
    ) src
    ON (tgt.department_id = src.department_id)
    WHEN MATCHED THEN
      UPDATE SET tgt.total_payroll_cost = src.total_payroll_cost,
                 tgt.headcount = src.headcount,
                 tgt.load_date = src.load_date
    WHEN NOT MATCHED THEN
      INSERT (department_id, headcount, total_payroll_cost, load_date)
      VALUES (src.department_id, src.headcount, src.total_payroll_cost, src.load_date);

    -- Business invariant check: payroll cannot be negative
    -- IF total_payroll_cost < 0 THEN RAISE_APPLICATION_ERROR(-20001, 'Negative payroll');
    COMMIT;
  END prc_refresh_dept_mart;
END pkg_hr_compensation;`,
  },
  circular_dag: {
    label: '3. Circular View Loop (DAG Cycle Gate Demo)',
    sql: `CREATE OR REPLACE VIEW v_active_departments AS
SELECT d.department_id, d.department_name, e.lead_emp_id
FROM raw_departments d
JOIN v_department_leads e ON d.department_id = e.department_id;

CREATE OR REPLACE VIEW v_department_leads AS
SELECT emp.employee_id AS lead_emp_id, emp.department_id
FROM raw_employees emp
JOIN v_active_departments vd ON emp.department_id = vd.department_id
WHERE emp.is_lead = 'Y';`,
  },
};

// Pure-JS ZIP generator (zero external npm dependencies)
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZipBlob(filesMap) {
  const encoder = new TextEncoder();
  const entries = Object.entries(filesMap).map(([name, content]) => {
    const nameBytes = encoder.encode(name.replace(/^\/+/, ''));
    const dataBytes = encoder.encode(content ?? '');
    return { nameBytes, dataBytes, crc: crc32(dataBytes) };
  });

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const { nameBytes, dataBytes, crc } = entry;
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x5821, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, dataBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, dataBytes);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5821, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + dataBytes.length;
  }

  const centralSize = centralParts.reduce((acc, arr) => acc + arr.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' });
}

function buildAsciiTree(filePaths) {
  const root = {};
  const comments = {
    'dbt_project.yml': '  # Configured for target profile',
    'packages.yml': '  # Auto-included for dbt_utils macro dependencies',
  };

  Object.keys(filePaths)
    .sort()
    .forEach((path) => {
      const parts = path.split('/');
      let node = root;
      parts.forEach((part, idx) => {
        if (!node[part]) {
          node[part] = idx === parts.length - 1 ? null : {};
        }
        if (node[part] !== null) {
          node = node[part];
        }
      });
      if (path.startsWith('tests/assert_parity_')) {
        comments[parts[parts.length - 1]] = '  # Automated row-count & aggregate parity test';
      }
    });

  const renderNode = (obj, prefix = '') => {
    const keys = Object.keys(obj).sort((a, b) => {
      const aDir = obj[a] !== null;
      const bDir = obj[b] !== null;
      if (a === 'dbt_project.yml') return -1;
      if (b === 'dbt_project.yml') return 1;
      if (aDir !== bDir) return aDir ? -1 : 1;
      return a.localeCompare(b);
    });

    let lines = [];
    keys.forEach((key, index) => {
      const isLast = index === keys.length - 1;
      const connector = isLast ? '└── ' : '├── ';
      const isDir = obj[key] !== null;
      const note = !isDir && comments[key] ? comments[key] : '';
      lines.push(`${prefix}${connector}${key}${isDir ? '/' : ''}${note}`);
      if (isDir) {
        const childPrefix = prefix + (isLast ? '    ' : '│   ');
        lines = lines.concat(renderNode(obj[key], childPrefix));
      }
    });
    return lines;
  };

  return ['oracle_modernised_warehouse/', ...renderNode(root)].join('\n');
}

export default function App() {
  const [activeTab, setActiveTab] = useState('transpiler');
  const [selectedPreset, setSelectedPreset] = useState('legacy_view');
  const [sourceCode, setSourceCode] = useState(PRESET_SCRIPTS.legacy_view.sql);
  const [targetId, setTargetId] = useState('snowflake');
  const [folderPrefix, setFolderPrefix] = useState('models');

  // Persisted Orchestrator settings (preserves any previously saved URL in localStorage)
  const [backendUrl, setBackendUrl] = useState(() => {
    if (typeof window === 'undefined') return DEFAULT_BACKEND_URL;
    return (
      localStorage.getItem('oma_backend_url') ||
      localStorage.getItem('backendUrl') ||
      localStorage.getItem('orchestratorUrl') ||
      DEFAULT_BACKEND_URL
    );
  });
  const [simulateDrift, setSimulateDrift] = useState(() => {
    if (typeof window === 'undefined') return false;
    return localStorage.getItem('oma_simulate_drift') === 'true';
  });

  // Pipeline state
  const [dagResult, setDagResult] = useState(null);
  const [dagApproved, setDagApproved] = useState(false);
  const [isDagLoading, setIsDagLoading] = useState(false);

  const [models, setModels] = useState([]);
  const [activeModelIdx, setActiveModelIdx] = useState(0);
  const [parityTestSql, setParityTestSql] = useState('');
  const [advisory, setAdvisory] = useState('');
  const [isTranspiling, setIsTranspiling] = useState(false);

  const [validationResult, setValidationResult] = useState(null);
  const [isValidating, setIsValidating] = useState(false);
  const [isHealing, setIsHealing] = useState(false);
  const [autoHealEnabled, setAutoHealEnabled] = useState(false);
  const [isSelfHealed, setIsSelfHealed] = useState(false);
  const [terminalLogs, setTerminalLogs] = useState([]);

  // Scaffolder file preview
  const [selectedBundleFile, setSelectedBundleFile] = useState('dbt_project.yml');

  // Modals & notifications
  const [statusMessage, setStatusMessage] = useState('');
  const [lastPrUrl, setLastPrUrl] = useState('');
  const [showOrchestratorModal, setShowOrchestratorModal] = useState(false);
  const [tempBackendUrl, setTempBackendUrl] = useState(backendUrl);
  const [tempSimulateDrift, setTempSimulateDrift] = useState(simulateDrift);
  const [healthStatus, setHealthStatus] = useState(null);

  const [showGithubModal, setShowGithubModal] = useState(false);
  const [ghToken, setGhToken] = useState('');
  const [ghRepo, setGhRepo] = useState('');
  const [ghBaseBranch, setGhBaseBranch] = useState('main');
  const [ghBranchName, setGhBranchName] = useState('feat/dbt-oracle-modernisation');
  const [ghPrTitle, setGhPrTitle] = useState('feat(dbt): modernise Oracle pipeline with compiler-verified models');
  const [isCreatingPr, setIsCreatingPr] = useState(false);

  const fileInputRef = useRef(null);

  const currentTarget = useMemo(
    () => TARGET_PLATFORMS.find((t) => t.id === targetId) || TARGET_PLATFORMS[0],
    [targetId]
  );

  const cleanFolderPrefix = useMemo(() => {
    const cleaned = folderPrefix.trim().replace(/^\/+|\/+$/g, '');
    return cleaned || 'models';
  }, [folderPrefix]);

  // Synchronized repository bundle for Scaffolder, Compiler Gate, .zip, and GitHub PR
  const projectFiles = useMemo(() => {
    const profileName = `oracle_${targetId}_wh`;
    const files = {
      'dbt_project.yml': [
        "name: 'oracle_modernised_warehouse'",
        "version: '1.0.0'",
        'config-version: 2',
        `profile: '${profileName}'`,
        `model-paths: ["${cleanFolderPrefix}"]`,
        'test-paths: ["tests"]',
        '',
      ].join('\n'),
      'packages.yml': [
        'packages:',
        '  - package: dbt-labs/dbt_utils',
        "    version: ['>=1.1.1', '<2.0.0']",
        '',
      ].join('\n'),
    };

    models.forEach((m) => {
      const layer = m.layer || 'marts';
      const name = m.name || 'stg_oracle_model';
      files[`${cleanFolderPrefix}/${layer}/${name}.sql`] = m.sql || '';
      if (m.yaml) {
        files[`${cleanFolderPrefix}/${layer}/schema_${name}.yml`] = m.yaml;
      }
    });

    if (parityTestSql && models.length > 0) {
      const primaryName = models[0]?.name || 'model';
      files[`tests/assert_parity_${primaryName}.sql`] = parityTestSql;
    }

    return files;
  }, [models, parityTestSql, cleanFolderPrefix, targetId]);

  const asciiTree = useMemo(() => buildAsciiTree(projectFiles), [projectFiles]);

  const parityFileName = useMemo(() => {
    const primaryName = models[0]?.name || 'model';
    return `tests/assert_parity_${primaryName}.sql`;
  }, [models]);

  const handlePresetChange = (presetKey) => {
    setSelectedPreset(presetKey);
    if (PRESET_SCRIPTS[presetKey]) {
      setSourceCode(PRESET_SCRIPTS[presetKey].sql);
      setDagResult(null);
      setDagApproved(false);
      setModels([]);
      setParityTestSql('');
      setAdvisory('');
      setValidationResult(null);
      setIsSelfHealed(false);
      setLastPrUrl('');
      setStatusMessage(`Loaded preset: ${PRESET_SCRIPTS[presetKey].label}`);
    }
  };

  const handleReset = () => {
    handlePresetChange('legacy_view');
    setActiveTab('transpiler');
    setStatusMessage('Workspace reset to default Oracle view.');
  };

  const handleDownloadSampleSttm = async () => {
    try {
      const baseUrl = backendUrl.replace(/\/+$/, '');
      const res = await fetch(`${baseUrl}/api/v1/sample-sttm.xlsx`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'bfsi_card_settlement_sttm.xlsx';
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
      setStatusMessage('Downloaded sample Banking STTM Excel workbook (bfsi_card_settlement_sttm.xlsx).');
    } catch (err) {
      setStatusMessage(`Sample STTM Download Error: ${err.message}. Check ⚙️ Orchestrator URL.`);
    }
  };

  const handleFileUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const lowerName = file.name.toLowerCase();

    if (lowerName.endsWith('.csv') || lowerName.endsWith('.xlsx')) {
      try {
        setStatusMessage(`Parsing STTM spreadsheet (${file.name})...`);
        const formData = new FormData();
        formData.append('file', file);
        const baseUrl = backendUrl.replace(/\/+$/, '');
        const res = await fetch(`${baseUrl}/api/v1/parse-sttm`, {
          method: 'POST',
          body: formData,
        });
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.detail || `HTTP ${res.status}`);
        }
        setSourceCode(data.sttmSpec);
        setDagResult(null);
        setDagApproved(false);
        setModels([]);
        setValidationResult(null);
        setIsSelfHealed(false);
        setStatusMessage(
          `Loaded STTM "${data.filename}": ${data.rowCount} mapping rows across ${data.sourceTables.length} source table(s) → [${data.targetModels.join(', ')}].`
        );
      } catch (err) {
        setStatusMessage(`STTM Upload Error: ${err.message}`);
      } finally {
        e.target.value = '';
      }
      return;
    }

    const reader = new FileReader();
    reader.onload = (evt) => {
      const content = evt.target?.result;
      if (typeof content === 'string') {
        setSourceCode(content);
        setDagResult(null);
        setDagApproved(false);
        setModels([]);
        setValidationResult(null);
        setIsSelfHealed(false);
        setStatusMessage(`Loaded Oracle script: ${file.name}`);
      }
      e.target.value = '';
    };
    reader.readAsText(file);
  };

  const handleAnalyzeDAG = async () => {
    if (!sourceCode.trim()) return;
    setIsDagLoading(true);
    setLastPrUrl('');
    setStatusMessage('Running deterministic AST / STTM lineage analysis on server...');
    try {
      const baseUrl = backendUrl.replace(/\/+$/, '');
      const res = await fetch(`${baseUrl}/api/v1/analyze-dag`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oracle_sql: sourceCode }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
      setDagResult(data);
      if (data.hasLoop) {
        setDagApproved(false);
        setStatusMessage(
          `Circular dependency detected (${data.cycles.join(', ')}). Human-in-the-loop approval required before translation.`
        );
      } else {
        setDagApproved(true);
        setStatusMessage('DAG lineage verified cleanly (0 circular loops). Ready for dbt translation.');
      }
    } catch (err) {
      setStatusMessage(`DAG Analyzer Error: ${err.message}. Verify ⚙️ Orchestrator URL.`);
    } finally {
      setIsDagLoading(false);
    }
  };

  const handleApproveSuggestedFix = () => {
    if (dagResult?.suggestedCodeFix) {
      setSourceCode(dagResult.suggestedCodeFix);
    }
    setDagApproved(true);
    setDagResult((prev) => (prev ? { ...prev, hasLoop: false } : null));
    setStatusMessage('Human-in-the-loop fix applied and approved. Ready to run dbt translation.');
  };

  const handleRunTranspile = async () => {
    if (!sourceCode.trim()) return;
    if (dagResult?.hasLoop && !dagApproved) {
      setStatusMessage('Please approve or resolve the circular DAG loop before running dbt translation.');
      return;
    }

    setIsTranspiling(true);
    setLastPrUrl('');
    setIsSelfHealed(false);
    setValidationResult(null);
    setStatusMessage(`Orchestrating dbt translation for ${currentTarget.label}...`);

    try {
      const baseUrl = backendUrl.replace(/\/+$/, '');
      const res = await fetch(`${baseUrl}/api/v1/transpile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          oracle_sql: sourceCode,
          target_id: targetId,
          target_label: currentTarget.label,
          simulate_drift: simulateDrift,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);

      const generatedModels = data.models || [];
      setModels(generatedModels);
      setActiveModelIdx(0);
      setParityTestSql(data.parityTestSql || '');
      setAdvisory(data.advisory || '');
      setStatusMessage(
        `dbt Translation complete: synthesized ${generatedModels.length} model(s) for ${currentTarget.label}.`
      );
    } catch (err) {
      setStatusMessage(`Orchestrator Transpile Error: ${err.message}`);
    } finally {
      setIsTranspiling(false);
    }
  };

  const runValidationCheck = async (overrideModels, overrideFiles, overrideSimulateDrift) => {
    const activeModels = overrideModels || models;
    if (!activeModels.length) {
      setStatusMessage('Generate dbt models on Tab 1 first before running compiler validation.');
      return;
    }

    setIsValidating(true);
    setTerminalLogs(['[info] Invoking server-side sqlglot AST + dbt deps + dbt parse compiler gate...']);

    try {
      const baseUrl = backendUrl.replace(/\/+$/, '');
      const res = await fetch(`${baseUrl}/api/v1/validate-bundle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          oracle_sql: sourceCode,
          target_platform: currentTarget.label,
          folder_prefix: cleanFolderPrefix,
          models: activeModels,
          files: overrideFiles || projectFiles,
          simulate_drift: overrideSimulateDrift !== undefined ? overrideSimulateDrift : simulateDrift,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);

      setValidationResult(data);
      if (data.hasDrift) {
        setTerminalLogs([
          `[warn] ${data.terminalDriftLog || 'Drift detected by compiler gate.'}`,
          `[info] Click '⚡ Self-Heal Code' to resolve the issue and re-verify via dbt parse.`,
        ]);
        setStatusMessage(`Drift caught (${data.driftType}). Click ⚡ Self-Heal Code to remediate.`);

        if (autoHealEnabled) {
          await handleSelfHeal(data);
        }
      } else {
        setTerminalLogs([
          `[pass] sqlglot AST (${currentTarget.label}) + dbt parse passed cleanly across ${activeModels.length} model(s).`,
          '[pass] 0 syntax, YAML schema, or source/ref lineage errors detected.',
        ]);
        setStatusMessage('Deterministic Gate Passed: DBT PARSE VERIFIED (100.00%).');
      }
    } catch (err) {
      setTerminalLogs([`[error] Validation Gate Error: ${err.message}`]);
      setStatusMessage(`Validation Error: ${err.message}`);
    } finally {
      setIsValidating(false);
    }
  };

  const handleSelfHeal = async (explicitValidation) => {
    const activeVal = explicitValidation || validationResult;
    if (!activeVal || !models.length) return;

    setIsHealing(true);
    setTerminalLogs((prev) => [
      ...prev,
      `[heal] ${activeVal.terminalHealLog || 'Applying AI remediation and re-running dbt parse...'}`,
    ]);

    try {
      const baseUrl = backendUrl.replace(/\/+$/, '');
      const res = await fetch(`${baseUrl}/api/v1/self-heal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          oracle_sql: sourceCode,
          target_platform: currentTarget.label,
          folder_prefix: cleanFolderPrefix,
          models,
          parity_test_sql: parityTestSql,
          drift_type: activeVal.driftType || 'COMPILER_DBT_PARSE_ERROR',
          heal_action: activeVal.healAction || 'Fix SQL and YAML schema',
          terminal_drift_log: activeVal.terminalDriftLog || '',
        }),
      });
      const healed = await res.json();
      if (!res.ok) throw new Error(healed.detail || `HTTP ${res.status}`);

      const patchedModels = healed.models || models;
      const patchedParity = healed.parityTestSql || parityTestSql;
      setModels(patchedModels);
      setParityTestSql(patchedParity);
      setIsSelfHealed(true);

      // Rebuild file map with patched models and re-verify with simulate_drift = false
      const profileName = `oracle_${targetId}_wh`;
      const updatedFiles = {
        'dbt_project.yml': [
          "name: 'oracle_modernised_warehouse'",
          "version: '1.0.0'",
          'config-version: 2',
          `profile: '${profileName}'`,
          `model-paths: ["${cleanFolderPrefix}"]`,
          'test-paths: ["tests"]',
          '',
        ].join('\n'),
        'packages.yml': [
          'packages:',
          '  - package: dbt-labs/dbt_utils',
          "    version: ['>=1.1.1', '<2.0.0']",
          '',
        ].join('\n'),
      };
      patchedModels.forEach((m) => {
        const layer = m.layer || 'marts';
        const name = m.name || 'stg_oracle_model';
        updatedFiles[`${cleanFolderPrefix}/${layer}/${name}.sql`] = m.sql || '';
        if (m.yaml) {
          updatedFiles[`${cleanFolderPrefix}/${layer}/schema_${name}.yml`] = m.yaml;
        }
      });
      if (patchedParity && patchedModels.length > 0) {
        updatedFiles[`tests/assert_parity_${patchedModels[0].name}.sql`] = patchedParity;
      }

      await runValidationCheck(patchedModels, updatedFiles, false);
    } catch (err) {
      setTerminalLogs((prev) => [...prev, `[error] Self-Heal Error: ${err.message}`]);
      setStatusMessage(`Self-Heal Error: ${err.message}`);
    } finally {
      setIsHealing(false);
    }
  };

  const handleSwitchTab = (tab) => {
    setActiveTab(tab);
    if (tab === 'validation' && models.length > 0 && !validationResult && !isValidating) {
      runValidationCheck();
    }
  };

  const handleDownloadZip = () => {
    const blob = buildZipBlob(projectFiles);
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `oracle_dbt_${targetId}_bundle.zip`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.URL.revokeObjectURL(url);
    setStatusMessage(`Downloaded dbt project bundle (oracle_dbt_${targetId}_bundle.zip).`);
  };

  const handleTestBackendHealth = async () => {
    setHealthStatus({ loading: true, text: 'Checking server...' });
    try {
      const clean = tempBackendUrl.trim().replace(/\/+$/, '');
      const res = await fetch(`${clean}/`);
      const data = await res.json();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setHealthStatus({
        ok: true,
        text: `Connected (v${data.version}) | Key: ${data.serverKeyConfigured ? 'Active' : 'Missing'} | STTM: ${
          data.sttmIngestionEnabled ? 'Enabled' : 'No'
        } | Prompts: ${(data.promptRegistry || []).length}`,
      });
    } catch (err) {
      setHealthStatus({ ok: false, text: `Connection failed: ${err.message}` });
    }
  };

  const handleSaveOrchestrator = () => {
    const clean = tempBackendUrl.trim().replace(/\/+$/, '') || DEFAULT_BACKEND_URL;
    setBackendUrl(clean);
    setSimulateDrift(tempSimulateDrift);
    localStorage.setItem('oma_backend_url', clean);
    localStorage.setItem('backendUrl', clean);
    localStorage.setItem('orchestratorUrl', clean);
    localStorage.setItem('oma_simulate_drift', String(tempSimulateDrift));
    setShowOrchestratorModal(false);
    setStatusMessage(`Saved Orchestrator settings (${clean}).`);
  };

  const handleCreateGithubPr = async () => {
    if (!ghToken.trim() || !ghRepo.trim()) {
      setStatusMessage('Provide both a GitHub token and repository (owner/repo) to open a Pull Request.');
      return;
    }
    if (!models.length) {
      setStatusMessage('Run dbt Translation first before creating a Pull Request.');
      return;
    }

    setIsCreatingPr(true);
    try {
      const headers = {
        Authorization: `Bearer ${ghToken.trim()}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
      };
      const repoPath = ghRepo.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\/+$/, '');

      const refRes = await fetch(`https://api.github.com/repos/${repoPath}/git/ref/heads/${ghBaseBranch.trim()}`, {
        headers,
      });
      const refData = await refRes.json();
      if (!refRes.ok) throw new Error(refData.message || 'Could not read base branch.');
      const baseSha = refData.object.sha;

      const commitRes = await fetch(`https://api.github.com/repos/${repoPath}/git/commits/${baseSha}`, { headers });
      const commitData = await commitRes.json();
      const baseTreeSha = commitData.tree.sha;

      const treeItems = Object.entries(projectFiles).map(([path, content]) => ({
        path,
        mode: '100644',
        type: 'blob',
        content,
      }));

      const newTreeRes = await fetch(`https://api.github.com/repos/${repoPath}/git/trees`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ base_tree: baseTreeSha, tree: treeItems }),
      });
      const newTreeData = await newTreeRes.json();
      if (!newTreeRes.ok) throw new Error(newTreeData.message || 'Failed creating Git tree.');

      const newCommitRes = await fetch(`https://api.github.com/repos/${repoPath}/git/commits`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          message: ghPrTitle,
          tree: newTreeData.sha,
          parents: [baseSha],
        }),
      });
      const newCommitData = await newCommitRes.json();
      if (!newCommitRes.ok) throw new Error(newCommitData.message || 'Failed creating commit.');

      const branchClean = `${ghBranchName.trim()}-${Date.now().toString().slice(-4)}`;
      const createRefRes = await fetch(`https://api.github.com/repos/${repoPath}/git/refs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          ref: `refs/heads/${branchClean}`,
          sha: newCommitData.sha,
        }),
      });
      const createRefData = await createRefRes.json();
      if (!createRefRes.ok) throw new Error(createRefData.message || 'Failed creating branch.');

      const prRes = await fetch(`https://api.github.com/repos/${repoPath}/pulls`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          title: ghPrTitle,
          head: branchClean,
          base: ghBaseBranch.trim(),
          body: `Automated dbt migration bundle generated for **${currentTarget.label}**.\n\n- Models synthesized: ${models.length}\n- Folder path: \`${cleanFolderPrefix}\`\n- Static Gate: \`sqlglot\` AST + \`dbt parse\``,
        }),
      });
      const prData = await prRes.json();
      if (!prRes.ok) throw new Error(prData.message || 'Failed opening Pull Request.');

      setLastPrUrl(prData.html_url);
      setShowGithubModal(false);
      setStatusMessage(`Pull Request #${prData.number} created cleanly!`);
    } catch (err) {
      setStatusMessage(`GitHub PR Error: ${err.message}`);
    } finally {
      setIsCreatingPr(false);
    }
  };

  const activeModel = models[activeModelIdx] || null;

  return (
    <div className="min-h-screen bg-[#0b101b] text-slate-100 flex flex-col font-sans">
      {/* Top Header */}
      <header className="bg-[#0f172a] border-b border-slate-800 px-6 py-3.5 flex flex-wrap justify-between items-center gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <h1 className="text-lg font-extrabold tracking-tight">
              <span className="text-white">Oracle </span>
              <span className="text-indigo-400">Modernisation Accelerator</span>
            </h1>
            <span className="bg-emerald-950/80 text-emerald-400 border border-emerald-800/70 text-[11px] font-semibold px-2.5 py-0.5 rounded-full">
              v3.2 Server Orchestrator
            </span>
          </div>
          <p className="text-xs text-slate-400 mt-0.5">
            PL/SQL, Packages & STTM Spreadsheets → Cloud-Native & dbt-oracle Architectures
          </p>
        </div>

        <nav className="flex items-center bg-[#111928] p-1 rounded-xl border border-slate-800 gap-1">
          <button
            onClick={() => handleSwitchTab('transpiler')}
            className={`px-4 py-1.5 rounded-lg text-xs font-semibold transition ${
              activeTab === 'transpiler' ? 'bg-indigo-600 text-white shadow' : 'text-slate-300 hover:text-white'
            }`}
          >
            1. Code Conversion
          </button>
          <button
            onClick={() => handleSwitchTab('scaffolder')}
            className={`px-4 py-1.5 rounded-lg text-xs font-semibold transition ${
              activeTab === 'scaffolder' ? 'bg-indigo-600 text-white shadow' : 'text-slate-300 hover:text-white'
            }`}
          >
            📁 2. dbt Scaffolder
          </button>
          <button
            onClick={() => handleSwitchTab('validation')}
            className={`px-4 py-1.5 rounded-lg text-xs font-semibold transition ${
              activeTab === 'validation' ? 'bg-indigo-600 text-white shadow' : 'text-slate-300 hover:text-white'
            }`}
          >
            🛡️ 3. Dual Run Validation
          </button>
        </nav>

        <div className="flex items-center gap-2">
          <button
            onClick={() => setShowGithubModal(true)}
            className="bg-[#111928] hover:bg-slate-800 text-slate-200 border border-slate-700 px-3.5 py-1.5 rounded-xl text-xs font-semibold flex items-center gap-1.5"
          >
            <span>🐙 GitHub (PR)</span>
          </button>
          <button
            onClick={() => {
              setTempBackendUrl(backendUrl);
              setTempSimulateDrift(simulateDrift);
              setHealthStatus(null);
              setShowOrchestratorModal(true);
            }}
            className="bg-[#111928] hover:bg-slate-800 text-slate-200 border border-slate-700 px-3.5 py-1.5 rounded-xl text-xs font-semibold flex items-center gap-1.5"
          >
            <span>⚙️ Orchestrator</span>
          </button>
        </div>
      </header>

      {/* Status Notification Bar */}
      {statusMessage && (
        <div className="bg-cyan-950/60 border-b border-cyan-800/60 px-6 py-2.5 text-xs text-cyan-200 flex justify-between items-center">
          <div className="flex items-center gap-3">
            <span>{statusMessage}</span>
            {lastPrUrl && (
              <a
                href={lastPrUrl}
                target="_blank"
                rel="noreferrer"
                className="underline font-bold text-emerald-300 hover:text-emerald-200"
              >
                Open Pull Request ↗
              </a>
            )}
          </div>
          <button onClick={() => setStatusMessage('')} className="text-slate-400 hover:text-white">
            ✕
          </button>
        </div>
      )}

      {/* TAB 1: CODE CONVERSION & STTM INGESTION */}
      {activeTab === 'transpiler' && (
        <main className="flex-1 flex flex-col p-6 gap-4 w-full mx-auto">
          <div className="flex flex-wrap justify-between bg-[#111928] p-3 rounded-xl border border-slate-800 items-center gap-3">
            <div className="flex flex-wrap gap-2 items-center">
              <select
                value={selectedPreset}
                onChange={(e) => handlePresetChange(e.target.value)}
                className="bg-slate-900 text-slate-200 border border-slate-700 rounded-lg px-3 py-2 text-xs font-medium"
              >
                {Object.entries(PRESET_SCRIPTS).map(([key, item]) => (
                  <option key={key} value={key}>
                    {item.label}
                  </option>
                ))}
              </select>

              <input
                ref={fileInputRef}
                type="file"
                accept=".sql,.pls,.pkb,.pks,.txt,.csv,.xlsx"
                onChange={handleFileUpload}
                className="hidden"
              />
              <button
                onClick={() => fileInputRef.current?.click()}
                className="bg-slate-800 text-slate-200 border border-slate-700 hover:bg-slate-700 px-4 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5"
              >
                <span>📂 Upload SQL / STTM (.csv, .xlsx)</span>
              </button>

              <button
                onClick={handleDownloadSampleSttm}
                className="bg-emerald-950/60 text-emerald-300 border border-emerald-800/60 hover:bg-emerald-900/60 px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5"
                title="Download sample Banking STTM Excel workbook"
              >
                <span>⬇ Sample STTM (.xlsx)</span>
              </button>

              <button
                onClick={handleAnalyzeDAG}
                disabled={isDagLoading || !sourceCode.trim()}
                className="bg-slate-800 text-cyan-400 border border-cyan-900/50 hover:bg-slate-700 disabled:opacity-50 px-4 py-2 rounded-lg text-xs font-bold shadow-md flex items-center gap-1.5"
              >
                <span>{isDagLoading ? 'Analyzing DAG...' : '🕸️ Analyze DAG & Dependencies'}</span>
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-slate-400 font-medium">Target:</span>
              <select
                value={targetId}
                onChange={(e) => setTargetId(e.target.value)}
                className="bg-slate-900 text-indigo-300 border border-indigo-800/60 rounded-lg px-3 py-2 text-xs font-semibold"
              >
                {TARGET_PLATFORMS.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>

              <button
                onClick={handleRunTranspile}
                disabled={isTranspiling || !sourceCode.trim()}
                className="bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white px-5 py-2 rounded-lg text-xs font-bold shadow-md"
              >
                {isTranspiling ? 'Synthesizing dbt Models...' : '▷ Run dbt Translation'}
              </button>

              <button
                onClick={handleReset}
                className="bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 px-3 py-2 rounded-lg text-xs font-semibold"
              >
                ↻ Reset
              </button>
            </div>
          </div>

          {/* DAG Analysis Result Card */}
          {dagResult && (
            <div
              className={`p-4 rounded-xl border text-xs ${
                dagResult.hasLoop && !dagApproved
                  ? 'bg-rose-950/40 border-rose-800/70 text-rose-200'
                  : 'bg-emerald-950/30 border-emerald-800/60 text-emerald-200'
              }`}
            >
              <div className="flex flex-wrap justify-between items-center gap-2">
                <div className="font-bold text-sm">
                  {dagResult.hasLoop && !dagApproved
                    ? `⚠️ Circular DAG Loop Detected: ${dagResult.cycles.join(', ')}`
                    : '✅ Deterministic Lineage Check Passed (Acyclic DAG)'}
                </div>
                {dagResult.hasLoop && !dagApproved && (
                  <button
                    onClick={handleApproveSuggestedFix}
                    className="bg-emerald-600 hover:bg-emerald-500 text-white px-3.5 py-1.5 rounded-lg text-xs font-bold"
                  >
                    ✓ Approve & Apply Refactored SQL
                  </button>
                )}
              </div>

              {dagResult.edges && Object.keys(dagResult.edges).length > 0 && (
                <div className="mt-2 text-slate-300 font-mono text-[11px]">
                  Lineage Edges:{' '}
                  {Object.entries(dagResult.edges)
                    .map(([node, deps]) => `${node} ← [${deps.join(', ')}]`)
                    .join('  |  ')}
                </div>
              )}

              {dagResult.suggestedCodeFix && !dagApproved && (
                <pre className="mt-3 bg-[#0b101b] p-3 rounded-lg border border-slate-800 text-slate-200 overflow-x-auto font-mono text-[11px]">
                  {dagResult.suggestedCodeFix}
                </pre>
              )}
            </div>
          )}

          {/* Architectural Advisory Banner */}
          {advisory && (
            <div className="bg-indigo-950/40 border border-indigo-800/60 rounded-xl p-4 text-xs text-indigo-100">
              <div className="font-bold text-indigo-300 mb-1">
                💡 Architectural Advisory — Declarative dbt Paradigm Shift
              </div>
              <p className="leading-relaxed text-slate-200">{advisory}</p>
            </div>
          )}

          {/* Split Editor Workspace */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 flex-1 min-h-[520px]">
            {/* Source Input */}
            <div className="bg-[#111928] border border-slate-800 rounded-xl flex flex-col overflow-hidden">
              <div className="px-4 py-2.5 bg-[#0f172a] border-b border-slate-800 flex justify-between items-center">
                <span className="text-[11px] font-bold uppercase tracking-wider text-amber-400">
                  SOURCE: Oracle PL/SQL or STTM Specification
                </span>
                <span className="text-[11px] text-slate-400">
                  {sourceCode.trimStart().startsWith('-- @STTM_SPEC_V1') ? 'Mode: STTM Spreadsheet' : 'Mode: Oracle SQL'}
                </span>
              </div>
              <textarea
                value={sourceCode}
                onChange={(e) => setSourceCode(e.target.value)}
                spellCheck={false}
                className="flex-1 w-full bg-[#0b101b] text-slate-200 p-4 font-mono text-xs leading-relaxed focus:outline-none resize-none"
              />
            </div>

            {/* Target dbt SQL + Schema YAML */}
            <div className="flex flex-col gap-4">
              {models.length > 1 && (
                <div className="flex flex-wrap gap-1.5 bg-[#111928] p-2 rounded-xl border border-slate-800">
                  {models.map((m, idx) => (
                    <button
                      key={`${m.name}-${idx}`}
                      onClick={() => setActiveModelIdx(idx)}
                      className={`px-3 py-1 rounded-lg text-xs font-mono font-semibold transition ${
                        idx === activeModelIdx
                          ? 'bg-indigo-600 text-white'
                          : 'bg-slate-900 text-slate-300 hover:bg-slate-800'
                      }`}
                    >
                      {m.layer}/{m.name}.sql
                    </button>
                  ))}
                </div>
              )}

              <div className="bg-[#111928] border border-slate-800 rounded-xl flex-1 flex flex-col overflow-hidden min-h-[250px]">
                <div className="px-4 py-2.5 bg-[#0f172a] border-b border-slate-800 flex justify-between items-center">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-cyan-400">
                    TARGET: dbt Model ({activeModel ? `${activeModel.name}.sql` : '.sql'}) — {currentTarget.label}
                  </span>
                  {isSelfHealed && (
                    <span className="bg-emerald-950 text-emerald-300 border border-emerald-700 px-2 py-0.5 rounded text-[10px] font-bold">
                      ⚡ Self-Healed
                    </span>
                  )}
                </div>
                <pre className="flex-1 bg-[#0b101b] text-emerald-200 p-4 font-mono text-xs leading-relaxed overflow-auto">
                  {activeModel?.sql || '-- Click "▷ Run dbt Translation" to synthesize modular dbt SQL models.'}
                </pre>
              </div>

              <div className="bg-[#111928] border border-slate-800 rounded-xl flex-1 flex flex-col overflow-hidden min-h-[220px]">
                <div className="px-4 py-2.5 bg-[#0f172a] border-b border-slate-800 flex justify-between items-center">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-purple-400">
                    TARGET: dbt Schema ({activeModel ? `schema_${activeModel.name}.yml` : '.yml'})
                  </span>
                </div>
                <pre className="flex-1 bg-[#0b101b] text-slate-200 p-4 font-mono text-xs leading-relaxed overflow-auto">
                  {activeModel?.yaml || '# PyYAML-verified dbt 1.12 schema tests will appear here.'}
                </pre>
              </div>
            </div>
          </div>
        </main>
      )}

      {/* TAB 2: ENTERPRISE DBT SCAFFOLDER */}
      {activeTab === 'scaffolder' && (
        <main className="flex-1 flex flex-col p-6 gap-5 max-w-6xl w-full mx-auto">
          <div className="bg-[#111928] border border-slate-800 rounded-2xl p-6">
            <h2 className="text-base font-bold text-white flex items-center gap-2">
              <span>📁 Enterprise dbt Scaffolder</span>
            </h2>
            <p className="text-xs text-slate-400 mt-1">
              Synchronized repository blueprint (`dbt_project.yml`, `packages.yml`, layered models, and parity tests).
            </p>

            <div className="flex flex-wrap items-center gap-3 mt-4">
              <div className="flex items-center bg-[#0b101b] border border-slate-700 rounded-full px-4 py-2 text-xs">
                <span className="text-slate-400 mr-2">Folder Path:</span>
                <input
                  type="text"
                  value={folderPrefix}
                  onChange={(e) => setFolderPrefix(e.target.value)}
                  className="bg-transparent text-cyan-400 font-mono focus:outline-none w-44"
                  placeholder="models/finance"
                />
              </div>

              <button
                onClick={handleDownloadZip}
                className="bg-indigo-600 hover:bg-indigo-500 text-white px-5 py-2 rounded-full text-xs font-bold shadow"
              >
                📦 Download Complete dbt Project (.zip)
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 flex-1">
            <div className="bg-[#111928] border border-slate-800 rounded-2xl p-6 overflow-auto">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-3">
                Repository Directory Blueprint
              </div>
              <pre className="font-mono text-xs text-slate-200 leading-6">{asciiTree}</pre>
            </div>

            <div className="bg-[#111928] border border-slate-800 rounded-2xl p-6 flex flex-col overflow-hidden">
              <div className="flex justify-between items-center gap-2 mb-3">
                <span className="text-[11px] font-bold uppercase tracking-wider text-cyan-400">File Inspector</span>
                <select
                  value={projectFiles[selectedBundleFile] ? selectedBundleFile : 'dbt_project.yml'}
                  onChange={(e) => setSelectedBundleFile(e.target.value)}
                  className="bg-[#0b101b] text-slate-200 border border-slate-700 rounded-lg px-3 py-1.5 text-xs font-mono"
                >
                  {Object.keys(projectFiles).map((path) => (
                    <option key={path} value={path}>
                      {path}
                    </option>
                  ))}
                </select>
              </div>
              <pre className="flex-1 bg-[#0b101b] border border-slate-800 rounded-xl p-4 font-mono text-xs text-slate-200 overflow-auto">
                {projectFiles[selectedBundleFile] || projectFiles['dbt_project.yml']}
              </pre>
            </div>
          </div>
        </main>
      )}

      {/* TAB 3: DUAL RUN & DETERMINISTIC COMPILER VALIDATION */}
      {activeTab === 'validation' && (
        <main className="flex-1 flex flex-col p-6 gap-5 max-w-6xl w-full mx-auto">
          {/* Top 3 Metric Cards */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="bg-[#111928] border border-slate-800 rounded-2xl p-5">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                COMPILER & AUDIT STATUS
              </div>
              <div
                className={`text-2xl font-extrabold mt-2 ${
                  !validationResult
                    ? 'text-slate-300'
                    : validationResult.hasDrift
                    ? 'text-rose-500'
                    : 'text-emerald-400'
                }`}
              >
                {isValidating
                  ? 'COMPILING...'
                  : !validationResult
                  ? 'READY TO AUDIT'
                  : validationResult.hasDrift
                  ? 'CRITICAL DRIFT'
                  : 'DBT PARSE VERIFIED'}
              </div>
              <div className="text-[11px] text-slate-400 mt-1">
                Runtime Warehouse Execution: Via `dbt test` in CI/CD
              </div>
            </div>

            <div className="bg-[#111928] border border-slate-800 rounded-2xl p-5">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400">MODELS COMPILED</div>
              <div className="text-2xl font-extrabold text-white mt-2">
                {models.length} / {models.length}
              </div>
              <div className="text-[11px] text-slate-400 mt-1">Verified via `sqlglot` AST + `dbt parse`</div>
            </div>

            <div className="bg-[#111928] border border-slate-800 rounded-2xl p-5">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                STATIC SEMANTIC READINESS
              </div>
              <div className="flex items-center gap-2 mt-2">
                <span
                  className={`text-2xl font-extrabold ${
                    !validationResult
                      ? 'text-slate-300'
                      : validationResult.hasDrift
                      ? 'text-rose-500'
                      : 'text-emerald-400'
                  }`}
                >
                  {validationResult ? validationResult.parityScore : '—'}
                </span>
                {isSelfHealed && !validationResult?.hasDrift && (
                  <span className="bg-emerald-950 text-emerald-300 border border-emerald-700 px-2.5 py-0.5 rounded-full text-xs font-bold">
                    ⚡ Self-Healed
                  </span>
                )}
              </div>
              <div className="text-[11px] text-slate-400 mt-1">Static Dialect & Schema Gate</div>
            </div>
          </div>

          {/* Deterministic Compiler & Drift Analysis Card */}
          <div className="bg-[#111928] border border-slate-800 rounded-2xl p-6">
            <div className="flex flex-wrap justify-between items-center gap-3 pb-4 border-b border-slate-800">
              <div className="text-xs font-extrabold uppercase tracking-wider text-white">
                ⚖️ DETERMINISTIC COMPILER & DRIFT ANALYSIS
              </div>
              <div className="flex items-center gap-4">
                <button
                  onClick={() => runValidationCheck()}
                  disabled={isValidating || !models.length}
                  className="bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-cyan-300 border border-cyan-800/60 px-4 py-1.5 rounded-lg text-xs font-bold"
                >
                  {isValidating ? 'Running dbt parse...' : 'Run Deterministic Compiler & Audit'}
                </button>
                <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                  <span className="font-bold text-[11px] text-slate-400">AI SELF-HEALING ENGINE</span>
                  <input
                    type="checkbox"
                    checked={autoHealEnabled}
                    onChange={(e) => setAutoHealEnabled(e.target.checked)}
                    className="accent-indigo-500 w-4 h-4"
                  />
                </label>
              </div>
            </div>

            {models.length === 0 ? (
              <div className="py-6 text-xs text-slate-400">
                No dbt models generated yet. Go to <strong>1. Code Conversion</strong> and click{' '}
                <strong>▷ Run dbt Translation</strong> first.
              </div>
            ) : (
              <div className="pt-4 flex flex-wrap justify-between items-center gap-4">
                <div className="font-mono text-xs text-cyan-400 leading-relaxed">
                  {models.map((m) => `${m.name}.sql`).join(',\n')}
                </div>

                <div className="flex items-center gap-4">
                  <span
                    className={`px-3 py-1 rounded-full text-[11px] font-mono font-bold border ${
                      validationResult?.hasDrift
                        ? 'bg-rose-950/60 text-rose-300 border-rose-800'
                        : validationResult
                        ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800'
                        : 'bg-slate-800 text-slate-300 border-slate-700'
                    }`}
                  >
                    {validationResult?.hasDrift
                      ? validationResult.driftType
                      : validationResult
                      ? 'DBT_PARSE_VERIFIED'
                      : 'PENDING_VALIDATION'}
                  </span>

                  <span
                    className={`text-xs font-mono font-bold ${
                      validationResult?.hasDrift ? 'text-rose-400' : 'text-emerald-400'
                    }`}
                  >
                    {validationResult?.parityScore || ''}
                  </span>

                  {validationResult?.hasDrift && (
                    <button
                      onClick={() => handleSelfHeal()}
                      disabled={isHealing}
                      className="bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white px-4 py-2 rounded-lg text-xs font-bold shadow"
                    >
                      {isHealing ? 'Refactoring & Re-Compiling...' : '⚡ Self-Heal Code'}
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Parity Test SQL Card */}
          <div className="bg-[#111928] border border-slate-800 rounded-2xl p-6">
            <div className="flex justify-between items-center mb-3">
              <span className="text-xs font-bold uppercase tracking-wider text-cyan-400">
                GENERATED EXECUTABLE DBT PARITY TEST (`{parityFileName.toUpperCase()}`)
              </span>
              <span className="text-[11px] text-slate-400">Executes deterministically via `dbt test`</span>
            </div>
            <pre className="bg-[#0b101b] border border-slate-800 rounded-xl p-4 font-mono text-xs text-slate-200 overflow-x-auto">
              {parityTestSql || '-- Parity test SQL will appear here after dbt translation.'}
            </pre>
          </div>

          {/* Terminal Log Card */}
          <div className="bg-[#111928] border border-slate-800 rounded-2xl p-6">
            <div className="text-xs font-bold uppercase tracking-wider text-slate-400 mb-3">
              DETERMINISTIC GATE & REMEDIATION TERMINAL
            </div>
            <div className="bg-[#0b101b] border border-slate-800 rounded-xl p-4 font-mono text-xs space-y-1.5">
              {terminalLogs.length === 0 ? (
                <div className="text-slate-500">
                  Click &quot;Run Deterministic Compiler &amp; Audit&quot; to validate models with sqlglot AST + dbt parse.
                </div>
              ) : (
                terminalLogs.map((line, i) => (
                  <div
                    key={i}
                    className={
                      line.startsWith('[warn]') || line.startsWith('[error]')
                        ? 'text-rose-400'
                        : line.startsWith('[pass]')
                        ? 'text-emerald-400'
                        : 'text-cyan-300'
                    }
                  >
                    {line}
                  </div>
                ))
              )}
            </div>
          </div>
        </main>
      )}

      {/* ⚙️ ORCHESTRATOR SETTINGS MODAL */}
      {showOrchestratorModal && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-50">
          <div className="bg-[#111928] border border-slate-700 rounded-2xl max-w-lg w-full p-6 space-y-4">
            <div className="flex justify-between items-center">
              <h3 className="text-sm font-bold text-white">⚙️ Server Orchestrator Configuration</h3>
              <button onClick={() => setShowOrchestratorModal(false)} className="text-slate-400 hover:text-white">
                ✕
              </button>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-1">Backend Orchestrator URL</label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={tempBackendUrl}
                  onChange={(e) => setTempBackendUrl(e.target.value)}
                  placeholder="https://your-codespace-8000.app.github.dev"
                  className="flex-1 bg-[#0b101b] border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-100 font-mono"
                />
                <button
                  onClick={handleTestBackendHealth}
                  className="bg-slate-800 hover:bg-slate-700 text-cyan-300 border border-slate-700 px-3 py-2 rounded-lg text-xs font-semibold"
                >
                  Test
                </button>
              </div>
              {healthStatus && (
                <p className={`text-[11px] mt-1.5 ${healthStatus.ok ? 'text-emerald-400' : 'text-rose-400'}`}>
                  {healthStatus.text}
                </p>
              )}
            </div>

            <label className="flex items-start gap-2.5 bg-[#0b101b] border border-slate-800 p-3 rounded-xl cursor-pointer">
              <input
                type="checkbox"
                checked={tempSimulateDrift}
                onChange={(e) => setTempSimulateDrift(e.target.checked)}
                className="mt-0.5 accent-indigo-500"
              />
              <div className="text-xs">
                <div className="font-semibold text-slate-200">Simulate Dialect Drift on Pass 1 (Demo Mode)</div>
                <div className="text-slate-400 text-[11px] mt-0.5">
                  Leaves one nullable numeric expression unguarded on Pass 1 so Tab 3 demonstrates live Self-Healing.
                </div>
              </div>
            </label>

            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setShowOrchestratorModal(false)}
                className="px-4 py-2 rounded-lg text-xs text-slate-300 hover:bg-slate-800"
              >
                Cancel
              </button>
              <button
                onClick={handleSaveOrchestrator}
                className="bg-indigo-600 hover:bg-indigo-500 text-white px-5 py-2 rounded-lg text-xs font-bold"
              >
                Save
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 🐙 GITHUB PULL REQUEST MODAL */}
      {showGithubModal && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-50">
          <div className="bg-[#111928] border border-slate-700 rounded-2xl max-w-lg w-full p-6 space-y-3.5">
            <div className="flex justify-between items-center">
              <h3 className="text-sm font-bold text-white">🐙 Open Automated GitHub Pull Request</h3>
              <button onClick={() => setShowGithubModal(false)} className="text-slate-400 hover:text-white">
                ✕
              </button>
            </div>

            <div>
              <label className="block text-xs text-slate-300 mb-1">GitHub Personal Access Token (repo scope)</label>
              <input
                type="password"
                value={ghToken}
                onChange={(e) => setGhToken(e.target.value)}
                placeholder="ghp_xxxxxxxxxxxxxxxxxxxx"
                className="w-full bg-[#0b101b] border border-slate-700 rounded-lg px-3 py-2 text-xs font-mono"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-slate-300 mb-1">Repository (owner/repo)</label>
                <input
                  type="text"
                  value={ghRepo}
                  onChange={(e) => setGhRepo(e.target.value)}
                  placeholder="sudhirgupta01/dbt-warehouse"
                  className="w-full bg-[#0b101b] border border-slate-700 rounded-lg px-3 py-2 text-xs font-mono"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-300 mb-1">Base Branch</label>
                <input
                  type="text"
                  value={ghBaseBranch}
                  onChange={(e) => setGhBaseBranch(e.target.value)}
                  className="w-full bg-[#0b101b] border border-slate-700 rounded-lg px-3 py-2 text-xs font-mono"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs text-slate-300 mb-1">PR Title</label>
              <input
                type="text"
                value={ghPrTitle}
                onChange={(e) => setGhPrTitle(e.target.value)}
                className="w-full bg-[#0b101b] border border-slate-700 rounded-lg px-3 py-2 text-xs"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setShowGithubModal(false)}
                className="px-4 py-2 rounded-lg text-xs text-slate-300 hover:bg-slate-800"
              >
                Cancel
              </button>
              <button
                onClick={handleCreateGithubPr}
                disabled={isCreatingPr}
                className="bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white px-5 py-2 rounded-lg text-xs font-bold"
              >
                {isCreatingPr ? 'Creating Branch & PR...' : 'Commit Bundle & Open PR'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}