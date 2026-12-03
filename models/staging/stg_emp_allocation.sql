{{ config(materialized='view') }}

SELECT
  emp_id,
  dept_id,
  salary * 1.10 AS allocated_amt
FROM {{ source('raw', 'employees') }}