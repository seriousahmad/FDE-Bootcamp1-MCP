// Demonstrates the update, insert, and delete anomalies in the denormalized
// staging.flat_sales table. Every demo runs inside a transaction that is
// ROLLED BACK, so the seeded year of sales is left untouched.
//
// Usage: npm run db:demo   (after npm run db:migrate)
import { Client } from "pg";
import { connectionString } from "./lib.mjs";

const DEMO_ORG = "demo-company";

/** Start a rollback-only demo transaction scoped to the demo company. */
async function beginDemo(client) {
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO_ORG]);
}

function printTable(title, result) {
  console.log(`\n${title}`);
  const { rows, fields } = result;
  if (rows.length === 0) {
    console.log("  (0 rows)");
    return;
  }
  const cols = fields.map((field) => field.name);
  const widths = cols.map((col) =>
    Math.max(col.length, ...rows.map((row) => String(row[col] ?? "∅").length)),
  );
  const cell = (value) => String(value ?? "∅");
  console.log("  " + cols.map((c, i) => c.padEnd(widths[i])).join(" | "));
  console.log("  " + widths.map((w) => "-".repeat(w)).join("-+-"));
  for (const row of rows) {
    console.log(
      "  " + cols.map((c, i) => cell(row[c]).padEnd(widths[i])).join(" | "),
    );
  }
}

/** One customer's city is stored on every order line; fix one, leave the rest. */
async function demoUpdate(client) {
  await beginDemo(client);
  try {
    printTable(
      "UPDATE ANOMALY — before: Ayesha Khan lives in one city",
      await client.query(
        `SELECT customer_name, customer_city
           FROM staging.flat_sales
          WHERE customer_name = $1
          GROUP BY 1, 2 ORDER BY 2`,
        ["Ayesha Khan"],
      ),
    );

    const updated = await client.query(
      `UPDATE staging.flat_sales
          SET customer_city = $1
        WHERE order_id = $2 AND line_no = 1`,
      ["Karachi", "ORD-2025-044"],
    );
    console.log(
      `\n  (the rep updated the latest order only — ${updated.rowCount} row set to Karachi)`,
    );

    printTable(
      "UPDATE ANOMALY — after: the SAME customer is now in two cities",
      await client.query(
        `SELECT customer_name, customer_city
           FROM staging.flat_sales
          WHERE customer_name = $1
          GROUP BY 1, 2 ORDER BY 2`,
        ["Ayesha Khan"],
      ),
    );
  } finally {
    await client.query("ROLLBACK");
  }
}

/** A product cannot exist without an order/customer to hang off of. */
async function demoInsert(client) {
  console.log("\nINSERT ANOMALY — try to add product 'Webcam' with no order or customer:");
  try {
    await client.query(
      `INSERT INTO staging.flat_sales
         (order_id, line_no, order_date, customer_name, customer_email,
          customer_city, product_name, product_category, product_price,
          quantity, line_total)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [null, 1, "2025-12-20", null, null, null, "Webcam", "Accessories", "45.00", 0, 0],
    );
    console.log("  Unexpectedly succeeded: the table should have refused this.");
  } catch (error) {
    console.log(`  ERROR: ${error.message}`);
  }

  console.log("\n  Workaround: invent a fake order just to hold the product:");
  await beginDemo(client);
  try {
    await client.query(
      `INSERT INTO staging.flat_sales
         (order_id, line_no, order_date, customer_name, customer_email,
          customer_city, product_name, product_category, product_price,
          quantity, line_total)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      ["ORD-2025-999", 1, "2025-12-20", "N/A", "n/a@example.com", "N/A",
       "Webcam", "Accessories", "45.00", 1, 45.00],
    );
    printTable(
      "  Result: the product exists only as a fake order line",
      await client.query(
        `SELECT order_id, customer_name, product_name, product_category, product_price
           FROM staging.flat_sales WHERE product_name = $1`,
        ["Webcam"],
      ),
    );
  } finally {
    await client.query("ROLLBACK");
  }
}

/** Deleting the last row for an entity destroys facts that lived only there. */
async function demoDelete(client) {
  await beginDemo(client);
  try {
    printTable(
      "DELETE ANOMALY — before: Zara Sheikh exists only in her one order line",
      await client.query(
        `SELECT customer_name, customer_email, customer_city, product_name
           FROM staging.flat_sales WHERE customer_name = $1`,
        ["Zara Sheikh"],
      ),
    );

    const deleted = await client.query(
      `DELETE FROM staging.flat_sales WHERE customer_name = $1`,
      ["Zara Sheikh"],
    );
    console.log(`\n  (deleted ${deleted.rowCount} row)`);

    printTable(
      "DELETE ANOMALY — after: her email and city are gone, nowhere else stored",
      await client.query(
        `SELECT customer_name, customer_email, customer_city
           FROM staging.flat_sales WHERE customer_name = $1`,
        ["Zara Sheikh"],
      ),
    );
  } finally {
    await client.query("ROLLBACK");
  }

  await beginDemo(client);
  try {
    printTable(
      "\nDELETE ANOMALY (product) — before: Desk Lamp's catalog facts live in the rows",
      await client.query(
        `SELECT DISTINCT product_name, product_category, product_price
           FROM staging.flat_sales
          WHERE product_name LIKE '%' || $1 || '%'`,
        ["Desk Lamp"],
      ),
    );

    // LIKE (not =) because "Desk Lamp" is sometimes buried in a comma cell.
    const deleted = await client.query(
      `DELETE FROM staging.flat_sales
        WHERE product_name LIKE '%' || $1 || '%'`,
      ["Desk Lamp"],
    );
    console.log(`\n  (deleted ${deleted.rowCount} rows mentioning Desk Lamp)`);

    printTable(
      "  after: nothing records that Desk Lamp is Furniture at 29.99",
      await client.query(
        `SELECT DISTINCT product_name, product_category, product_price
           FROM staging.flat_sales
          WHERE product_name LIKE '%' || $1 || '%'`,
        ["Desk Lamp"],
      ),
    );
  } finally {
    await client.query("ROLLBACK");
  }
}

async function main() {
  const client = new Client({ connectionString: await connectionString() });
  // Every Client gets an error listener so a dropped socket is logged, not thrown.
  client.on("error", (error) => {
    console.error("pg client error:", error);
  });

  await client.connect();
  try {
    let count;
    try {
      ({ rows: count } = await client.query(
        "SELECT count(*)::int AS n FROM staging.flat_sales",
      ));
    } catch {
      throw new Error(
        "staging.flat_sales does not exist. Run `npm run db:migrate` first.",
      );
    }
    if (count[0].n === 0) {
      throw new Error(
        "staging.flat_sales is empty. Run `npm run db:migrate` first.",
      );
    }

    console.log(`staging.flat_sales: ${count[0].n} rows`);
    await demoUpdate(client);
    await demoInsert(client);
    await demoDelete(client);
    console.log("\nAll demos rolled back; the seeded table is unchanged.");
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
