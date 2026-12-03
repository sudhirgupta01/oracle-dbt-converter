{{ config(materialized='incremental', unique_key='employee_id', incremental_strategy='merge') }}

SELECT 
    e.employee_id,
    COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, '') AS full_name,
    COALESCE(e.salary, 0) + COALESCE(e.commission_pct, 0) AS total_comp,
    CASE e.status
        WHEN 'A' THEN 'ACTIVE'
        WHEN 'I' THEN 'INACTIVE'
        WHEN 'L' THEN 'ON_LEAVE'
        ELSE 'UNKNOWN'
    END AS status_label,
    DATE_TRUNC('day', e.hire_date) AS hire_day,
    CURRENT_TIMESTAMP() AS report_run_ts,
    d.department_name
FROM {{ ref('stg_employees') }} e
LEFT OUTER JOIN {{ ref('stg_departments') }} d
  ON e.department_id = d.department_id

{% if is_incremental() %}
WHERE e.hire_date >= (SELECT MAX(hire_day) FROM {{ this }})
{% endif %}