{{ config(materialized='view') }}

SELECT
    department_id,
    department_name
FROM {{ source('raw', 'departments') }}