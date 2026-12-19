import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { RequestContext } from "./access";
import { withDbClient } from "./db";

/**
 * Three read-only tools over the Neon sales database, scoped to the signed-in
 * user's company.
 *
 * Two hard rules shape this module:
 *   1. The model never supplies SQL. Questions are a closed enum of ten names,
 *      each mapped to a fixed query in `QUESTIONS`; table names for
 *      describe_schema come from a closed enum too. The only value that ever
 *      reaches the database as data (not identifiers) is the org_id from the
 *      verified access token.
 *   2. Every query is read-only: SELECT / information_schema / pg_catalog
 *      only. Mutating anything belongs in the migration and seed scripts,
 *      which run outside the Worker.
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
  /** Query against staging.flat_sales. The raw import is single-tenant: no org filter exists. */
  flatSql: string;
  /** Query against the normalized tables. $1 is always the caller's org_id. */
  normSql: string;
}

const QUESTIONS: Record<BusinessQuestion, Question> = {
  total_revenue: {
    asks: "Total revenue and number of order lines",
    flatSql: `SELECT COALESCE(SUM(line_total), 0)::float8 AS total_revenue,
                     COUNT(*)::int AS order_lines
                FROM staging.flat_sales`,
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

const ANOMALY_PROBES_SQL = `SELECT
  (SELECT count(*) FROM staging.flat_sales)::int AS flat_rows,
  (SELECT count(*) FROM staging.flat_sales
    WHERE position(',' in product_name) > 0)::int AS multi_product_cells,
  (SELECT count(*) FROM staging.flat_sales
    WHERE position(',' in product_price) > 0)::int AS multi_price_cells,
  (SELECT count(*) FROM staging.flat_sales
    WHERE product_price ~ '^[0-9]+(\\.[0-9]+)?$'
      AND line_total <> quantity * product_price::numeric)::int AS price_mismatch_lines,
  (SELECT count(*) FROM (
     SELECT customer_email FROM staging.flat_sales
      GROUP BY customer_email HAVING count(DISTINCT customer_city) > 1
   ) AS conflicts)::int AS conflicting_customer_cities,
  (SELECT count(*) FROM (
     SELECT customer_email FROM staging.flat_sales
      GROUP BY customer_email HAVING count(DISTINCT customer_name) > 1
   ) AS conflicts)::int AS conflicting_customer_names,
  (SELECT count(*) FROM (
     SELECT order_id, line_no FROM staging.flat_sales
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

function buildAnomalies(probes: FlatProbes, normalizedRowCount: number): string[] {
  const anomalies: string[] = [];
  if (normalizedRowCount === 0) {
    anomalies.push(
      "The signed-in company has no rows in the normalized tables yet, so every flat row shows up as a difference. Seed the company with the db:seed script before comparing.",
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
        const result = await withDbClient(env, async (client) => {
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
        console.error("describe_schema failed:", error);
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
        const result = await withDbClient(env, (client) =>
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
        console.error("answer_business_question failed:", error);
        return errorResult(
          "Could not answer that question from the sales database. Try again; if it keeps failing, tell the rep the sales data service is unavailable.",
        );
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat vs normalized designs",
      description:
        "Run one of the same ten named questions (total_revenue, monthly_revenue, top_products, top_customers, revenue_by_category, average_order_value, orders_per_customer, units_by_product, orders_per_month, revenue_by_city) against BOTH designs and report the result sets side by side: staging.flat_sales, the raw single-tenant import table, and the normalized tables scoped to the signed-in user's company. Returns both row sets plus a computed differences list and data anomalies such as multi-valued cells, conflicting customer facts, and duplicate rows. READ-ONLY; the caller picks only the question name, SQL is never accepted. Use when the rep asks how the old flat spreadsheet-style table compares to the normalized schema, what normalization fixed, what anomalies the flat design still has, or wants a side-by-side check of the two designs. If the company's normalized tables are empty the anomalies will say so; suggest seeding it with the db:seed script first.",
      inputSchema: questionInput,
      outputSchema: compareDesignsOutput,
      annotations: READ_ONLY,
    },
    async ({ question }) => {
      try {
        const definition = QUESTIONS[question];
        const { flat, normalized, probes } = await withDbClient(
          env,
          async (client) => {
            const flatResult = await client.query(definition.flatSql);
            const normalizedResult = await client.query(definition.normSql, [
              context.organizationId,
            ]);
            const probeResult = await client.query(ANOMALY_PROBES_SQL);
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
        console.error("compare_designs failed:", error);
        return errorResult(
          "Could not compare the two designs. Try again; if it keeps failing, tell the rep the sales database is unavailable.",
        );
      }
    },
  );
}
