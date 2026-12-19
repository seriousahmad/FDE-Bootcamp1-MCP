import { env } from "cloudflare:test";
import { Client } from "pg";

/** The seeded demo company with 47 orders, 55 line items, etc. */
export const COMPANY_A = "demo-company";

export const NORMALIZED_TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
] as const;
export type NormalizedTable = (typeof NORMALIZED_TABLES)[number];

export const ALL_TENANT_TABLES = [
  ...NORMALIZED_TABLES,
  "staging.flat_sales",
  "staging.sales_1nf",
] as const;
export type TenantTable = (typeof ALL_TENANT_TABLES)[number];

/**
 * The owner connection string from `.dev.vars`. Tests use it for fixture setup
 * and teardown and for the query check (deliberately bypassing RLS).
 */
export function ownerConnectionString(): string {
  const value = (env as unknown as Record<string, string | undefined>)
    .NEON_OWNER_DATABASE_URL;
  if (!value) {
    throw new Error(
      "NEON_OWNER_DATABASE_URL must be set for tenant isolation tests.",
    );
  }
  return value;
}

/** An Env whose business connection is the BYPASSRLS owner role. */
export function ownerBusinessEnv(): Env {
  return { NEON_DATABASE_URL: ownerConnectionString() } as unknown as Env;
}

export async function connect(connectionString: string): Promise<Client> {
  const client = new Client({ connectionString });
  client.on("error", () => {});
  await client.connect();
  return client;
}

export async function connectOwner(): Promise<Client> {
  return connect(ownerConnectionString());
}

export async function connectConnector(): Promise<Client> {
  return connect(env.NEON_DATABASE_URL ?? env.HYPERDRIVE.connectionString);
}

export interface SyntheticCompanyB {
  orgId: string;
  marker: string;
  categoryId: string;
  customerId: string;
  productId: string;
  productName: string;
  customerName: string;
  customerEmail: string;
  customerCity: string;
  categoryName: string;
  orderId: string;
  emptyOrderId: string;
  unitPrice: number;
  quantity: number;
  lineTotal: number;
}

export interface TenantFixture {
  aCustomerId: string;
  aCustomerEmail: string;
  b: SyntheticCompanyB;
  cleanup(): Promise<void>;
}

/**
 * Creates a tiny, uniquely marked second company (B) directly as the owner, so
 * tests can tell A's rows from B's by value. A is the seeded demo company.
 */
export async function createTenantFixture(): Promise<TenantFixture> {
  const short = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
  const marker = `TENANT_B_${short.toUpperCase()}`;
  const orgId = `matrix-b-${short}`;
  const categoryId = crypto.randomUUID();
  const customerId = crypto.randomUUID();
  const productId = crypto.randomUUID();
  const categoryName = `${marker} Category`;
  const productName = `${marker} Product`;
  const customerName = `${marker} Customer`;
  const customerEmail = `tenant-b-${short}@example.com`;
  const customerCity = `B City ${short}`;
  const orderId = `ORD-B-${short}`;
  const emptyOrderId = `ORD-B-EMPTY-${short}`;
  const unitPrice = 77.77;
  const quantity = 2;
  const lineTotal = unitPrice * quantity;

  const owner = await connectOwner();
  try {
    const demoCustomer = await owner.query<{
      customer_id: string;
      email: string;
    }>(
      `SELECT customer_id::text AS customer_id, email
         FROM customers
        WHERE org_id = $1
        ORDER BY customer_id
        LIMIT 1`,
      [COMPANY_A],
    );
    if (demoCustomer.rows.length === 0) {
      throw new Error(
        "The demo company has no customers; run `npm run db:migrate` first.",
      );
    }

    await owner.query(
      `INSERT INTO categories (org_id, category_id, name)
       VALUES ($1, $2, $3)`,
      [orgId, categoryId, categoryName],
    );
    await owner.query(
      `INSERT INTO customers (org_id, customer_id, name, email, city)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, customerId, customerName, customerEmail, customerCity],
    );
    await owner.query(
      `INSERT INTO products (org_id, product_id, name, unit_price, category_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, productId, productName, unitPrice.toFixed(2), categoryId],
    );
    // The real order plus an empty order used by the cross-tenant write test.
    await owner.query(
      `INSERT INTO orders (org_id, order_id, order_date, customer_id)
       VALUES ($1, $2, DATE '2025-11-05', $3),
              ($1, $4, DATE '2025-11-06', $3)`,
      [orgId, orderId, customerId, emptyOrderId],
    );
    await owner.query(
      `INSERT INTO order_items
         (org_id, order_id, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, orderId, productId, quantity, unitPrice.toFixed(2)],
    );

    return {
      aCustomerId: demoCustomer.rows[0]!.customer_id,
      aCustomerEmail: demoCustomer.rows[0]!.email,
      b: {
        orgId,
        marker,
        categoryId,
        customerId,
        productId,
        productName,
        customerName,
        customerEmail,
        customerCity,
        categoryName,
        orderId,
        emptyOrderId,
        unitPrice,
        quantity,
        lineTotal,
      },
      async cleanup() {
        const cleanupClient = await connectOwner();
        try {
          await cleanupClient.query("DELETE FROM order_items WHERE org_id = $1", [
            orgId,
          ]);
          await cleanupClient.query("DELETE FROM orders WHERE org_id = $1", [
            orgId,
          ]);
          await cleanupClient.query("DELETE FROM products WHERE org_id = $1", [
            orgId,
          ]);
          await cleanupClient.query("DELETE FROM customers WHERE org_id = $1", [
            orgId,
          ]);
          await cleanupClient.query("DELETE FROM categories WHERE org_id = $1", [
            orgId,
          ]);
        } finally {
          await cleanupClient.end().catch(() => {});
        }
      },
    };
  } finally {
    await owner.end().catch(() => {});
  }
}

/** Runs `fn` inside a transaction with `app.tenant_id` set locally. */
export async function withTenant<T>(
  client: Client,
  organizationId: string,
  fn: () => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      organizationId,
    ]);
    const result = await fn();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/** A Postgres text literal for test-controlled constants in multi-statement SQL. */
export function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function replyText(result: {
  content?: Array<{ type: string; text?: string }>;
}): string {
  return (result.content ?? []).map((part) => part.text ?? "").join("\n");
}
