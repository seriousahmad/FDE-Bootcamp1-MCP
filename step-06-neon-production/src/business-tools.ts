import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { RequestContext } from "./access";
import { forTenant, logToolFailure } from "./db";

/**
 * Sales tools over the Neon sales database, scoped to the signed-in user's
 * company.
 *
 * Two hard rules shape this module:
 *   1. The model never supplies SQL. Named questions are a closed enum in
 *      `QUESTIONS`, table names for describe_schema come from a closed enum,
 *      and list/order filters travel as bind parameters. The only value that
 *      chooses the tenant is the org_id from the verified access token.
 *   2. Reads are SELECT / information_schema / pg_catalog only. The one write
 *      (`create_sales_order`) runs in a single transaction. Schema changes
 *      belong in the migration and seed scripts, outside the Worker.
 */

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const BUSINESS_TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
] as const;
type BusinessTable = (typeof BUSINESS_TABLES)[number];

const BUSINESS_QUESTIONS = [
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
] as const;
type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

interface Question {
  /** Human summary of what the question asks, echoed in the tool output. */
  asks: string;
  /** Query against staging.flat_sales, scoped to the caller's org by $1. */
  flatSql: string;
  /** Query against the normalized tables. $1 is always the caller's org_id. */
  normSql: string;
}

const QUESTIONS: Record<BusinessQuestion, Question> = {
  total_revenue: {
    asks: "Total revenue and number of order lines",
    flatSql: `SELECT COALESCE(SUM(line_total), 0)::float8 AS total_revenue,
                     COUNT(*)::int AS order_lines
                FROM staging.flat_sales
               WHERE org_id = $1`,
    normSql: `SELECT COALESCE(SUM(line_total), 0)::float8 AS total_revenue,
                     COUNT(*)::int AS order_lines
                FROM order_items
               WHERE org_id = $1`,
  },
  monthly_revenue: {
    asks: "Revenue and order count per month",
    flatSql: `SELECT to_char(order_date, 'YYYY-MM') AS month,
                     COALESCE(SUM(line_total), 0)::float8 AS revenue,
                     COUNT(DISTINCT order_id)::int AS orders
                FROM staging.flat_sales
               WHERE org_id = $1
               GROUP BY 1
               ORDER BY 1`,
    normSql: `SELECT to_char(o.order_date, 'YYYY-MM') AS month,
                     COALESCE(SUM(oi.line_total), 0)::float8 AS revenue,
                     COUNT(DISTINCT o.order_id)::int AS orders
                FROM order_items oi
                JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
               WHERE oi.org_id = $1
               GROUP BY 1
               ORDER BY 1`,
  },
  top_products: {
    asks: "Every product ranked by revenue, with units sold",
    flatSql: `SELECT p.name AS product,
                     SUM(f.quantity * p.price::numeric)::float8 AS revenue,
                     SUM(f.quantity)::int AS units
                FROM staging.flat_sales f
                CROSS JOIN LATERAL unnest(
                  string_to_array(f.product_name, ', '),
                  string_to_array(f.product_price, ', ')
                ) AS p(name, price)
               WHERE f.org_id = $1
               GROUP BY p.name
               ORDER BY revenue DESC, p.name`,
    normSql: `SELECT p.name AS product,
                     SUM(oi.line_total)::float8 AS revenue,
                     SUM(oi.quantity)::int AS units
                FROM order_items oi
                JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
               WHERE oi.org_id = $1
               GROUP BY p.name
               ORDER BY revenue DESC, p.name`,
  },
  top_customers: {
    asks: "Top 5 customers by revenue, with their order count",
    flatSql: `SELECT customer_name AS customer,
                     SUM(line_total)::float8 AS revenue,
                     COUNT(DISTINCT order_id)::int AS orders
                FROM staging.flat_sales
               WHERE org_id = $1
               GROUP BY customer_name
               ORDER BY revenue DESC, customer_name
               LIMIT 5`,
    normSql: `SELECT c.name AS customer,
                     SUM(oi.line_total)::float8 AS revenue,
                     COUNT(DISTINCT o.order_id)::int AS orders
                FROM order_items oi
                JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
                JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
               WHERE oi.org_id = $1
               GROUP BY c.name
               ORDER BY revenue DESC, c.name
               LIMIT 5`,
  },
  revenue_by_category: {
    asks: "Revenue per product category",
    flatSql: `SELECT p.category AS category,
                     SUM(f.quantity * p.price::numeric)::float8 AS revenue
                FROM staging.flat_sales f
                CROSS JOIN LATERAL unnest(
                  string_to_array(f.product_category, ', '),
                  string_to_array(f.product_price, ', ')
                ) AS p(category, price)
               WHERE f.org_id = $1
               GROUP BY p.category
               ORDER BY revenue DESC, p.category`,
    normSql: `SELECT cat.name AS category,
                     SUM(oi.line_total)::float8 AS revenue
                FROM order_items oi
                JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
                JOIN categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
               WHERE oi.org_id = $1
               GROUP BY cat.name
               ORDER BY revenue DESC, cat.name`,
  },
  average_order_value: {
    asks: "Average, smallest and largest order value",
    flatSql: `SELECT COALESCE(AVG(order_total), 0)::float8 AS average_order_value,
                     COALESCE(MIN(order_total), 0)::float8 AS smallest_order,
                     COALESCE(MAX(order_total), 0)::float8 AS largest_order,
                     COUNT(*)::int AS orders
                FROM (
                   SELECT order_id, SUM(line_total) AS order_total
                     FROM staging.flat_sales
                    WHERE org_id = $1
                    GROUP BY order_id
                ) AS t`,
    normSql: `SELECT COALESCE(AVG(order_total), 0)::float8 AS average_order_value,
                     COALESCE(MIN(order_total), 0)::float8 AS smallest_order,
                     COALESCE(MAX(order_total), 0)::float8 AS largest_order,
                     COUNT(*)::int AS orders
                FROM (
                  SELECT oi.order_id, SUM(oi.line_total) AS order_total
                    FROM order_items oi
                   WHERE oi.org_id = $1
                   GROUP BY oi.order_id
                ) AS t`,
  },
  orders_per_customer: {
    asks: "How many orders each customer has placed",
    flatSql: `SELECT customer_name AS customer,
                     COUNT(DISTINCT order_id)::int AS orders
                FROM staging.flat_sales
               WHERE org_id = $1
               GROUP BY customer_name
               ORDER BY orders DESC, customer_name`,
    normSql: `SELECT c.name AS customer,
                     COUNT(o.order_id)::int AS orders
                FROM orders o
                JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
               WHERE o.org_id = $1
               GROUP BY c.name
               ORDER BY orders DESC, c.name`,
  },
  units_by_product: {
    asks: "Total units sold per product",
    flatSql: `SELECT p.name AS product,
                     SUM(f.quantity)::int AS units
                FROM staging.flat_sales f
                CROSS JOIN LATERAL unnest(
                  string_to_array(f.product_name, ', ')
                ) AS p(name)
               WHERE f.org_id = $1
               GROUP BY p.name
               ORDER BY units DESC, p.name`,
    normSql: `SELECT p.name AS product,
                     SUM(oi.quantity)::int AS units
                FROM order_items oi
                JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
               WHERE oi.org_id = $1
               GROUP BY p.name
               ORDER BY units DESC, p.name`,
  },
  orders_per_month: {
    asks: "How many orders were placed each month",
    flatSql: `SELECT to_char(order_date, 'YYYY-MM') AS month,
                     COUNT(DISTINCT order_id)::int AS orders
                FROM staging.flat_sales
               WHERE org_id = $1
               GROUP BY 1
               ORDER BY 1`,
    normSql: `SELECT to_char(order_date, 'YYYY-MM') AS month,
                     COUNT(*)::int AS orders
                FROM orders
               WHERE org_id = $1
               GROUP BY 1
               ORDER BY 1`,
  },
  revenue_by_city: {
    asks: "Revenue per customer city",
    flatSql: `SELECT customer_city AS city,
                     SUM(line_total)::float8 AS revenue
                FROM staging.flat_sales
               WHERE org_id = $1
               GROUP BY customer_city
               ORDER BY revenue DESC, customer_city`,
    normSql: `SELECT c.city AS city,
                     SUM(oi.line_total)::float8 AS revenue
                FROM order_items oi
                JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
                JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
               WHERE oi.org_id = $1
               GROUP BY c.city
               ORDER BY revenue DESC, c.city`,
  },
};

const DELETE_ACTIONS: Record<string, string> = {
  a: "NO ACTION",
  r: "RESTRICT",
  c: "CASCADE",
  n: "SET NULL",
  d: "SET DEFAULT",
};

const ANOMALY_PROBES_SQL = `WITH flat AS (
  SELECT * FROM staging.flat_sales WHERE org_id = $1
)
SELECT
  (SELECT count(*) FROM flat)::int AS flat_rows,
  (SELECT count(*) FROM flat
    WHERE position(',' in product_name) > 0)::int AS multi_product_cells,
  (SELECT count(*) FROM flat
    WHERE position(',' in product_price) > 0)::int AS multi_price_cells,
  (SELECT count(*) FROM flat
    WHERE product_price ~ '^[0-9]+(\\.[0-9]+)?$'
      AND line_total <> quantity * product_price::numeric)::int AS price_mismatch_lines,
  (SELECT count(*) FROM (
     SELECT customer_email FROM flat
      GROUP BY customer_email HAVING count(DISTINCT customer_city) > 1
   ) AS conflicts)::int AS conflicting_customer_cities,
  (SELECT count(*) FROM (
     SELECT customer_email FROM flat
      GROUP BY customer_email HAVING count(DISTINCT customer_name) > 1
   ) AS conflicts)::int AS conflicting_customer_names,
  (SELECT count(*) FROM (
     SELECT order_id, line_no FROM flat
      GROUP BY order_id, line_no HAVING count(*) > 1
   ) AS dups)::int AS duplicate_line_keys`;

interface FlatProbes {
  flat_rows: number;
  multi_product_cells: number;
  multi_price_cells: number;
  price_mismatch_lines: number;
  conflicting_customer_cities: number;
  conflicting_customer_names: number;
  duplicate_line_keys: number;
}

const NO_PROBES: FlatProbes = {
  flat_rows: 0,
  multi_product_cells: 0,
  multi_price_cells: 0,
  price_mismatch_lines: 0,
  conflicting_customer_cities: 0,
  conflicting_customer_names: 0,
  duplicate_line_keys: 0,
};

export const describeSchemaInput = z.strictObject({
  table: z
    .enum(BUSINESS_TABLES)
    .optional()
    .describe(
      "Limit the answer to a single table. Omit to describe every business table.",
    ),
});

export const describeSchemaOutput = z.object({
  tables: z.array(
    z.object({
      name: z.string(),
      row_count: z
        .number()
        .int()
        .describe("Rows in this table for the signed-in user's company."),
      columns: z.array(
        z.object({
          name: z.string(),
          type: z.string(),
          nullable: z.boolean(),
          default: z.string().nullable(),
        }),
      ),
      primary_key: z.array(z.string()),
      foreign_keys: z.array(
        z.object({
          column: z.string(),
          references: z.string(),
          on_delete: z.string(),
        }),
      ),
      unique_keys: z.array(z.array(z.string())),
    }),
  ),
});

export const questionInput = z.strictObject({
  question: z
    .enum(BUSINESS_QUESTIONS)
    .describe(
      "Which named question to run. SQL is never accepted; pick one of the ten names.",
    ),
});

export const answerBusinessQuestionOutput = z.object({
  question: z.string(),
  asks: z.string(),
  organization_id: z.string(),
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), z.unknown())),
  row_count: z.number().int(),
});

export const compareDesignsOutput = z.object({
  question: z.string(),
  asks: z.string(),
  organization_id: z.string(),
  flat: z.object({
    table: z.string(),
    columns: z.array(z.string()),
    rows: z.array(z.record(z.string(), z.unknown())),
  }),
  normalized: z.object({
    columns: z.array(z.string()),
    rows: z.array(z.record(z.string(), z.unknown())),
  }),
  differences: z.array(z.string()),
  anomalies: z.array(z.string()),
});

export const createSalesOrderInput = z.strictObject({
  customerEmail: z
    .string()
    .email()
    .max(200)
    .describe(
      'Email of an existing customer in the signed-in user\'s company. Example: "ali@karachifoods.example".',
    ),
  orderDate: z.iso
    .date()
    .describe("Order date as an ISO date (YYYY-MM-DD). Example: \"2026-12-04\"."),
  items: z
    .array(
      z.strictObject({
        productName: z
          .string()
          .min(1)
          .max(200)
          .describe('Exact product name from the catalog. Example: "Notebook (A5)".'),
        quantity: z
          .number()
          .int()
          .min(1)
          .max(100_000)
          .describe("Units ordered (1-100000)."),
      }),
    )
    .min(1)
    .max(50)
    .describe("One or more line items. Each product is priced at its current catalog price."),
});

export const createSalesOrderOutput = z.object({
  organization_id: z.string(),
  order_id: z.string(),
  order_date: z.string(),
  customer: z.object({
    name: z.string(),
    email: z.string(),
  }),
  items: z.array(
    z.object({
      product: z.string(),
      quantity: z.number().int(),
      unit_price: z.number(),
      line_total: z.number(),
    }),
  ),
  total: z.number(),
});

export const createOrderInput = z.strictObject({
  customer_id: z.uuid().describe(
    'UUID of an existing customer in the signed-in user\'s company. Example: "6f1c1a7e-2b8d-4f4f-9e6a-1d2c3b4a5e6f".',
  ),
  items: z
    .array(
      z.strictObject({
        product_id: z.uuid().describe(
          'UUID of an existing product in the signed-in user\'s catalog. Example: "2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d".',
        ),
        quantity: z
          .number()
          .int()
          .min(1)
          .max(100_000)
          .describe("Units ordered (1-100000)."),
      }),
    )
    .min(1)
    .max(50)
    .describe(
      "One or more line items, each product listed once. Each line is priced at the product's current catalog price.",
    ),
});

export const createOrderOutput = z.object({
  order_id: z.string(),
  order_date: z.string(),
  customer_id: z.string(),
  total: z.number(),
  items: z.array(
    z.object({
      product_id: z.string(),
      unit_price: z.number(),
      quantity: z.number().int(),
      line_total: z.number(),
    }),
  ),
});

export const listOrdersInput = z.strictObject({
  dateFrom: z.iso
    .date()
    .optional()
    .describe("Earliest order date, inclusive (YYYY-MM-DD). Omit for no lower bound."),
  dateTo: z.iso
    .date()
    .optional()
    .describe("Latest order date, inclusive (YYYY-MM-DD). Omit for no upper bound."),
  customer: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      "Case-insensitive substring of the customer's name or email. Omit to include every customer.",
    ),
  product: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      "Case-insensitive substring of a product name. Returns orders that contain at least one matching line item.",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10)
    .describe("Orders per page (1-50, default 10). Keep the page small for context."),
  cursor: z
    .string()
    .min(1)
    .max(500)
    .optional()
    .describe(
      "Opaque next_cursor from a previous list_orders response. Omit it for the first page.",
    ),
});

export const listOrdersOutput = z.object({
  organization_id: z.string(),
  orders: z.array(
    z.object({
      order_id: z.string(),
      order_date: z.string(),
      customer: z.object({
        name: z.string(),
        email: z.string(),
        city: z.string(),
      }),
      item_count: z.number().int(),
      total: z.number(),
    }),
  ),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
});

export const getSalesSummaryInput = z.strictObject({
  groupBy: z
    .enum(["month", "product", "customer"])
    .describe("Bucket the totals by calendar month, product name, or customer name."),
  dateFrom: z.iso
    .date()
    .optional()
    .describe("Earliest order date, inclusive (YYYY-MM-DD). Omit for no lower bound."),
  dateTo: z.iso
    .date()
    .optional()
    .describe("Latest order date, inclusive (YYYY-MM-DD). Omit for no upper bound."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10)
    .describe(
      "Maximum product or customer rows (1-50, default 10). Ignored for groupBy=month, which returns every month in range.",
    ),
});

export const getSalesSummaryOutput = z.object({
  organization_id: z.string(),
  group_by: z.enum(["month", "product", "customer"]),
  date_from: z.string().nullable(),
  date_to: z.string().nullable(),
  totals: z.object({
    revenue: z.number(),
    orders: z.number().int(),
    units: z.number().int(),
  }),
  rows: z.array(z.record(z.string(), z.unknown())),
  row_count: z.number().int(),
});

type ListOrdersArguments = z.input<typeof listOrdersInput>;
type SalesSummaryArguments = z.input<typeof getSalesSummaryInput>;

export type ListOrdersResult = z.infer<typeof listOrdersOutput>;
export type SalesSummaryResult = z.infer<typeof getSalesSummaryOutput>;

/** Thrown for caller-fixable problems so the tool returns a friendly message. */
class ToolInputError extends Error {}

type Row = Record<string, unknown>;

function errorResult(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

function sameValue(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") {
    return Math.abs(a - b) < 0.005;
  }
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a ?? null) === (b ?? null);
  }
  return String(a) === String(b);
}

function cellText(value: unknown): string {
  return value === null || value === undefined ? "null" : String(value);
}

function diffResults(flatRows: Row[], normalizedRows: Row[]): string[] {
  if (flatRows.length === 0 && normalizedRows.length === 0) {
    return ["Both designs returned no rows."];
  }

  const columns = [
    ...new Set([...flatRows, ...normalizedRows].flatMap((row) => Object.keys(row))),
  ];
  const differences: string[] = [];

  if (flatRows.length <= 1 && normalizedRows.length <= 1) {
    const flat = flatRows[0];
    const normalized = normalizedRows[0];
    if (flat === undefined || normalized === undefined) {
      return [
        flat === undefined
          ? "Only the normalized design returned a row."
          : "Only the flat design returned a row.",
      ];
    }
    for (const column of columns) {
      if (!sameValue(flat[column], normalized[column])) {
        differences.push(
          `${column}: flat=${cellText(flat[column])} vs normalized=${cellText(normalized[column])}`,
        );
      }
    }
    if (differences.length === 0) {
      differences.push("Both designs returned identical values.");
    }
    return differences;
  }

  const keyOf = (row: Row) => cellText(row[columns[0]]);
  const flatByKey = new Map(flatRows.map((row) => [keyOf(row), row]));
  const normalizedByKey = new Map(normalizedRows.map((row) => [keyOf(row), row]));
  const keys = [...new Set([...flatByKey.keys(), ...normalizedByKey.keys()])].sort();

  for (const key of keys) {
    const flat = flatByKey.get(key);
    const normalized = normalizedByKey.get(key);
    if (flat === undefined) {
      differences.push(`only in normalized: ${key}`);
      continue;
    }
    if (normalized === undefined) {
      differences.push(`only in flat: ${key}`);
      continue;
    }
    for (const column of columns) {
      if (!sameValue(flat[column], normalized[column])) {
        differences.push(
          `${key} — ${column}: flat=${cellText(flat[column])} vs normalized=${cellText(normalized[column])}`,
        );
      }
    }
  }

  if (differences.length === 0) {
    differences.push(`Both designs returned identical rows (${flatRows.length}).`);
  }
  return differences;
}

function rowsToText(columns: string[], rows: Row[]): string {
  if (rows.length === 0) return "No rows.";
  const shown = rows.slice(0, 30);
  const lines = [
    columns.join(" | "),
    ...shown.map((row) => columns.map((column) => cellText(row[column])).join(" | ")),
  ];
  if (rows.length > shown.length) {
    lines.push(`... ${rows.length - shown.length} more row(s).`);
  }
  return lines.join("\n");
}

interface OrderRow {
  order_id: string;
  order_date: string;
  customer_name: string;
  customer_email: string;
  customer_city: string;
  item_count: number;
  total: number;
}

interface TotalsRow {
  revenue: number;
  orders: number;
  units: number;
}

/** Add a value to the bind list and return its 1-based placeholder index. */
function nextParam(params: unknown[], value: unknown): number {
  params.push(value);
  return params.length;
}

/**
 * Append inclusive order-date bounds. `o` must be the orders alias in the
 * calling query. Values are bound, never interpolated.
 */
function appendOrderDateRange(
  where: string[],
  params: unknown[],
  from: string | null,
  to: string | null,
): void {
  if (from !== null) {
    where.push(`o.order_date >= $${nextParam(params, from)}::date`);
  }
  if (to !== null) {
    where.push(`o.order_date <= $${nextParam(params, to)}::date`);
  }
}

function resolveDateRange(input: {
  dateFrom?: string;
  dateTo?: string;
}): { from: string | null; to: string | null } {
  const from = input.dateFrom ?? null;
  const to = input.dateTo ?? null;
  if (from !== null && to !== null && from > to) {
    throw new ToolInputError("`dateFrom` must be on or before `dateTo`.");
  }
  return { from, to };
}

/** Opaque keyset cursor: base64url(JSON {d: order_date, i: order_id}). */
function encodeCursor(orderDate: string, orderId: string): string {
  const bytes = new TextEncoder().encode(
    JSON.stringify({ d: orderDate, i: orderId }),
  );
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

function decodeCursor(cursor: string): { orderDate: string; orderId: string } {
  try {
    const normalized = cursor.replace(/-/gu, "+").replace(/_/gu, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (character) =>
      character.charCodeAt(0),
    );
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof (parsed as { d?: unknown }).d !== "string" ||
      typeof (parsed as { i?: unknown }).i !== "string"
    ) {
      throw new Error("cursor shape");
    }
    const orderDate = (parsed as { d: string }).d;
    const orderId = (parsed as { i: string }).i;
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(orderDate) || orderId.length === 0) {
      throw new Error("cursor value");
    }
    return { orderDate, orderId };
  } catch {
    throw new ToolInputError(
      "Invalid cursor. Omit `cursor` for the first page, or pass the `next_cursor` from a previous list_orders response.",
    );
  }
}

/**
 * One page of orders, newest first, scoped to `organizationId` by RLS plus the
 * explicit org predicate. Keyset pagination uses (order_date, order_id) so the
 * page stays stable even when orders share a date.
 */
export async function fetchOrdersPage(
  env: Env,
  organizationId: string,
  input: ListOrdersArguments,
): Promise<ListOrdersResult> {
  const { from, to } = resolveDateRange(input);
  const limit = input.limit ?? 10;
  const params: unknown[] = [organizationId];
  const where: string[] = ["o.org_id = $1"];
  appendOrderDateRange(where, params, from, to);

  if (input.customer !== undefined) {
    const pattern = `%${input.customer}%`;
    const index = nextParam(params, pattern);
    where.push(`(c.name ILIKE $${index} OR c.email ILIKE $${index})`);
  }

  if (input.product !== undefined) {
    const pattern = `%${input.product}%`;
    const index = nextParam(params, pattern);
    where.push(`EXISTS (
      SELECT 1
        FROM order_items x
        JOIN products xp ON xp.org_id = x.org_id AND xp.product_id = x.product_id
       WHERE x.org_id = o.org_id AND x.order_id = o.order_id
         AND xp.name ILIKE $${index}
    )`);
  }

  if (input.cursor !== undefined) {
    const { orderDate, orderId } = decodeCursor(input.cursor);
    const dateIndex = nextParam(params, orderDate);
    const idIndex = nextParam(params, orderId);
    where.push(
      `(o.order_date, o.order_id) < ($${dateIndex}::date, $${idIndex}::text)`,
    );
  }

  // Fetch one extra row to learn whether another page exists without a count.
  const limitIndex = nextParam(params, limit + 1);
  const result = await forTenant(env, { organizationId }, (client) =>
    client.query<OrderRow>(
      `SELECT o.order_id,
              to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
              c.name  AS customer_name,
              c.email AS customer_email,
              c.city  AS customer_city,
              COUNT(oi.product_id)::int AS item_count,
              COALESCE(SUM(oi.line_total), 0)::float8 AS total
         FROM orders o
         JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
         LEFT JOIN order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE ${where.join("\n          AND ")}
        GROUP BY o.order_id, o.order_date, c.name, c.email, c.city
        ORDER BY o.order_date DESC, o.order_id DESC
        LIMIT $${limitIndex}`,
      params,
    ),
  );

  const hasMore = result.rows.length > limit;
  const page = hasMore ? result.rows.slice(0, limit) : result.rows;
  const last = page[page.length - 1];

  return {
    organization_id: organizationId,
    orders: page.map((row) => ({
      order_id: row.order_id,
      order_date: row.order_date,
      customer: {
        name: row.customer_name,
        email: row.customer_email,
        city: row.customer_city,
      },
      item_count: row.item_count,
      total: Number(row.total),
    })),
    has_more: hasMore,
    next_cursor:
      hasMore && last !== undefined
        ? encodeCursor(last.order_date, last.order_id)
        : null,
  };
}

/**
 * Totals plus a grouped breakdown, reusing the aggregation shapes behind
 * `answer_business_question` (monthly_revenue, top_products, top_customers) and
 * adding an optional date range. `totals` always covers the whole filtered
 * set; `rows` is capped only for product/customer.
 */
export async function fetchSalesSummary(
  env: Env,
  organizationId: string,
  input: SalesSummaryArguments,
): Promise<SalesSummaryResult> {
  const { from, to } = resolveDateRange(input);
  const limit = input.limit ?? 10;
  const baseParams: unknown[] = [organizationId];
  const where: string[] = ["oi.org_id = $1"];
  appendOrderDateRange(where, baseParams, from, to);
  const whereSql = where.join("\n          AND ");

  return forTenant(env, { organizationId }, async (client) => {
    const totalsResult = await client.query<TotalsRow>(
      `SELECT COALESCE(SUM(oi.line_total), 0)::float8 AS revenue,
              COUNT(DISTINCT o.order_id)::int AS orders,
              COALESCE(SUM(oi.quantity), 0)::int AS units
         FROM order_items oi
         JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
        WHERE ${whereSql}`,
      baseParams,
    );
    const totals = totalsResult.rows[0] ?? { revenue: 0, orders: 0, units: 0 };

    const params = [...baseParams];
    let sql: string;
    if (input.groupBy === "month") {
      sql = `SELECT to_char(o.order_date, 'YYYY-MM') AS month,
                    COALESCE(SUM(oi.line_total), 0)::float8 AS revenue,
                    COUNT(DISTINCT o.order_id)::int AS orders,
                    COALESCE(SUM(oi.quantity), 0)::int AS units
               FROM order_items oi
               JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
              WHERE ${whereSql}
              GROUP BY 1
              ORDER BY 1`;
    } else if (input.groupBy === "product") {
      const limitIndex = nextParam(params, limit);
      sql = `SELECT p.name AS product,
                    COALESCE(SUM(oi.line_total), 0)::float8 AS revenue,
                    COUNT(DISTINCT o.order_id)::int AS orders,
                    COALESCE(SUM(oi.quantity), 0)::int AS units
               FROM order_items oi
               JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
               JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
              WHERE ${whereSql}
              GROUP BY p.name
              ORDER BY revenue DESC, p.name
              LIMIT $${limitIndex}`;
    } else {
      const limitIndex = nextParam(params, limit);
      sql = `SELECT c.name AS customer,
                    COALESCE(SUM(oi.line_total), 0)::float8 AS revenue,
                    COUNT(DISTINCT o.order_id)::int AS orders,
                    COALESCE(SUM(oi.quantity), 0)::int AS units
               FROM order_items oi
               JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
               JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
              WHERE ${whereSql}
              GROUP BY c.name
              ORDER BY revenue DESC, c.name
              LIMIT $${limitIndex}`;
    }

    const rowsResult = await client.query<Row>(sql, params);
    return {
      organization_id: organizationId,
      group_by: input.groupBy,
      date_from: from,
      date_to: to,
      totals: {
        revenue: Number(totals.revenue),
        orders: Number(totals.orders),
        units: Number(totals.units),
      },
      rows: rowsResult.rows,
      row_count: rowsResult.rows.length,
    };
  });
}

function buildAnomalies(probes: FlatProbes, normalizedRowCount: number): string[] {
  const anomalies: string[] = [];
  if (normalizedRowCount === 0) {
    anomalies.push(
      probes.flat_rows === 0
        ? "The signed-in company has no rows in the flat import or the normalized tables yet. Seed the company with the db:seed script before comparing."
        : "The signed-in company has no rows in the normalized tables yet, so every flat row shows up as a difference. Seed the company with the db:seed script before comparing.",
    );
  }
  if (probes.multi_product_cells > 0) {
    anomalies.push(
      `${probes.multi_product_cells} of ${probes.flat_rows} flat rows pack several products into one comma-separated cell (a 1NF violation), which is why flat row counts differ from normalized line counts.`,
    );
  }
  if (probes.multi_price_cells > 0) {
    anomalies.push(
      `${probes.multi_price_cells} flat row(s) store several prices in the TEXT column product_price, so a single catalog price cannot be read directly.`,
    );
  }
  if (probes.price_mismatch_lines > 0) {
    anomalies.push(
      `${probes.price_mismatch_lines} flat row(s) where line_total does not equal quantity times product_price.`,
    );
  }
  if (probes.conflicting_customer_cities > 0) {
    anomalies.push(
      `${probes.conflicting_customer_cities} customer(s) appear with more than one city in flat_sales — the update anomaly: a city change has to be rewritten on every row or the rows disagree.`,
    );
  }
  if (probes.conflicting_customer_names > 0) {
    anomalies.push(
      `${probes.conflicting_customer_names} customer(s) appear with more than one name in flat_sales — the same update anomaly on the name column.`,
    );
  }
  if (probes.duplicate_line_keys > 0) {
    anomalies.push(
      `${probes.duplicate_line_keys} duplicate (order_id, line_no) pair(s) in flat_sales — the table has no primary key, so nothing prevents duplicate rows.`,
    );
  }
  if (anomalies.length === 0) {
    anomalies.push(
      "No flat-table anomalies detected: both designs agree and flat_sales shows none of the classic smells.",
    );
  }
  return anomalies;
}

/**
 * Register the three read-only sales-database tools. All three scope to
 * `context.organizationId` from the verified token; none of them accept SQL.
 */
export function registerBusinessTools(
  server: McpServer,
  env: Env,
  context: RequestContext,
): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe sales schema",
      description:
        "Describe the sales database: every business table with its columns, types, nullability, defaults, primary key, foreign keys, unique keys, and how many rows the signed-in user's company has in each. READ-ONLY and never accepts SQL — the optional table argument is a closed enum of table names, and row counts are scoped to the company in the signed-in token, not to any caller-supplied value. Use this FIRST when the rep asks what tables, columns, or keys exist, how tables relate to each other, what a primary or foreign key is, or how much data their company holds; then use answer_business_question for sales numbers. Do NOT use it to compute revenue or rankings (that is answer_business_question) and do NOT use it to compare the flat and normalized designs (that is compare_designs).",
      inputSchema: describeSchemaInput,
      outputSchema: describeSchemaOutput,
      annotations: READ_ONLY,
    },
    async ({ table }) => {
      try {
        const tables: readonly BusinessTable[] = table ? [table] : BUSINESS_TABLES;
        const result = await forTenant(env, context, async (client) => {
          const columns = await client.query<{
            table_name: string;
            column_name: string;
            data_type: string;
            is_nullable: string;
            column_default: string | null;
          }>(
            `SELECT table_name, column_name, data_type, is_nullable, column_default
               FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = ANY($1)
              ORDER BY table_name, ordinal_position`,
            [[...tables]],
          );

          const primaryKeys = await client.query<{
            table_name: string;
            column_name: string;
          }>(
            `SELECT c.conrelid::regclass::text AS table_name, a.attname AS column_name
               FROM pg_constraint c
               JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
              WHERE c.contype = 'p' AND c.connamespace = 'public'::regnamespace
              ORDER BY 1, a.attnum`,
          );

          const foreignKeys = await client.query<{
            table_name: string;
            column_name: string;
            ref_table: string;
            ref_column: string;
            delete_action: string;
          }>(
            `SELECT c.conrelid::regclass::text AS table_name,
                    a.attname AS column_name,
                    c.confrelid::regclass::text AS ref_table,
                    af.attname AS ref_column,
                    c.confdeltype AS delete_action
               FROM pg_constraint c
               CROSS JOIN LATERAL unnest(c.conkey, c.confkey)
                    WITH ORDINALITY AS k(con_attnum, conf_attnum, ord)
               JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.con_attnum
               JOIN pg_attribute af ON af.attrelid = c.confrelid AND af.attnum = k.conf_attnum
              WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace
              ORDER BY 1, 3, 2`,
          );

          const uniqueKeys = await client.query<{
            table_name: string;
            columns: string[];
          }>(
            `SELECT c.conrelid::regclass::text AS table_name,
                    array_agg(a.attname::text ORDER BY k.ord) AS columns
               FROM pg_constraint c
               CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
              WHERE c.contype = 'u' AND c.connamespace = 'public'::regnamespace
              GROUP BY c.conrelid
              ORDER BY 1`,
          );

          // Table names come from the closed BUSINESS_TABLES list, never from
          // caller input, so interpolating them here cannot inject SQL.
          const countSql = tables
            .map(
              (name) =>
                `SELECT '${name}' AS table_name, count(*)::int AS row_count FROM public.${name} WHERE org_id = $1`,
            )
            .join(" UNION ALL ");
          const counts = await client.query<{
            table_name: string;
            row_count: number;
          }>(countSql, [context.organizationId]);

          return tables.map((name) => ({
            name,
            row_count:
              counts.rows.find((row) => row.table_name === name)?.row_count ?? 0,
            columns: columns.rows
              .filter((row) => row.table_name === name)
              .map((row) => ({
                name: row.column_name,
                type: row.data_type,
                nullable: row.is_nullable === "YES",
                default: row.column_default,
              })),
            primary_key: primaryKeys.rows
              .filter((row) => row.table_name === name)
              .map((row) => row.column_name),
            foreign_keys: foreignKeys.rows
              .filter((row) => row.table_name === name)
              .map((row) => ({
                column: row.column_name,
                references: `${row.ref_table}.${row.ref_column}`,
                on_delete: DELETE_ACTIONS[row.delete_action] ?? row.delete_action,
              })),
            unique_keys: uniqueKeys.rows
              .filter((row) => row.table_name === name)
              .map((row) => row.columns),
          }));
        });

        return {
          content: [
            {
              type: "text" as const,
              text: `${result.length} table(s) for company "${context.organizationId}": ${result
                .map((tableInfo) => `${tableInfo.name} (${tableInfo.row_count} rows)`)
                .join(", ")}.`,
            },
            ...result.map((tableInfo) => ({
              type: "text" as const,
              text:
                `${tableInfo.name}: ${tableInfo.columns
                  .map((column) => `${column.name} ${column.type}`)
                  .join(", ")}` +
                ` | PK: ${tableInfo.primary_key.join(", ") || "none"}` +
                ` | FK: ${
                  tableInfo.foreign_keys
                    .map(
                      (key) =>
                        `${key.column} -> ${key.references} (on delete ${key.on_delete})`,
                    )
                    .join("; ") || "none"
                }` +
                ` | UNIQUE: ${
                  tableInfo.unique_keys
                    .map((key) => `(${key.join(", ")})`)
                    .join(", ") || "none"
                }`,
            })),
          ],
          structuredContent: { tables: result },
        };
      } catch (error) {
        logToolFailure("describe_schema", context.organizationId, error);
        return errorResult(
          "Could not read the sales schema. Try again; if it keeps failing, tell the rep the sales database is unavailable.",
        );
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Answer one of ten named sales questions for the signed-in user's company: total_revenue, monthly_revenue, top_products, top_customers, revenue_by_category, average_order_value, orders_per_customer, units_by_product, orders_per_month, revenue_by_city. READ-ONLY: each name maps to one fixed, parameterized query, SQL is never accepted from the caller, and the company always comes from the signed-in token. top_products returns EVERY product ranked by revenue with units sold (not just the top five), so use it to look up a single named product's sales. Use when the rep asks about revenue, the best or worst products or customers, monthly trends, order counts, order sizes, or units sold. If their question does not map to one of the ten names, tell them which questions are available instead of guessing or inventing SQL. Call describe_schema first if you do not yet know which tables or columns exist.",
      inputSchema: questionInput,
      outputSchema: answerBusinessQuestionOutput,
      annotations: READ_ONLY,
    },
    async ({ question }) => {
      try {
        const definition = QUESTIONS[question];
        const result = await forTenant(env, context, (client) =>
          client.query(definition.normSql, [context.organizationId]),
        );
        const columns = result.fields.map((field) => field.name);
        const rows = result.rows;

        return {
          content: [
            {
              type: "text" as const,
              text: `${definition.asks} — ${rows.length} row(s) for company "${context.organizationId}".`,
            },
            { type: "text" as const, text: rowsToText(columns, rows) },
          ],
          structuredContent: {
            question,
            asks: definition.asks,
            organization_id: context.organizationId,
            columns,
            rows,
            row_count: rows.length,
          },
        };
      } catch (error) {
        logToolFailure("answer_business_question", context.organizationId, error);
        return errorResult(
          "Could not answer that question from the sales database. Try again; if it keeps failing, tell the rep the sales data service is unavailable.",
        );
      }
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List the signed-in company's sales orders, newest first, with optional inclusive dateFrom/dateTo bounds and customer (name or email substring) and product (name substring) filters. Returns one page at a time (limit 1-50, default 10), plus has_more and an opaque next_cursor; pass next_cursor back as cursor to fetch the next page. Each row is an order summary — date, customer, line count and total — not every line item. READ-ONLY: never accepts SQL, filters travel as bind parameters, and the company always comes from the signed-in token. Use get_sales_summary for totals or rankings and keep the page small so it fits the model's context.",
      inputSchema: listOrdersInput,
      outputSchema: listOrdersOutput,
      annotations: READ_ONLY,
    },
    async (input) => {
      try {
        const page = await fetchOrdersPage(env, context.organizationId, input);
        const heading =
          page.orders.length === 0
            ? `No orders match for company "${context.organizationId}".`
            : `${page.orders.length} order(s) for company "${context.organizationId}"${page.has_more ? " (more available)" : ""}.`;

        return {
          content: [
            { type: "text" as const, text: heading },
            {
              type: "text" as const,
              text: rowsToText(
                ["order_id", "order_date", "customer", "item_count", "total"],
                page.orders.map((order) => ({
                  order_id: order.order_id,
                  order_date: order.order_date,
                  customer: `${order.customer.name} <${order.customer.email}>`,
                  item_count: order.item_count,
                  total: order.total,
                })),
              ),
            },
            ...(page.next_cursor !== null
              ? [
                  {
                    type: "text" as const,
                    text: `Next page: pass cursor "${page.next_cursor}".`,
                  },
                ]
              : []),
          ],
          structuredContent: page,
        };
      } catch (error) {
        if (error instanceof ToolInputError) {
          return errorResult(error.message);
        }
        logToolFailure("list_orders", context.organizationId, error);
        return errorResult(
          "Could not list orders. Try again; if it keeps failing, tell the rep the sales database is unavailable.",
        );
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Summarize the signed-in company's sales, optionally within an inclusive dateFrom/dateTo range, grouped by month, product, or customer. Returns overall totals (revenue, orders, units) plus rows: month rows are chronological; product and customer rows are ranked by revenue and capped by limit (1-50, default 10). READ-ONLY and never accepts SQL. The aggregation mirrors the monthly_revenue, top_products and top_customers questions in answer_business_question — use this for multi-bucket totals and answer_business_question for one named question.",
      inputSchema: getSalesSummaryInput,
      outputSchema: getSalesSummaryOutput,
      annotations: READ_ONLY,
    },
    async (input) => {
      try {
        const summary = await fetchSalesSummary(
          env,
          context.organizationId,
          input,
        );
        const keyColumn = input.groupBy === "month" ? "month" : input.groupBy;

        return {
          content: [
            {
              type: "text" as const,
              text: `Totals for company "${context.organizationId}" by ${input.groupBy}: revenue ${summary.totals.revenue}, orders ${summary.totals.orders}, units ${summary.totals.units}.`,
            },
            {
              type: "text" as const,
              text: rowsToText(
                [keyColumn, "revenue", "orders", "units"],
                summary.rows,
              ),
            },
          ],
          structuredContent: summary,
        };
      } catch (error) {
        if (error instanceof ToolInputError) {
          return errorResult(error.message);
        }
        logToolFailure("get_sales_summary", context.organizationId, error);
        return errorResult(
          "Could not summarize sales. Try again; if it keeps failing, tell the rep the sales database is unavailable.",
        );
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat vs normalized designs",
      description:
        "Run one of the same ten named questions (total_revenue, monthly_revenue, top_products, top_customers, revenue_by_category, average_order_value, orders_per_customer, units_by_product, orders_per_month, revenue_by_city) against BOTH designs and report the result sets side by side: staging.flat_sales, the legacy flat import table, and the normalized tables — both scoped to the signed-in user's company. Returns both row sets plus a computed differences list and data anomalies such as multi-valued cells, conflicting customer facts, and duplicate rows. READ-ONLY; the caller picks only the question name, SQL is never accepted. Use when the rep asks how the old flat spreadsheet-style table compares to the normalized schema, what normalization fixed, what anomalies the flat design still has, or wants a side-by-side check of the two designs. If the company's normalized tables are empty the anomalies will say so; suggest seeding it with the db:seed script first.",
      inputSchema: questionInput,
      outputSchema: compareDesignsOutput,
      annotations: READ_ONLY,
    },
    async ({ question }) => {
      try {
        const definition = QUESTIONS[question];
        const { flat, normalized, probes } = await forTenant(
          env,
          context,
          async (client) => {
            const flatResult = await client.query(definition.flatSql, [
              context.organizationId,
            ]);
            const normalizedResult = await client.query(definition.normSql, [
              context.organizationId,
            ]);
            const probeResult = await client.query(ANOMALY_PROBES_SQL, [
              context.organizationId,
            ]);
            return {
              flat: {
                columns: flatResult.fields.map((field) => field.name),
                rows: flatResult.rows,
              },
              normalized: {
                columns: normalizedResult.fields.map((field) => field.name),
                rows: normalizedResult.rows,
              },
              probes: (probeResult.rows[0] ?? NO_PROBES) as FlatProbes,
            };
          },
        );

        const differences = diffResults(flat.rows, normalized.rows);
        const anomalies = buildAnomalies(probes, normalized.rows.length);

        return {
          content: [
            {
              type: "text" as const,
              text: `${definition.asks} — flat_sales returned ${flat.rows.length} row(s); company "${context.organizationId}" returned ${normalized.rows.length} row(s).`,
            },
            { type: "text" as const, text: `Flat (staging.flat_sales):\n${rowsToText(flat.columns, flat.rows)}` },
            {
              type: "text" as const,
              text: `Normalized (company "${context.organizationId}"):\n${rowsToText(normalized.columns, normalized.rows)}`,
            },
            {
              type: "text" as const,
              text: `Differences:\n- ${differences.join("\n- ")}`,
            },
            { type: "text" as const, text: `Anomalies:\n- ${anomalies.join("\n- ")}` },
          ],
          structuredContent: {
            question,
            asks: definition.asks,
            organization_id: context.organizationId,
            flat: { table: "staging.flat_sales", ...flat },
            normalized,
            differences,
            anomalies,
          },
        };
      } catch (error) {
        logToolFailure("compare_designs", context.organizationId, error);
        return errorResult(
          "Could not compare the two designs. Try again; if it keeps failing, tell the rep the sales database is unavailable.",
        );
      }
    },
  );

  server.registerTool(
    "create_sales_order",
    {
      title: "Create a sales order",
      description:
        "Create ONE sales order with one or more line items for the signed-in user's company. The customer (matched by email) and every product (matched by exact name) must already exist; each line is priced at the product's current catalog price. The order row and all its line items are written in a single database transaction, so either the whole order is saved or nothing is. Writes are confined to the signed-in company by row-level security. Use when the rep wants to record a new sale. Do NOT use it to read data (use answer_business_question) or to change an order that already exists.",
      inputSchema: createSalesOrderInput,
      outputSchema: createSalesOrderOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerEmail, orderDate, items }) => {
      try {
        const created = await forTenant(
          env,
          context,
          async (client) => {
            const customer = await client.query<{
              customer_id: string;
              name: string;
              email: string;
            }>(
              `SELECT customer_id, name, email
                 FROM customers
                WHERE org_id = $1 AND lower(email) = lower($2)
                LIMIT 1`,
              [context.organizationId, customerEmail],
            );
            if (customer.rows.length === 0) {
              throw new ToolInputError(
                `No customer with email "${customerEmail}" exists in your company. Ask the rep to add the customer first.`,
              );
            }
            const buyer = customer.rows[0]!;

            const priced: Array<{
              product_id: string;
              product: string;
              quantity: number;
              unit_price: number;
            }> = [];
            for (const item of items) {
              const product = await client.query<{
                product_id: string;
                name: string;
                unit_price: string;
              }>(
                `SELECT product_id, name, unit_price
                   FROM products
                  WHERE org_id = $1 AND name = $2
                  LIMIT 1`,
                [context.organizationId, item.productName],
              );
              if (product.rows.length === 0) {
                throw new ToolInputError(
                  `No product named "${item.productName}" exists in your company's catalog.`,
                );
              }
              const found = product.rows[0]!;
              priced.push({
                product_id: found.product_id,
                product: found.name,
                quantity: item.quantity,
                unit_price: Number(found.unit_price),
              });
            }

            const orderId = `ORD-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;

            await client.query(
              `INSERT INTO orders (org_id, order_id, order_date, customer_id)
               VALUES ($1, $2, $3, $4)`,
              [context.organizationId, orderId, orderDate, buyer.customer_id],
            );

            for (const line of priced) {
              await client.query(
                `INSERT INTO order_items
                   (org_id, order_id, product_id, quantity, unit_price)
                 VALUES ($1, $2, $3, $4, $5)`,
                [
                  context.organizationId,
                  orderId,
                  line.product_id,
                  line.quantity,
                  line.unit_price,
                ],
              );
            }

            const lines = priced.map((line) => ({
              product: line.product,
              quantity: line.quantity,
              unit_price: line.unit_price,
              line_total: Number((line.quantity * line.unit_price).toFixed(2)),
            }));
            const total = Number(
              lines.reduce((sum, line) => sum + line.line_total, 0).toFixed(2),
            );

            return {
              orderId,
              customer: { name: buyer.name, email: buyer.email },
              lines,
              total,
            };
          },
        );

        return {
          content: [
            {
              type: "text" as const,
              text: `Created order ${created.orderId} for ${created.customer.name} with ${created.lines.length} line(s), total ${created.total.toFixed(2)}.`,
            },
            {
              type: "text" as const,
              text: rowsToText(
                ["product", "quantity", "unit_price", "line_total"],
                created.lines as unknown as Row[],
              ),
            },
          ],
          structuredContent: {
            organization_id: context.organizationId,
            order_id: created.orderId,
            order_date: orderDate,
            customer: created.customer,
            items: created.lines,
            total: created.total,
          },
        };
      } catch (error) {
        if (error instanceof ToolInputError) {
          return errorResult(error.message);
        }
        logToolFailure("create_sales_order", context.organizationId, error);
        return errorResult(
          "Could not save the order. Nothing was written. Try again; if it keeps failing, tell the rep the sales database is unavailable.",
        );
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Create ONE sales order with one or more line items for the signed-in user's company. The customer (by customer_id UUID) and every product (by product_id UUID) must already exist in the signed-in company; each line copies the product's current catalog unit_price at the moment of sale. The order row and all its line items are written in a single database transaction, so either the whole order is saved or nothing is. The order date is today's date in the database. Writes are confined to the signed-in company by row-level security and explicit tenant filters. Use when the rep has customer and product UUIDs; use create_sales_order when they have a customer email and product names. Do NOT use it to read data or to change an order that already exists.",
      inputSchema: createOrderInput,
      outputSchema: createOrderOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customer_id, items }) => {
      try {
        const created = await forTenant(env, context, async (client) => {
          const seen = new Set<string>();
          for (const item of items) {
            if (seen.has(item.product_id)) {
              throw new ToolInputError(
                `Product id "${item.product_id}" appears more than once. Combine it into a single line with the total quantity.`,
              );
            }
            seen.add(item.product_id);
          }

          const customer = await client.query<{ customer_id: string }>(
            `SELECT customer_id::text AS customer_id
               FROM customers
              WHERE org_id = $1 AND customer_id = $2
              LIMIT 1`,
            [context.organizationId, customer_id],
          );
          if (customer.rows.length === 0) {
            throw new ToolInputError(
              `No customer with id "${customer_id}" exists in your company. Ask the rep to add the customer first.`,
            );
          }
          const buyerId = customer.rows[0]!.customer_id;

          const priced: Array<{
            product_id: string;
            unit_price: number;
            unit_price_text: string;
            quantity: number;
          }> = [];
          for (const item of items) {
            const product = await client.query<{
              product_id: string;
              unit_price: string;
            }>(
              `SELECT product_id::text AS product_id,
                      unit_price::text AS unit_price
                 FROM products
                WHERE org_id = $1 AND product_id = $2
                LIMIT 1`,
              [context.organizationId, item.product_id],
            );
            if (product.rows.length === 0) {
              throw new ToolInputError(
                `No product with id "${item.product_id}" exists in your company's catalog.`,
              );
            }
            const found = product.rows[0]!;
            priced.push({
              product_id: found.product_id,
              unit_price_text: found.unit_price,
              unit_price: Number(found.unit_price),
              quantity: item.quantity,
            });
          }

          const orderId = `ORD-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
          const orderRow = await client.query<{ order_date: string }>(
            `INSERT INTO orders (org_id, order_id, order_date, customer_id)
             VALUES ($1, $2, CURRENT_DATE, $3)
             RETURNING to_char(order_date, 'YYYY-MM-DD') AS order_date`,
            [context.organizationId, orderId, buyerId],
          );
          const orderDate = orderRow.rows[0]?.order_date;
          if (orderDate === undefined) {
            throw new Error("order insert returned no row");
          }

          for (const line of priced) {
            await client.query(
              `INSERT INTO order_items
                 (org_id, order_id, product_id, quantity, unit_price)
               VALUES ($1, $2, $3, $4, $5)`,
              [
                context.organizationId,
                orderId,
                line.product_id,
                line.quantity,
                line.unit_price_text,
              ],
            );
          }

          const lines = priced.map((line) => ({
            product_id: line.product_id,
            unit_price: line.unit_price,
            quantity: line.quantity,
            line_total: Number(
              (
                (Math.round(line.unit_price * 100) * line.quantity) /
                100
              ).toFixed(2),
            ),
          }));
          const total = Number(
            lines.reduce((sum, line) => sum + line.line_total, 0).toFixed(2),
          );

          return { orderId, orderDate, buyerId, lines, total };
        });

        return {
          content: [
            {
              type: "text" as const,
              text: `Created order ${created.orderId} dated ${created.orderDate} for customer ${created.buyerId} with ${created.lines.length} line(s), total ${created.total.toFixed(2)}.`,
            },
            {
              type: "text" as const,
              text: rowsToText(
                ["product_id", "quantity", "unit_price", "line_total"],
                created.lines as unknown as Row[],
              ),
            },
          ],
          structuredContent: {
            order_id: created.orderId,
            order_date: created.orderDate,
            customer_id: created.buyerId,
            total: created.total,
            items: created.lines,
          },
        };
      } catch (error) {
        if (error instanceof ToolInputError) {
          return errorResult(error.message);
        }
        logToolFailure("create_order", context.organizationId, error);
        return errorResult(
          "Could not save the order. Nothing was written. Try again; if it keeps failing, tell the rep the sales database is unavailable.",
        );
      }
    },
  );
}
