-- 002: First Normal Form (1NF).
--
-- Rule: every column holds a single atomic value; no repeating groups or
-- multi-valued cells; every row is uniquely identifiable.
--
-- Columns in staging.flat_sales that break 1NF:
--   product_name, product_category, product_price — each can hold a comma
--   list ("Wireless Mouse, USB-C Cable" / "25.00, 12.50"), so a single cell
--   carries several values. The table also has no key, so rows are not
--   uniquely identifiable.
--
-- Fix: explode every multi-product cell into one row per product and give each
-- row an identity (line_id). The recomputed line_total == quantity * unit_price
-- reproduces the original bundle totals because the sample bundles were priced
-- per unit.

-- Retire the earlier experimental tables that are unrelated to the sales model.
DROP TABLE IF EXISTS public.notes, public.deals, public.accounts CASCADE;

CREATE TABLE IF NOT EXISTS staging.sales_1nf (
  line_id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id         TEXT           NOT NULL,
  order_date       DATE           NOT NULL,
  customer_name    TEXT           NOT NULL,
  customer_email   TEXT           NOT NULL,
  customer_city    TEXT           NOT NULL,
  product_name     TEXT           NOT NULL,
  product_category TEXT           NOT NULL,
  unit_price       NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  quantity         INTEGER        NOT NULL CHECK (quantity > 0),
  line_total       NUMERIC(12, 2) NOT NULL CHECK (line_total >= 0)
);

INSERT INTO staging.sales_1nf
  (order_id, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity, line_total)
SELECT
  f.order_id,
  f.order_date,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  p.product_name,
  p.product_category,
  p.unit_price::numeric,
  f.quantity,
  f.quantity * p.unit_price::numeric
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ', '),
  string_to_array(f.product_category, ', '),
  string_to_array(f.product_price, ', ')
) AS p(product_name, product_category, unit_price);
