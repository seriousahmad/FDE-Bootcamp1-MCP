-- 001: staging.flat_sales — a deliberately denormalized import table.
--
-- This is the "before" picture for the normalization exercise. One row per
-- order line, but the customer's name/email/city and the product's
-- name/category/price are repeated on EVERY row. A few rows squeeze several
-- products into a single cell (comma lists), which is also a normalization
-- smell.
--
-- There is intentionally NO primary key: nothing stops duplicate or
-- contradictory rows. Every column is TEXT because the data was bulk-loaded
-- from a spreadsheet, and `line_total` is the only computed numeric.
--
-- The anomalies this enables (update / insert / delete) are demonstrated by
-- `npm run db:demo` (scripts/demo-anomalies.mjs).

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  order_id         TEXT        NOT NULL,
  line_no          INTEGER     NOT NULL,
  order_date       DATE        NOT NULL,
  customer_name    TEXT        NOT NULL,
  customer_email   TEXT        NOT NULL,
  customer_city    TEXT        NOT NULL,
  product_name     TEXT        NOT NULL,  -- may list several products
  product_category TEXT        NOT NULL,  -- may list several categories
  product_price    TEXT        NOT NULL,  -- text from import; may list several prices
  quantity         INTEGER     NOT NULL,
  line_total       NUMERIC(12, 2) NOT NULL
);

-- A full calendar year of sales (2025), spread month by month.
INSERT INTO staging.flat_sales
  (order_id, line_no, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, product_price, quantity, line_total)
VALUES
  ('ORD-2025-001', 1, '2025-01-06', 'Ayesha Khan',  'ayesha.khan@example.com',  'Lahore',     'Wireless Mouse',              'Electronics',             '25.00',        2,  50.00),
  ('ORD-2025-001', 2, '2025-01-06', 'Ayesha Khan',  'ayesha.khan@example.com',  'Lahore',     'USB-C Cable',                 'Electronics',             '12.50',        3,  37.50),
  ('ORD-2025-002', 1, '2025-01-14', 'Bilal Ahmed',  'bilal.ahmed@example.com',  'Karachi',    'Noise-Cancelling Headphones', 'Audio',                   '199.00',       1, 199.00),
  ('ORD-2025-003', 1, '2025-01-22', 'Chen Wei',     'chen.wei@example.com',     'Islamabad',  'Mechanical Keyboard',         'Electronics',             '89.99',        1,  89.99),
  ('ORD-2025-003', 2, '2025-01-22', 'Chen Wei',     'chen.wei@example.com',     'Islamabad',  'Notebook (A5)',               'Stationery',              '4.50',         5,  22.50),

  ('ORD-2025-004', 1, '2025-02-03', 'Fatima Noor',  'fatima.noor@example.com',  'Lahore',     'Bluetooth Speaker',           'Audio',                   '59.99',        2, 119.98),
  ('ORD-2025-005', 1, '2025-02-11', 'Usman Tariq',  'usman.tariq@example.com',  'Karachi',    'Laptop Stand',                'Accessories',             '34.00',        1,  34.00),
  ('ORD-2025-005', 2, '2025-02-11', 'Usman Tariq',  'usman.tariq@example.com',  'Karachi',    'Gel Pen Pack',                'Stationery',              '6.75',         4,  27.00),
  ('ORD-2025-006', 1, '2025-02-18', 'Ayesha Khan',  'ayesha.khan@example.com',  'Lahore',     'Wireless Mouse, USB-C Cable', 'Electronics, Electronics', '25.00, 12.50', 1,  37.50),
  ('ORD-2025-007', 1, '2025-02-25', 'Sara Malik',   'sara.malik@example.com',   'Rawalpindi', 'Office Chair',                'Furniture',               '149.00',       1, 149.00),

  ('ORD-2025-008', 1, '2025-03-04', 'Ahmed Raza',   'ahmed.raza@example.com',   'Multan',     'Desk Lamp',                   'Furniture',               '29.99',        2,  59.98),
  ('ORD-2025-009', 1, '2025-03-12', 'Nadia Iqbal',  'nadia.iqbal@example.com',  'Faisalabad', 'Mechanical Keyboard',         'Electronics',             '89.99',        1,  89.99),
  ('ORD-2025-009', 2, '2025-03-12', 'Nadia Iqbal',  'nadia.iqbal@example.com',  'Faisalabad', 'Wireless Mouse',              'Electronics',             '25.00',        1,  25.00),
  ('ORD-2025-010', 1, '2025-03-20', 'Bilal Ahmed',  'bilal.ahmed@example.com',  'Karachi',    'Bluetooth Speaker',           'Audio',                   '59.99',        1,  59.99),
  ('ORD-2025-011', 1, '2025-03-28', 'Chen Wei',     'chen.wei@example.com',     'Islamabad',  'Notebook (A5), Gel Pen Pack', 'Stationery, Stationery',  '4.50, 6.75',   3,  33.75),

  ('ORD-2025-012', 1, '2025-04-05', 'Ayesha Khan',  'ayesha.khan@example.com',  'Lahore',     'Noise-Cancelling Headphones', 'Audio',                   '199.00',       1, 199.00),
  ('ORD-2025-013', 1, '2025-04-15', 'Fatima Noor',  'fatima.noor@example.com',  'Lahore',     'Laptop Stand',                'Accessories',             '34.00',        2,  68.00),
  ('ORD-2025-014', 1, '2025-04-23', 'Usman Tariq',  'usman.tariq@example.com',  'Karachi',    'USB-C Cable',                 'Electronics',             '12.50',        6,  75.00),
  ('ORD-2025-015', 1, '2025-04-29', 'Sara Malik',   'sara.malik@example.com',   'Rawalpindi', 'Desk Lamp',                   'Furniture',               '29.99',        1,  29.99),

  ('ORD-2025-016', 1, '2025-05-07', 'Nadia Iqbal',  'nadia.iqbal@example.com',  'Faisalabad', 'Office Chair',                'Furniture',               '149.00',       1, 149.00),
  ('ORD-2025-017', 1, '2025-05-14', 'Ahmed Raza',   'ahmed.raza@example.com',   'Multan',     'Wireless Mouse',              'Electronics',             '25.00',        2,  50.00),
  ('ORD-2025-018', 1, '2025-05-21', 'Bilal Ahmed',  'bilal.ahmed@example.com',  'Karachi',    'Mechanical Keyboard',         'Electronics',             '89.99',        2, 179.98),
  ('ORD-2025-019', 1, '2025-05-30', 'Chen Wei',     'chen.wei@example.com',     'Islamabad',  'Desk Lamp, Notebook (A5)',    'Furniture, Stationery',   '29.99, 4.50',  1,  34.49),

  ('ORD-2025-020', 1, '2025-06-06', 'Fatima Noor',  'fatima.noor@example.com',  'Lahore',     'Bluetooth Speaker',           'Audio',                   '59.99',        1,  59.99),
  ('ORD-2025-021', 1, '2025-06-13', 'Ayesha Khan',  'ayesha.khan@example.com',  'Lahore',     'Gel Pen Pack',                'Stationery',              '6.75',        10,  67.50),
  ('ORD-2025-022', 1, '2025-06-19', 'Sara Malik',   'sara.malik@example.com',   'Rawalpindi', 'Noise-Cancelling Headphones', 'Audio',                   '199.00',       1, 199.00),
  ('ORD-2025-023', 1, '2025-06-27', 'Usman Tariq',  'usman.tariq@example.com',  'Karachi',    'Laptop Stand',                'Accessories',             '34.00',        1,  34.00),

  ('ORD-2025-024', 1, '2025-07-03', 'Nadia Iqbal',  'nadia.iqbal@example.com',  'Faisalabad', 'Wireless Mouse',              'Electronics',             '25.00',        3,  75.00),
  ('ORD-2025-025', 1, '2025-07-10', 'Ahmed Raza',   'ahmed.raza@example.com',   'Multan',     'Office Chair',                'Furniture',               '149.00',       1, 149.00),
  ('ORD-2025-026', 1, '2025-07-18', 'Bilal Ahmed',  'bilal.ahmed@example.com',  'Karachi',    'USB-C Cable',                 'Electronics',             '12.50',        8, 100.00),
  ('ORD-2025-027', 1, '2025-07-26', 'Chen Wei',     'chen.wei@example.com',     'Islamabad',  'Mechanical Keyboard',         'Electronics',             '89.99',        1,  89.99),

  ('ORD-2025-028', 1, '2025-08-04', 'Ayesha Khan',  'ayesha.khan@example.com',  'Lahore',     'Bluetooth Speaker',           'Audio',                   '59.99',        2, 119.98),
  ('ORD-2025-029', 1, '2025-08-11', 'Fatima Noor',  'fatima.noor@example.com',  'Lahore',     'Notebook (A5)',               'Stationery',              '4.50',        20,  90.00),
  ('ORD-2025-030', 1, '2025-08-19', 'Sara Malik',   'sara.malik@example.com',   'Rawalpindi', 'Laptop Stand',                'Accessories',             '34.00',        1,  34.00),
  ('ORD-2025-031', 1, '2025-08-28', 'Usman Tariq',  'usman.tariq@example.com',  'Karachi',    'Desk Lamp',                   'Furniture',               '29.99',        2,  59.98),

  ('ORD-2025-032', 1, '2025-09-05', 'Nadia Iqbal',  'nadia.iqbal@example.com',  'Faisalabad', 'Noise-Cancelling Headphones', 'Audio',                   '199.00',       1, 199.00),
  ('ORD-2025-033', 1, '2025-09-12', 'Ahmed Raza',   'ahmed.raza@example.com',   'Multan',     'Wireless Mouse, USB-C Cable', 'Electronics, Electronics', '25.00, 12.50', 2,  75.00),
  ('ORD-2025-034', 1, '2025-09-20', 'Bilal Ahmed',  'bilal.ahmed@example.com',  'Karachi',    'Office Chair',                'Furniture',               '149.00',       1, 149.00),
  ('ORD-2025-035', 1, '2025-09-27', 'Chen Wei',     'chen.wei@example.com',     'Islamabad',  'Bluetooth Speaker',           'Audio',                   '59.99',        1,  59.99),

  ('ORD-2025-036', 1, '2025-10-03', 'Ayesha Khan',  'ayesha.khan@example.com',  'Lahore',     'Mechanical Keyboard',         'Electronics',             '89.99',        1,  89.99),
  ('ORD-2025-037', 1, '2025-10-10', 'Fatima Noor',  'fatima.noor@example.com',  'Lahore',     'Desk Lamp',                   'Furniture',               '29.99',        1,  29.99),
  ('ORD-2025-038', 1, '2025-10-17', 'Sara Malik',   'sara.malik@example.com',   'Rawalpindi', 'Notebook (A5)',               'Stationery',              '4.50',        12,  54.00),
  ('ORD-2025-039', 1, '2025-10-24', 'Usman Tariq',  'usman.tariq@example.com',  'Karachi',    'Laptop Stand',                'Accessories',             '34.00',        2,  68.00),

  ('ORD-2025-040', 1, '2025-11-04', 'Nadia Iqbal',  'nadia.iqbal@example.com',  'Faisalabad', 'Wireless Mouse',              'Electronics',             '25.00',        4, 100.00),
  ('ORD-2025-041', 1, '2025-11-11', 'Ahmed Raza',   'ahmed.raza@example.com',   'Multan',     'Noise-Cancelling Headphones', 'Audio',                   '199.00',       1, 199.00),
  ('ORD-2025-042', 1, '2025-11-19', 'Bilal Ahmed',  'bilal.ahmed@example.com',  'Karachi',    'Gel Pen Pack',                'Stationery',              '6.75',         6,  40.50),
  ('ORD-2025-043', 1, '2025-11-26', 'Chen Wei',     'chen.wei@example.com',     'Islamabad',  'Office Chair',                'Furniture',               '149.00',       1, 149.00),

  ('ORD-2025-044', 1, '2025-12-03', 'Ayesha Khan',  'ayesha.khan@example.com',  'Lahore',     'USB-C Cable',                 'Electronics',             '12.50',        5,  62.50),
  ('ORD-2025-045', 1, '2025-12-09', 'Fatima Noor',  'fatima.noor@example.com',  'Lahore',     'Mechanical Keyboard',         'Electronics',             '89.99',        1,  89.99),
  ('ORD-2025-046', 1, '2025-12-15', 'Sara Malik',   'sara.malik@example.com',   'Rawalpindi', 'Bluetooth Speaker',           'Audio',                   '59.99',        1,  59.99),

  -- Zara Sheikh has exactly ONE order line: perfect for the delete anomaly,
  -- because deleting it erases every fact about her (email, city) at once.
  ('ORD-2025-047', 1, '2025-12-18', 'Zara Sheikh',  'zara.sheikh@example.com',  'Sialkot',    'Gel Pen Pack',                'Stationery',              '6.75',         2,  13.50);
