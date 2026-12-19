-- 003: Second Normal Form (2NF).
--
-- Rule: the table must already be in 1NF, and no non-key column may depend on
-- only PART of a composite key. Every non-key column must depend on the whole
-- key.
--
-- staging.sales_1nf has the natural key (order_id, product_name). Columns that
-- break 2NF by depending on just one part:
--   * order_date, customer_name, customer_email, customer_city -> depend on
--     order_id alone (a partial dependency).
--   * product_category and the catalog price -> depend on product_name alone.
--   * quantity, unit_price (the price actually charged) -> depend on the whole
--     key (order + product), which is correct.
--
-- Fix: split into three tables:
--   orders       — one row per order (order-level facts)
--   products     — one row per product (product-level facts)
--   order_items  — quantity + the unit price charged, keyed by order+product
--
-- The tables are tenant-scoped from the start: every key carries org_id, and
-- the sample rows are loaded into the demo company (org_id = 'demo-company').

CREATE TABLE orders (
  org_id         TEXT NOT NULL,
  order_id       TEXT NOT NULL,
  order_date     DATE NOT NULL,
  customer_name  TEXT NOT NULL CHECK (length(trim(customer_name)) > 0),
  customer_email TEXT NOT NULL CHECK (position('@' in customer_email) > 1),
  customer_city  TEXT NOT NULL CHECK (length(trim(customer_city)) > 0),
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE products (
  org_id     TEXT           NOT NULL,
  product_id UUID           NOT NULL DEFAULT gen_random_uuid(),
  name       TEXT           NOT NULL CHECK (length(trim(name)) > 0),
  category   TEXT           NOT NULL CHECK (length(trim(category)) > 0),
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name)
);

CREATE TABLE order_items (
  org_id     TEXT           NOT NULL,
  order_id   TEXT           NOT NULL,
  product_id UUID           NOT NULL,
  quantity   INTEGER        NOT NULL CHECK (quantity > 0),
  -- Kept ON PURPOSE as a copy of products.unit_price at the time of sale.
  -- See 004 and NOTES.md: the sale price must not change when the catalog does.
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  line_total NUMERIC(12, 2) GENERATED ALWAYS AS (quantity * unit_price) STORED,
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id)
    REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id)
    REFERENCES products (org_id, product_id) ON DELETE RESTRICT
);

INSERT INTO orders (org_id, order_id, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT
  'demo-company', order_id, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf;

INSERT INTO products (org_id, name, category, unit_price)
SELECT 'demo-company', product_name, min(product_category), min(unit_price)
FROM staging.sales_1nf
GROUP BY product_name;

INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT 'demo-company', s.order_id, p.product_id, s.quantity, s.unit_price
FROM staging.sales_1nf AS s
JOIN products AS p
  ON p.org_id = 'demo-company' AND p.name = s.product_name;
