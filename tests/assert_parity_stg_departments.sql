SELECT 
    src.employee_id
FROM {{ ref('mart_employee_compensation_summary') }} src
FULL OUTER JOIN {{ source('raw', 'employees') }} raw_e
  ON src.employee_id = raw_e.employee_id
WHERE raw_e.status <> 'X' 
  AND (src.employee_id IS NULL OR raw_e.employee_id IS NULL)