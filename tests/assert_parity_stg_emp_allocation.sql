SELECT
  m.dept_id,
  m.total_used,
  src.expected_total
FROM {{ ref('mart_dept_budget') }} m
JOIN (
  SELECT d.dept_id, SUM(e.salary * 1.10) AS expected_total
  FROM {{ source('raw', 'departments') }} d
  JOIN {{ source('raw', 'employees') }} e ON d.dept_id = e.dept_id
  GROUP BY d.dept_id
) src ON m.dept_id = src.dept_id
WHERE m.total_used <> src.expected_total