{{ config(materialized='table') }}

SELECT
    e.employee_id,
    COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, '') AS employee_name,
    d.department_name,
    COALESCE(e.base_salary, 0) + COALESCE(p.bonus_amt, 0) + COALESCE(p.allowance_amt, 0) - COALESCE(p.tax_deduction, 0) AS net_payout,
    CASE e.pay_grade
        WHEN 'E1' THEN 'EXECUTIVE'
        WHEN 'M1' THEN 'MANAGER'
        WHEN 'S1' THEN 'STAFF'
        ELSE 'GENERAL'
    END AS grade_tier,
    CURRENT_TIMESTAMP() AS processed_ts
FROM {{ ref('stg_employees') }} e
LEFT OUTER JOIN {{ ref('stg_departments') }} d
    ON e.department_id = d.department_id
LEFT OUTER JOIN {{ ref('stg_payroll_adjustments') }} p
    ON e.employee_id = p.employee_id
WHERE e.active_flag = 'Y'