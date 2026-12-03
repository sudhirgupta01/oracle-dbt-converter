SELECT
    m.employee_id
FROM {{ ref('mart_employee_payroll_payout') }} m
FULL OUTER JOIN (
    SELECT
        e.employee_id,
        COALESCE(e.base_salary, 0) + COALESCE(p.bonus_amt, 0) + COALESCE(p.allowance_amt, 0) - COALESCE(p.tax_deduction, 0) AS expected_payout
    FROM {{ source('raw', 'employees') }} e
    LEFT JOIN {{ source('raw', 'payroll_adjustments') }} p ON e.employee_id = p.employee_id
    WHERE e.active_flag = 'Y'
) src ON m.employee_id = src.employee_id
WHERE m.employee_id IS NULL 
   OR src.employee_id IS NULL
   OR m.net_payout <> src.expected_payout