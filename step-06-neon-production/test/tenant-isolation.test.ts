import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ALL_TENANT_TABLES,
  COMPANY_A,
  NORMALIZED_TABLES,
  connectConnector,
  connectOwner,
  createTenantFixture,
  replyText,
  sqlLiteral,
  withTenant,
  type NormalizedTable,
  type TenantFixture,
  type TenantTable,
} from "./tenant-fixture";
import {
  createBusinessToolClient,
  type BusinessToolClient,
  type BusinessToolResult,
} from "./test-mcp-client";

let fixture: TenantFixture;

const EXPECTED_A: Record<NormalizedTable, number> = {
  customers: 9,
  categories: 5,
  products: 10,
  orders: 47,
  order_items: 55,
};

const EXPECTED_B: Record<NormalizedTable, number> = {
  customers: 1,
  categories: 1,
  products: 1,
  orders: 2,
  order_items: 1,
};

const FORBIDDEN_A_VALUES = [
  "Ayesha Khan",
  "Zara Sheikh",
  "Noise-Cancelling Headphones",
  "ayesha.khan@example.com",
  "Lahore",
  "ORD-2025-047",
];

beforeAll(async () => {
  fixture = await createTenantFixture();
}, 60_000);

afterAll(async () => {
  if (fixture) await fixture.cleanup();
}, 60_000);

function structured(result: BusinessToolResult, label: string): Record<string, unknown> {
  expect(result.isError, `${label}: ${replyText(result)}`).toBeUndefined();
  const value = result.structuredContent;
  expect(value, `${label} structuredContent`).toBeDefined();
  return value as Record<string, unknown>;
}

function expectNoForbidden(
  value: unknown,
  forbidden: string[],
  label: string,
): void {
  const text = JSON.stringify(value);
  for (const needle of forbidden) {
    expect(text.includes(needle), `${label} leaked "${needle}"`).toBe(false);
  }
}

describe("direct database data matrix", () => {
  it("with no company sees 0 rows and with each company sees only its own rows in every table", async () => {
    const owner = await connectOwner();
    const expected: Record<TenantTable, Record<string, number>> = {} as Record<
      TenantTable,
      Record<string, number>
    >;
    try {
      for (const table of ALL_TENANT_TABLES) {
        const result = await owner.query<{ org_id: string; n: number }>(
          `SELECT org_id, count(*)::int AS n FROM ${table} GROUP BY org_id`,
        );
        expected[table] = Object.fromEntries(
          result.rows.map((row) => [row.org_id, row.n]),
        );
      }
    } finally {
      await owner.end().catch(() => {});
    }

    expect(expected.orders[COMPANY_A]).toBe(47);
    expect(expected["staging.flat_sales"][COMPANY_A]).toBeGreaterThan(0);
    expect(expected["staging.sales_1nf"][COMPANY_A]).toBeGreaterThan(0);
    for (const table of NORMALIZED_TABLES) {
      expect(expected[table][fixture.b.orgId], `owner count ${table}`).toBe(
        EXPECTED_B[table],
      );
    }
    expect(expected["staging.flat_sales"][fixture.b.orgId] ?? 0).toBe(0);

    const connector = await connectConnector();
    try {
      for (const table of ALL_TENANT_TABLES) {
        const none = await connector.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${table}`,
        );
        expect(none.rows[0]?.n, `${table} without a tenant`).toBe(0);
      }

      for (const company of [
        COMPANY_A,
        fixture.b.orgId,
        `matrix-nobody-${crypto.randomUUID().slice(0, 8)}`,
      ]) {
        const seen = await withTenant(connector, company, async () => {
          const results: Record<
            string,
            Array<{ org_id: string; n: number }>
          > = {};
          for (const table of ALL_TENANT_TABLES) {
            const rows = await connector.query<{ org_id: string; n: number }>(
              `SELECT org_id, count(*)::int AS n FROM ${table} GROUP BY org_id`,
            );
            results[table] = rows.rows;
          }
          return results;
        });

        for (const table of ALL_TENANT_TABLES) {
          const rows = seen[table] ?? [];
          const want = expected[table][company] ?? 0;
          if (want === 0) {
            expect(rows, `${company} sees ${table}`).toEqual([]);
          } else {
            expect(rows, `${company} sees ${table}`).toEqual([
              { org_id: company, n: want },
            ]);
          }
        }
      }

      const leftover = await connector.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM public.orders",
      );
      expect(leftover.rows[0]?.n, "rows visible after the transactions").toBe(
        0,
      );
    } finally {
      await connector.end().catch(() => {});
    }
  }, 60_000);

  it("refuses cross-company inserts, updates and deletes, and enforces composite foreign keys", async () => {
    const connector = await connectConnector();
    const b = fixture.b;
    const leak = crypto.randomUUID().slice(0, 10);
    try {
      const inserts: Array<{
        table: NormalizedTable;
        sql: string;
        params: unknown[];
      }> = [
        {
          table: "categories",
          sql: "INSERT INTO categories (org_id, category_id, name) VALUES ($1, $2, $3)",
          params: [b.orgId, crypto.randomUUID(), `leak-category-${leak}`],
        },
        {
          table: "customers",
          sql: `INSERT INTO customers (org_id, customer_id, name, email, city)
                VALUES ($1, $2, $3, $4, $5)`,
          params: [
            b.orgId,
            crypto.randomUUID(),
            `Leak Customer ${leak}`,
            `leak-${leak}@example.com`,
            "Leak City",
          ],
        },
        {
          table: "products",
          sql: `INSERT INTO products (org_id, product_id, name, unit_price, category_id)
                VALUES ($1, $2, $3, $4, $5)`,
          params: [
            b.orgId,
            crypto.randomUUID(),
            `Leak Product ${leak}`,
            "1.00",
            b.categoryId,
          ],
        },
        {
          table: "orders",
          sql: `INSERT INTO orders (org_id, order_id, order_date, customer_id)
                VALUES ($1, $2, CURRENT_DATE, $3)`,
          params: [b.orgId, `ORD-LEAK-${leak}`, b.customerId],
        },
        {
          table: "order_items",
          sql: `INSERT INTO order_items
                  (org_id, order_id, product_id, quantity, unit_price)
                VALUES ($1, $2, $3, $4, $5)`,
          params: [b.orgId, b.emptyOrderId, b.productId, 1, "1.00"],
        },
      ];

      for (const attempt of inserts) {
        await connector.query("BEGIN");
        try {
          await connector.query("SELECT set_config('app.tenant_id', $1, true)", [
            COMPANY_A,
          ]);
          let error: unknown;
          try {
            await connector.query(attempt.sql, attempt.params);
          } catch (caught) {
            error = caught;
          }
          expect(
            error,
            `${attempt.table} accepted a cross-company INSERT`,
          ).toBeDefined();
          expect(
            (error as { code?: string }).code,
            `${attempt.table} cross-company INSERT code`,
          ).toBe("42501");
        } finally {
          await connector.query("ROLLBACK").catch(() => {});
        }
      }

      const mutateColumns: Record<NormalizedTable, string> = {
        customers: "city",
        categories: "name",
        products: "name",
        orders: "order_date",
        order_items: "quantity",
      };
      for (const table of NORMALIZED_TABLES) {
        await connector.query("BEGIN");
        try {
          await connector.query("SELECT set_config('app.tenant_id', $1, true)", [
            COMPANY_A,
          ]);
          const column = mutateColumns[table];
          const updated = await connector.query(
            `UPDATE ${table} SET ${column} = ${column} WHERE org_id = $1`,
            [b.orgId],
          );
          expect(updated.rowCount, `${table} cross-company UPDATE`).toBe(0);
          const deleted = await connector.query(
            `DELETE FROM ${table} WHERE org_id = $1`,
            [b.orgId],
          );
          expect(deleted.rowCount, `${table} cross-company DELETE`).toBe(0);
        } finally {
          await connector.query("ROLLBACK").catch(() => {});
        }
      }

      // A row for company A cannot point at company B's customer or product:
      // the foreign keys are composite (org_id, id), so they include the tenant.
      await connector.query("BEGIN");
      try {
        await connector.query("SELECT set_config('app.tenant_id', $1, true)", [
          COMPANY_A,
        ]);
        let error: unknown;
        try {
          await connector.query(
            `INSERT INTO orders (org_id, order_id, order_date, customer_id)
             VALUES ($1, $2, CURRENT_DATE, $3)`,
            [COMPANY_A, `ORD-FK-${leak}`, b.customerId],
          );
        } catch (caught) {
          error = caught;
        }
        expect(
          (error as { code?: string }).code,
          "orders -> customers composite foreign key",
        ).toBe("23503");
      } finally {
        await connector.query("ROLLBACK").catch(() => {});
      }

      await connector.query("BEGIN");
      try {
        await connector.query("SELECT set_config('app.tenant_id', $1, true)", [
          COMPANY_A,
        ]);
        let error: unknown;
        try {
          await connector.query(
            `INSERT INTO order_items
               (org_id, order_id, product_id, quantity, unit_price)
             VALUES ($1, 'ORD-2025-047', $2, 1, 1.00)`,
            [COMPANY_A, b.productId],
          );
        } catch (caught) {
          error = caught;
        }
        expect(
          (error as { code?: string }).code,
          "order_items -> products composite foreign key",
        ).toBe("23503");
      } finally {
        await connector.query("ROLLBACK").catch(() => {});
      }
    } finally {
      await connector.end().catch(() => {});
    }
  }, 60_000);

  it("one shared connection: 200 alternating transactions leave nothing behind", async () => {
    const iterations = Array.from({ length: 200 }, (_, index) =>
      index % 2 === 0
        ? { company: COMPANY_A, visible: EXPECTED_A.orders }
        : { company: fixture.b.orgId, visible: EXPECTED_B.orders },
    );
    const sql = iterations
      .map(
        ({ company }) => `
          BEGIN;
          SELECT set_config('app.tenant_id', ${sqlLiteral(company)}, true);
          SELECT count(*) FILTER (WHERE org_id <> ${sqlLiteral(company)})::int AS foreign_rows,
                 count(*)::int AS visible
            FROM public.orders;
          COMMIT;
          SELECT count(*)::int AS visible_after FROM public.orders;
        `,
      )
      .join("\n");

    const connector = await connectConnector();
    try {
      const results = (await connector.query(sql)) as unknown as Array<{
        command: string;
        rows: Array<Record<string, unknown>>;
      }>;
      expect(results).toHaveLength(iterations.length * 5);
      iterations.forEach((iteration, index) => {
        const base = index * 5;
        expect(results[base]?.command).toBe("BEGIN");
        expect(results[base + 1]?.rows[0]?.set_config).toBe(iteration.company);
        expect(results[base + 2]?.rows[0]).toEqual({
          foreign_rows: 0,
          visible: iteration.visible,
        });
        expect(results[base + 3]?.command).toBe("COMMIT");
        expect(
          results[base + 4]?.rows[0]?.visible_after,
          `transaction ${index + 1} left rows visible`,
        ).toBe(0);
      });
    } finally {
      await connector.end().catch(() => {});
    }
  }, 120_000);
});

async function assertToolMatrix(
  client: BusinessToolClient,
  label: string,
  forbidden: string[],
  expectedCounts: Record<NormalizedTable, number>,
  expectedRevenue: number,
): Promise<void> {
  const describe = structured(
    await client.callTool("describe_schema", {}),
    `${label} describe_schema`,
  );
  expectNoForbidden(describe, forbidden, `${label} describe_schema`);
  const tables = describe.tables as Array<{ name: string; row_count: number }>;
  for (const table of NORMALIZED_TABLES) {
    expect(
      tables.find((candidate) => candidate.name === table)?.row_count,
      `${label} describe_schema ${table} row_count`,
    ).toBe(expectedCounts[table]);
  }

  const questions = [
    "total_revenue",
    "monthly_revenue",
    "top_products",
    "top_customers",
    "revenue_by_category",
    "average_order_value",
    "orders_per_customer",
    "units_by_product",
    "orders_per_month",
    "revenue_by_city",
  ];
  for (const question of questions) {
    const result = await client.callTool("answer_business_question", {
      question,
    });
    const value = structured(result, `${label} answer ${question}`);
    expectNoForbidden(value, forbidden, `${label} answer ${question}`);
    if (question === "total_revenue") {
      const rows = value.rows as Array<{ total_revenue: number }>;
      expect(rows[0]?.total_revenue, `${label} total revenue`).toBeCloseTo(
        expectedRevenue,
      );
    }
  }

  const compare = await client.callTool("compare_designs", {
    question: "top_products",
  });
  const compared = structured(compare, `${label} compare_designs`);
  expectNoForbidden(compared, forbidden, `${label} compare_designs`);
  const flat = compared.flat as { rows: unknown[] };
  const normalized = compared.normalized as { rows: unknown[] };
  if (label === "company A") {
    expect(flat.rows).toHaveLength(10);
    expect(normalized.rows).toHaveLength(10);
  } else {
    expect(flat.rows).toHaveLength(0);
    expect(normalized.rows).toHaveLength(1);
  }

  const orders = structured(
    await client.callTool("list_orders", { limit: 50 }),
    `${label} list_orders`,
  );
  expectNoForbidden(orders, forbidden, `${label} list_orders`);
  const orderRows = orders.orders as Array<{
    order_id: string;
    total: number;
  }>;
  expect(orderRows).toHaveLength(expectedCounts.orders);

  const summary = structured(
    await client.callTool("get_sales_summary", {
      groupBy: "product",
      limit: 50,
    }),
    `${label} get_sales_summary`,
  );
  expectNoForbidden(summary, forbidden, `${label} get_sales_summary`);
  expect(summary.totals).toMatchObject({
    orders: expectedCounts.order_items === 1 ? 1 : 47,
    units: expectedCounts.order_items === 1 ? 2 : 145,
  });
  expect(
    (summary.totals as { revenue: number }).revenue,
    `${label} summary revenue`,
  ).toBeCloseTo(expectedRevenue);
}

describe("through the business tools", () => {
  it("each company sees only its own rows in every sales tool", async () => {
    const clientA = await createBusinessToolClient(env, COMPANY_A);
    const clientB = await createBusinessToolClient(env, fixture.b.orgId);
    try {
      await assertToolMatrix(
        clientA,
        "company A",
        [
          fixture.b.marker,
          fixture.b.customerEmail,
          fixture.b.customerCity,
        ],
        EXPECTED_A,
        4338.53,
      );
      await assertToolMatrix(
        clientB,
        "company B",
        FORBIDDEN_A_VALUES,
        EXPECTED_B,
        fixture.b.lineTotal,
      );
    } finally {
      await clientA.close();
      await clientB.close();
    }
  }, 120_000);

  it("returns the same not-found reply for another company's id and an id that exists nowhere", async () => {
    const clientA = await createBusinessToolClient(env, COMPANY_A);
    const b = fixture.b;
    const missing = crypto.randomUUID();
    const missingEmail = `nobody-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const missingName = `NO_SUCH_PRODUCT_${crypto.randomUUID().slice(0, 8)}`;
    try {
      const otherCustomer = await clientA.callTool("create_sales_order", {
        customerEmail: b.customerEmail,
        orderDate: "2026-12-04",
        items: [{ productName: b.productName, quantity: 1 }],
      });
      const noCustomer = await clientA.callTool("create_sales_order", {
        customerEmail: missingEmail,
        orderDate: "2026-12-04",
        items: [{ productName: b.productName, quantity: 1 }],
      });
      expect(otherCustomer.isError).toBe(true);
      expect(noCustomer.isError).toBe(true);
      expect(
        replyText(otherCustomer).replaceAll(b.customerEmail, "<typed>"),
      ).toBe(replyText(noCustomer).replaceAll(missingEmail, "<typed>"));

      const otherProduct = await clientA.callTool("create_sales_order", {
        customerEmail: fixture.aCustomerEmail,
        orderDate: "2026-12-04",
        items: [{ productName: b.productName, quantity: 1 }],
      });
      const noProduct = await clientA.callTool("create_sales_order", {
        customerEmail: fixture.aCustomerEmail,
        orderDate: "2026-12-04",
        items: [{ productName: missingName, quantity: 1 }],
      });
      expect(otherProduct.isError).toBe(true);
      expect(noProduct.isError).toBe(true);
      expect(
        replyText(otherProduct).replaceAll(b.productName, "<typed>"),
      ).toBe(replyText(noProduct).replaceAll(missingName, "<typed>"));

      const otherCustomerId = await clientA.callTool("create_order", {
        customer_id: b.customerId,
        items: [{ product_id: b.productId, quantity: 1 }],
      });
      const noCustomerId = await clientA.callTool("create_order", {
        customer_id: missing,
        items: [{ product_id: b.productId, quantity: 1 }],
      });
      expect(otherCustomerId.isError).toBe(true);
      expect(noCustomerId.isError).toBe(true);
      expect(
        replyText(otherCustomerId).replaceAll(b.customerId, "<typed>"),
      ).toBe(replyText(noCustomerId).replaceAll(missing, "<typed>"));

      const otherProductId = await clientA.callTool("create_order", {
        customer_id: fixture.aCustomerId,
        items: [{ product_id: b.productId, quantity: 1 }],
      });
      const noProductId = await clientA.callTool("create_order", {
        customer_id: fixture.aCustomerId,
        items: [{ product_id: missing, quantity: 1 }],
      });
      expect(otherProductId.isError).toBe(true);
      expect(noProductId.isError).toBe(true);
      expect(
        replyText(otherProductId).replaceAll(b.productId, "<typed>"),
      ).toBe(replyText(noProductId).replaceAll(missing, "<typed>"));
    } finally {
      await clientA.close();
    }
  }, 60_000);
});

describe("create_order", () => {
  it("writes the order and its lines in one transaction, copies the product price, and rejects duplicate lines", async () => {
    const b = fixture.b;
    const clientB = await createBusinessToolClient(env, b.orgId);
    try {
      const created = structured(
        await clientB.callTool("create_order", {
          customer_id: b.customerId,
          items: [{ product_id: b.productId, quantity: 3 }],
        }),
        "create_order first",
      );
      expect(created.order_id).toMatch(/^ORD-/u);
      expect(created.order_date).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
      expect(created.customer_id).toBe(b.customerId);
      expect(created.total).toBeCloseTo(233.31);
      expect(created.items).toEqual([
        {
          product_id: b.productId,
          unit_price: 77.77,
          quantity: 3,
          line_total: 233.31,
        },
      ]);
      const firstOrderId = created.order_id as string;

      const owner = await connectOwner();
      try {
        const copied = await owner.query<{
          quantity: number;
          unit_price: number;
          line_total: number;
        }>(
          `SELECT quantity, unit_price::float8 AS unit_price,
                  line_total::float8 AS line_total
             FROM order_items
            WHERE org_id = $1 AND order_id = $2`,
          [b.orgId, firstOrderId],
        );
        expect(copied.rows).toEqual([
          { quantity: 3, unit_price: 77.77, line_total: 233.31 },
        ]);
        expect(
          (
            await owner.query<{ unit_price: number }>(
              `SELECT unit_price::float8 AS unit_price
                 FROM products WHERE org_id = $1 AND product_id = $2`,
              [b.orgId, b.productId],
            )
          ).rows[0]?.unit_price,
        ).toBe(77.77);

        // A later catalog price change does not rewrite the copied sale price;
        // a new order gets the new catalog price.
        await owner.query(
          `UPDATE products SET unit_price = 99.99
            WHERE org_id = $1 AND product_id = $2`,
          [b.orgId, b.productId],
        );
        const second = structured(
          await clientB.callTool("create_order", {
            customer_id: b.customerId,
            items: [{ product_id: b.productId, quantity: 1 }],
          }),
          "create_order second",
        );
        expect(second.total).toBeCloseTo(99.99);
        expect(second.items).toEqual([
          {
            product_id: b.productId,
            unit_price: 99.99,
            quantity: 1,
            line_total: 99.99,
          },
        ]);
        const preserved = await owner.query<{ unit_price: number }>(
          `SELECT unit_price::float8 AS unit_price
             FROM order_items WHERE org_id = $1 AND order_id = $2`,
          [b.orgId, firstOrderId],
        );
        expect(preserved.rows[0]?.unit_price).toBe(77.77);

        const duplicate = await clientB.callTool("create_order", {
          customer_id: b.customerId,
          items: [
            { product_id: b.productId, quantity: 1 },
            { product_id: b.productId, quantity: 2 },
          ],
        });
        expect(duplicate.isError).toBe(true);
        expect(replyText(duplicate)).toContain("more than once");
        const count = await owner.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM orders WHERE org_id = $1",
          [b.orgId],
        );
        expect(count.rows[0]?.n, "duplicate validation wrote no order").toBe(4);
      } finally {
        await owner.end().catch(() => {});
      }
    } finally {
      await clientB.close();
    }
  }, 60_000);
});
