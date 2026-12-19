// Copies the demo company's normalized sales data into another company (org),
// so a specific signed-in user's account can see it. The target org is the
// Better Auth organization id (the `org_id` carried on the MCP token).
//
// Usage:
//   npm run db:seed -- <target_org_id>
//   TARGET_ORG_ID=<target_org_id> npm run db:seed
//
// Find your org id from the D1 side, e.g.:
//   npx wrangler d1 execute notes-auth --remote --command \
//     "SELECT m.organizationId, u.email FROM member m JOIN user u ON u.id=m.userId"
//
// The copy is re-runnable: it first clears this org's existing sales rows.
import { Client } from "pg";
import { connectionString } from "./lib.mjs";

const DEMO_ORG = "demo-company";

async function main() {
  const target = process.argv[2] ?? process.env.TARGET_ORG_ID;
  if (!target) {
    throw new Error(
      "Usage: npm run db:seed -- <target_org_id> (or set TARGET_ORG_ID).",
    );
  }
  if (target === DEMO_ORG) {
    throw new Error("Target is already the demo org; pass your own org_id.");
  }

  const client = new Client({ connectionString: await connectionString() });
  client.on("error", (error) => {
    console.error("pg client error (connection dropped):", error);
  });
  await client.connect();

  try {
    const demo = await client.query(
      "SELECT count(*)::int AS n FROM order_items WHERE org_id = $1",
      [DEMO_ORG],
    );
    if (demo.rows[0].n === 0) {
      throw new Error(
        "The demo company has no data. Run `npm run db:migrate` first.",
      );
    }

    await client.query("BEGIN");
    try {
      // Clear this org's existing sales rows, children first.
      await client.query("DELETE FROM order_items WHERE org_id = $1", [target]);
      await client.query("DELETE FROM orders WHERE org_id = $1", [target]);
      await client.query("DELETE FROM products WHERE org_id = $1", [target]);
      await client.query("DELETE FROM customers WHERE org_id = $1", [target]);
      await client.query("DELETE FROM categories WHERE org_id = $1", [target]);

      // Copy parents first so foreign keys resolve. Surrogate ids are preserved;
      // because every key is prefixed by org_id, the same ids can live under a
      // second org without colliding.
      await client.query(
        `INSERT INTO categories (org_id, category_id, name)
         SELECT $1, category_id, name FROM categories WHERE org_id = $2`,
        [target, DEMO_ORG],
      );
      await client.query(
        `INSERT INTO customers (org_id, customer_id, name, email, city)
         SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = $2`,
        [target, DEMO_ORG],
      );
      await client.query(
        `INSERT INTO products (org_id, product_id, name, unit_price, category_id)
         SELECT $1, product_id, name, unit_price, category_id
           FROM products WHERE org_id = $2`,
        [target, DEMO_ORG],
      );
      await client.query(
        `INSERT INTO orders (org_id, order_id, order_date, customer_id)
         SELECT $1, order_id, order_date, customer_id
           FROM orders WHERE org_id = $2`,
        [target, DEMO_ORG],
      );
      await client.query(
        `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
         SELECT $1, order_id, product_id, quantity, unit_price
           FROM order_items WHERE org_id = $2`,
        [target, DEMO_ORG],
      );

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }

    const summary = await client.query(
      `SELECT
         (SELECT count(*) FROM customers   WHERE org_id = $1)::int AS customers,
         (SELECT count(*) FROM categories  WHERE org_id = $1)::int AS categories,
         (SELECT count(*) FROM products    WHERE org_id = $1)::int AS products,
         (SELECT count(*) FROM orders      WHERE org_id = $1)::int AS orders,
         (SELECT count(*) FROM order_items WHERE org_id = $1)::int AS order_items`,
      [target],
    );
    console.log(`Seeded org ${target}:`, summary.rows[0]);
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
