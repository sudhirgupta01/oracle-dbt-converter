{{ config(materialized='view') }}

SELECT
    employee_id,
    first_name,
    last_name,
    salary,
    commission_pct,
    status,
    hire_date,
    department_id
FROM {{ source('raw', 'employees') }}
WHERE NULLIF(status, '') IS DISTINCT FROM 'X'