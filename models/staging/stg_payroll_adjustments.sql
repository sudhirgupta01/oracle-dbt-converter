{{ config(materialized='view') }}

SELECT
    employee_id,
    bonus_amt,
    allowance_amt,
    tax_deduction
FROM {{ source('raw', 'payroll_adjustments') }}