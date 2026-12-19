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
//
// The script runs as the owner (it is an admin copy across two companies), but
// it sets the tenant the same way the Worker does: app.tenant_id, transaction-
// local, one transaction per company. Every statement also names org_id
// explicitly, so the copy still works if the script is later run as a role
// that cannot bypass row-level security.
import { Client } from "pg";
import { connectionString, withTenantTransaction } from "./lib.mjs";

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
  client.on("error", () => {
    console.error("pg client error (connection dropped)");
  });
  await client.connect();

  try {
    // Read the demo company inside a demo-company transaction.
    const source = await withTenantTransaction(client, DEMO_ORG, async (tx) => {
      const categories = await tx.query(
        `SELECT category_id, name
           FROM categories
          WHERE org_id = $1
          ORDER BY category_id`,
        [DEMO_ORG],
      );
      const customers = await tx.query(
        `SELECT customer_id, name, email, city
           FROM customers
          WHERE org_id = $1
          ORDER BY customer_id`,
        [DEMO_ORG],
      );
      const products = await tx.query(
        `SELECT product_id, name, unit_price, category_id
           FROM products
          WHERE org_id = $1
          ORDER BY product_id`,
        [DEMO_ORG],
      );
      const orders = await tx.query(
        `SELECT order_id, to_char(order_date, 'YYYY-MM-DD') AS order_date, customer_id
           FROM orders
          WHERE org_id = $1
          ORDER BY order_id`,
        [DEMO_ORG],
      );
      const orderItems = await tx.query(
        `SELECT order_id, product_id, quantity, unit_price
           FROM order_items
          WHERE org_id = $1
          ORDER BY order_id, product_id`,
        [DEMO_ORG],
      );
      return {
        categories: categories.rows,
        customers: customers.rows,
        products: products.rows,
        orders: orders.rows,
        orderItems: orderItems.rows,
      };
    });

    if (source.orderItems.length === 0) {
      throw new Error(
        "The demo company has no data. Run `npm run db:migrate` first.",
      );
    }

    // Replace the target company's rows inside a target transaction. The
    // surrogate ids are preserved; because every key is prefixed by org_id, the
    // same ids can live under a second org without colliding.
    const summary = await withTenantTransaction(client, target, async (tx) => {
      await tx.query("DELETE FROM order_items WHERE org_id = $1", [target]);
      await tx.query("DELETE FROM orders WHERE org_id = $1", [target]);
      await tx.query("DELETE FROM products WHERE org_id = $1", [target]);
      await tx.query("DELETE FROM customers WHERE org_id = $1", [target]);
      await tx.query("DELETE FROM categories WHERE org_id = $1", [target]);

      for (const row of source.categories) {
        await tx.query(
          `INSERT INTO categories (org_id, category_id, name)
           VALUES ($1, $2, $3)`,
          [target, row.category_id, row.name],
        );
      }
      for (const row of source.customers) {
        await tx.query(
          `INSERT INTO customers (org_id, customer_id, name, email, city)
           VALUES ($1, $2, $3, $4, $5)`,
          [target, row.customer_id, row.name, row.email, row.city],
        );
      }
      for (const row of source.products) {
        await tx.query(
          `INSERT INTO products (org_id, product_id, name, unit_price, category_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [target, row.product_id, row.name, row.unit_price, row.category_id],
        );
      }
      for (const row of source.orders) {
        await tx.query(
          `INSERT INTO orders (org_id, order_id, order_date, customer_id)
           VALUES ($1, $2, $3::date, $4)`,
          [target, row.order_id, row.order_date, row.customer_id],
        );
      }
      for (const row of source.orderItems) {
        await tx.query(
          `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
           VALUES ($1, $2, $3, $4, $5)`,
          [target, row.order_id, row.product_id, row.quantity, row.unit_price],
        );
      }

      const counts = await tx.query(
        `SELECT
           (SELECT count(*) FROM customers   WHERE org_id = $1)::int AS customers,
           (SELECT count(*) FROM categories  WHERE org_id = $1)::int AS categories,
           (SELECT count(*) FROM products    WHERE org_id = $1)::int AS products,
           (SELECT count(*) FROM orders      WHERE org_id = $1)::int AS orders,
           (SELECT count(*) FROM order_items WHERE org_id = $1)::int AS order_items`,
        [target],
      );
      return counts.rows[0];
    });

    console.log(`Seeded org ${target}:`, summary);
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
