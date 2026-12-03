{{ config(materialized='table') }}

SELECT
  d.dept_id,
  d.dept_name,
  SUM(a.allocated_amt) AS total_used
FROM {{ source('raw', 'departments') }} d
JOIN {{ ref('stg_emp_allocation') }} a ON d.dept_id = a.dept_id
GROUP BY d.dept_id, d.dept_name