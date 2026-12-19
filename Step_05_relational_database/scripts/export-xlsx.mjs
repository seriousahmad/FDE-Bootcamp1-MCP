// Exports the normalized sales database to a multi-sheet .xlsx workbook.
// Usage: npm run db:export   (writes exports/sales-database.xlsx)
import { mkdir } from "node:fs/promises";
import path from "node:path";
import ExcelJS from "exceljs";
import { Client } from "pg";
import { connectionString, projectRoot } from "./lib.mjs";

const MONEY = "#,##0.00";
const INT = "0";

function addTable(workbook, name, columns, rows) {
  const ws = workbook.addWorksheet(name);
  ws.columns = columns.map((c) => ({
    header: c.header,
    key: c.key,
    width: c.width ?? 18,
  }));
  if (rows.length > 0) ws.addRows(rows);

  const header = ws.getRow(1);
  header.font = { bold: true };
  header.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE7E6E6" } };

  ws.views = [{ state: "frozen", ySplit: 1 }];
  const lastCol = ws.getColumn(columns.length).letter;
  ws.autoFilter = { from: "A1", to: `${lastCol}1` };

  for (const c of columns) {
    if (c.numFmt) ws.getColumn(c.key).numFmt = c.numFmt;
  }
  return ws;
}

async function main() {
  const client = new Client({ connectionString: await connectionString() });
  client.on("error", (error) => {
    console.error("pg client error (connection dropped):", error);
  });
  await client.connect();

  try {
    const rows = async (sql) => (await client.query(sql)).rows;

    const workbook = new ExcelJS.Workbook();
    workbook.creator = "Step 05 — Relational Databases";
    workbook.created = new Date();

    // Sheet 1: summary.
    const counts = await rows(`
      SELECT 'customers' AS table_name, count(*)::int AS n FROM customers
      UNION ALL SELECT 'categories', count(*)::int FROM categories
      UNION ALL SELECT 'products', count(*)::int FROM products
      UNION ALL SELECT 'orders', count(*)::int FROM orders
      UNION ALL SELECT 'order_items', count(*)::int FROM order_items
      UNION ALL SELECT 'staging.flat_sales', count(*)::int FROM staging.flat_sales
      UNION ALL SELECT 'staging.sales_1nf', count(*)::int FROM staging.sales_1nf`);
    addTable(
      workbook,
      "Summary",
      [
        { header: "table", key: "table_name", width: 28 },
        { header: "rows", key: "n", width: 10, numFmt: INT },
      ],
      counts,
    );

    // Normalized tables.
    const customers = await rows(`
      SELECT org_id, customer_id::text AS customer_id, name, email, city
        FROM customers ORDER BY org_id, name`);
    addTable(
      workbook,
      "customers",
      [
        { header: "org_id", key: "org_id", width: 16 },
        { header: "customer_id", key: "customer_id", width: 38 },
        { header: "name", key: "name", width: 20 },
        { header: "email", key: "email", width: 30 },
        { header: "city", key: "city", width: 16 },
      ],
      customers,
    );

    const categories = await rows(`
      SELECT org_id, category_id::text AS category_id, name
        FROM categories ORDER BY org_id, name`);
    addTable(
      workbook,
      "categories",
      [
        { header: "org_id", key: "org_id", width: 16 },
        { header: "category_id", key: "category_id", width: 38 },
        { header: "name", key: "name", width: 20 },
      ],
      categories,
    );

    const products = await rows(`
      SELECT org_id, product_id::text AS product_id, name,
             unit_price::float8 AS unit_price, category_id::text AS category_id
        FROM products ORDER BY org_id, name`);
    addTable(
      workbook,
      "products",
      [
        { header: "org_id", key: "org_id", width: 16 },
        { header: "product_id", key: "product_id", width: 38 },
        { header: "name", key: "name", width: 28 },
        { header: "unit_price", key: "unit_price", width: 14, numFmt: MONEY },
        { header: "category_id", key: "category_id", width: 38 },
      ],
      products,
    );

    const orders = await rows(`
      SELECT org_id, order_id, to_char(order_date, 'YYYY-MM-DD') AS order_date,
             customer_id::text AS customer_id
        FROM orders ORDER BY org_id, order_id`);
    addTable(
      workbook,
      "orders",
      [
        { header: "org_id", key: "org_id", width: 16 },
        { header: "order_id", key: "order_id", width: 16 },
        { header: "order_date", key: "order_date", width: 14 },
        { header: "customer_id", key: "customer_id", width: 38 },
      ],
      orders,
    );

    const orderItems = await rows(`
      SELECT org_id, order_id, product_id::text AS product_id, quantity,
             unit_price::float8 AS unit_price, line_total::float8 AS line_total
        FROM order_items ORDER BY org_id, order_id, product_id`);
    addTable(
      workbook,
      "order_items",
      [
        { header: "org_id", key: "org_id", width: 16 },
        { header: "order_id", key: "order_id", width: 16 },
        { header: "product_id", key: "product_id", width: 38 },
        { header: "quantity", key: "quantity", width: 10, numFmt: INT },
        { header: "unit_price", key: "unit_price", width: 14, numFmt: MONEY },
        { header: "line_total", key: "line_total", width: 14, numFmt: MONEY },
      ],
      orderItems,
    );

    // Friendly joined view (one row per order line).
    const joined = await rows(`
      SELECT o.order_id,
             to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
             c.name AS customer_name,
             c.city,
             p.name AS product_name,
             cat.name AS category,
             oi.quantity,
             oi.unit_price::float8 AS unit_price,
             oi.line_total::float8 AS line_total
        FROM orders o
        JOIN customers c   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
        JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        JOIN products p    ON p.org_id = oi.org_id AND p.product_id = oi.product_id
        JOIN categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
       ORDER BY o.order_id, p.name`);
    addTable(
      workbook,
      "orders_joined",
      [
        { header: "order_id", key: "order_id", width: 16 },
        { header: "order_date", key: "order_date", width: 14 },
        { header: "customer_name", key: "customer_name", width: 20 },
        { header: "city", key: "city", width: 16 },
        { header: "product_name", key: "product_name", width: 28 },
        { header: "category", key: "category", width: 16 },
        { header: "quantity", key: "quantity", width: 10, numFmt: INT },
        { header: "unit_price", key: "unit_price", width: 14, numFmt: MONEY },
        { header: "line_total", key: "line_total", width: 14, numFmt: MONEY },
      ],
      joined,
    );

    // Raw source for reference.
    const flat = await rows(`
      SELECT order_id, line_no, to_char(order_date, 'YYYY-MM-DD') AS order_date,
             customer_name, customer_email, customer_city,
             product_name, product_category, product_price, quantity,
             line_total::float8 AS line_total
        FROM staging.flat_sales ORDER BY order_id, line_no`);
    addTable(
      workbook,
      "flat_sales_raw",
      [
        { header: "order_id", key: "order_id", width: 16 },
        { header: "line_no", key: "line_no", width: 8, numFmt: INT },
        { header: "order_date", key: "order_date", width: 14 },
        { header: "customer_name", key: "customer_name", width: 20 },
        { header: "customer_email", key: "customer_email", width: 30 },
        { header: "customer_city", key: "customer_city", width: 16 },
        { header: "product_name", key: "product_name", width: 30 },
        { header: "product_category", key: "product_category", width: 24 },
        { header: "product_price", key: "product_price", width: 16 },
        { header: "quantity", key: "quantity", width: 10, numFmt: INT },
        { header: "line_total", key: "line_total", width: 14, numFmt: MONEY },
      ],
      flat,
    );

    const outDir = path.join(projectRoot, "exports");
    await mkdir(outDir, { recursive: true });
    const outFile = path.join(outDir, "sales-database.xlsx");
    await workbook.xlsx.writeFile(outFile);

    console.log(`Wrote ${outFile}`);
    console.log(
      "Sheets:",
      workbook.worksheets.map((ws) => `${ws.name} (${ws.rowCount - 1})`).join(", "),
    );
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
