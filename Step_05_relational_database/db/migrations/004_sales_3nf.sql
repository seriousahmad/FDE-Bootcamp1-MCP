-- 004: Third Normal Form (3NF).
--
-- Rule: the table must be in 2NF, and no non-key column may depend on another
-- non-key column (no transitive dependencies). Every non-key column must
-- depend on the key, the whole key, and nothing but the key.
--
-- Columns that break 3NF:
--   * orders.customer_name / customer_email / customer_city — these describe a
--     customer, not the order. order_id -> customer_email -> name/city, so the
--     customer facts are transitively dependent on the order key.
--   * products.category — the category is a fact about the category, not the
--     product; products (and any future category attribute) should reference a
--     categories row instead of repeating the name.
--
-- Fix: extract customers and categories, replace the duplicated columns with
-- foreign keys, and keep every row tenant-scoped with org_id in every key.
--
-- order_items.unit_price is deliberately NOT removed: it is a kept copy of the
-- catalog price at the moment of sale. Normalizing it away (referencing
-- products.unit_price) would make historical orders silently change price when
-- the catalog price changes. The copy is intentional denormalization for
-- history, not an oversight.

CREATE TABLE customers (
  org_id      TEXT NOT NULL,
  customer_id UUID NOT NULL DEFAULT gen_random_uuid(),
  name        TEXT NOT NULL CHECK (length(trim(name)) > 0),
  email       TEXT NOT NULL CHECK (position('@' in email) > 1),
  city        TEXT NOT NULL CHECK (length(trim(city)) > 0),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

INSERT INTO customers (org_id, name, email, city)
SELECT 'demo-company', min(customer_name), customer_email, min(customer_city)
FROM orders
WHERE org_id = 'demo-company'
GROUP BY customer_email;

ALTER TABLE orders ADD COLUMN customer_id UUID;
UPDATE orders AS o
   SET customer_id = c.customer_id
  FROM customers AS c
 WHERE o.org_id = c.org_id AND o.customer_email = c.email;
ALTER TABLE orders ALTER COLUMN customer_id SET NOT NULL;
ALTER TABLE orders
  ADD CONSTRAINT orders_customer_fk
  FOREIGN KEY (org_id, customer_id)
  REFERENCES customers (org_id, customer_id)
  ON DELETE RESTRICT;
ALTER TABLE orders
  DROP COLUMN customer_name,
  DROP COLUMN customer_email,
  DROP COLUMN customer_city;

CREATE TABLE categories (
  org_id      TEXT NOT NULL,
  category_id UUID NOT NULL DEFAULT gen_random_uuid(),
  name        TEXT NOT NULL CHECK (length(trim(name)) > 0),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

INSERT INTO categories (org_id, name)
SELECT DISTINCT 'demo-company', category
FROM products
WHERE org_id = 'demo-company';

ALTER TABLE products ADD COLUMN category_id UUID;
UPDATE products AS p
   SET category_id = c.category_id
  FROM categories AS c
 WHERE p.org_id = c.org_id AND p.category = c.name;
ALTER TABLE products ALTER COLUMN category_id SET NOT NULL;
ALTER TABLE products
  ADD CONSTRAINT products_category_fk
  FOREIGN KEY (org_id, category_id)
  REFERENCES categories (org_id, category_id)
  ON DELETE RESTRICT;
ALTER TABLE products DROP COLUMN category;
