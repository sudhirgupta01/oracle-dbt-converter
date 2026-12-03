{{ config(materialized='view') }}

SELECT
    employee_id,
    department_id,
    first_name,
    last_name,
    base_salary,
    pay_grade,
    active_flag
FROM {{ source('raw', 'employees') }}