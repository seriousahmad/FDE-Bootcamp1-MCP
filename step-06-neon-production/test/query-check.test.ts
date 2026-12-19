import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  COMPANY_A,
  connectOwner,
  createTenantFixture,
  ownerBusinessEnv,
  replyText,
  type TenantFixture,
} from "./tenant-fixture";
import {
  createBusinessToolClient,
  type BusinessToolClient,
  type BusinessToolResult,
} from "./test-mcp-client";

const QUESTIONS = [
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

let fixture: TenantFixture;
let aProduct: { id: string; name: string };

beforeAll(async () => {
  fixture = await createTenantFixture();
  const owner = await connectOwner();
  try {
    const result = await owner.query<{ product_id: string; name: string }>(
      `SELECT product_id::text AS product_id, name
         FROM products
        WHERE org_id = $1
        ORDER BY product_id
        LIMIT 1`,
      [COMPANY_A],
    );
    if (result.rows.length === 0) {
      throw new Error("The demo company has no products; run db:seed first.");
    }
    aProduct = {
      id: result.rows[0]!.product_id,
      name: result.rows[0]!.name,
    };
  } finally {
    await owner.end().catch(() => {});
  }
}, 60_000);

afterAll(async () => {
  if (fixture) await fixture.cleanup();
}, 60_000);

function structured(result: BusinessToolResult, label: string): unknown {
  expect(result.isError, `${label}: ${replyText(result)}`).toBeUndefined();
  expect(result.structuredContent, `${label} structuredContent`).toBeDefined();
  return result.structuredContent;
}

/**
 * Calls every read-only business tool as `organizationId`.
 *
 * The connector client runs through RLS as `app_connector`; the owner client
 * uses the same handlers with a BYPASSRLS connection string. With correct
 * explicit org_id filters in every query both produce identical output. If a
 * query forgets its org_id predicate, RLS hides the other companies from the
 * connector but the owner sees them, so the two structured results diverge.
 */
async function readEverything(
  client: BusinessToolClient,
  label: string,
): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {};

  const record = async (
    key: string,
    tool: string,
    args: Record<string, unknown>,
  ) => {
    const result = await client.callTool(tool, args);
    results[key] = structured(result, `${label} ${key}`);
  };

  await record("describe_schema", "describe_schema", {});
  for (const question of QUESTIONS) {
    await record(`answer:${question}`, "answer_business_question", {
      question,
    });
  }
  await record("compare_designs", "compare_designs", {
    question: "top_products",
  });
  await record("list_orders", "list_orders", { limit: 50 });
  await record("get_sales_summary", "get_sales_summary", {
    groupBy: "product",
    limit: 50,
  });

  return results;
}

async function compareOwnerWithConnector(
  organizationId: string,
  label: string,
): Promise<void> {
  const connectorClient = await createBusinessToolClient(env, organizationId);
  const ownerClient = await createBusinessToolClient(
    ownerBusinessEnv(),
    organizationId,
  );
  try {
    const connectorResults = await readEverything(
      connectorClient,
      `${label} connector`,
    );
    const ownerResults = await readEverything(ownerClient, `${label} owner`);

    expect(Object.keys(ownerResults)).toEqual(Object.keys(connectorResults));
    for (const key of Object.keys(connectorResults)) {
      expect(
        ownerResults[key],
        `${label} owner-bypass output differs from connector output for ${key} — a query may be missing its explicit org_id filter`,
      ).toEqual(connectorResults[key]);
    }
  } finally {
    await connectorClient.close();
    await ownerClient.close();
  }
}

async function expectSameNotFoundReply(
  connectorClient: BusinessToolClient,
  ownerClient: BusinessToolClient,
  label: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<void> {
  const connectorResult = await connectorClient.callTool(tool, args);
  const ownerResult = await ownerClient.callTool(tool, args);
  expect(
    connectorResult.isError,
    `${label} ${tool} should reject with not-found`,
  ).toBe(true);
  expect(
    replyText(ownerResult),
    `${label} ${tool} reply with the BYPASSRLS owner connection differs from the connector reply`,
  ).toBe(replyText(connectorResult));
}

describe("query-level org filters", () => {
  it("company A: connector and BYPASSRLS owner produce identical results for every read tool and question", async () => {
    await compareOwnerWithConnector(COMPANY_A, "company A");
  }, 300_000);

  it("company B: connector and BYPASSRLS owner produce identical results for every read tool and question", async () => {
    await compareOwnerWithConnector(fixture.b.orgId, "company B");
  }, 300_000);

  it("write tools return the same not-found replies under the connector and a BYPASSRLS owner", async () => {
    const b = fixture.b;
    for (const [organizationId, label] of [
      [COMPANY_A, "company A"],
      [b.orgId, "company B"],
    ] as const) {
      const connectorClient = await createBusinessToolClient(
        env,
        organizationId,
      );
      const ownerClient = await createBusinessToolClient(
        ownerBusinessEnv(),
        organizationId,
      );
      try {
        const otherCustomerEmail =
          label === "company A" ? b.customerEmail : fixture.aCustomerEmail;
        const ownCustomerEmail =
          label === "company A" ? fixture.aCustomerEmail : b.customerEmail;
        const otherCustomerId =
          label === "company A" ? b.customerId : fixture.aCustomerId;
        const ownCustomerId =
          label === "company A" ? fixture.aCustomerId : b.customerId;
        const otherProductName =
          label === "company A" ? b.productName : aProduct.name;
        const ownProductName =
          label === "company A" ? aProduct.name : b.productName;
        const otherProductId =
          label === "company A" ? b.productId : aProduct.id;
        const ownProductId =
          label === "company A" ? aProduct.id : b.productId;

        // Customer lookup must be scoped: another company's customer is treated
        // exactly like an unknown email/id, never as a valid buyer.
        await expectSameNotFoundReply(
          connectorClient,
          ownerClient,
          `${label} create_sales_order unknown customer`,
          "create_sales_order",
          {
            customerEmail: otherCustomerEmail,
            orderDate: "2026-12-04",
            items: [{ productName: ownProductName, quantity: 1 }],
          },
        );
        await expectSameNotFoundReply(
          connectorClient,
          ownerClient,
          `${label} create_order unknown customer`,
          "create_order",
          {
            customer_id: otherCustomerId,
            items: [{ product_id: ownProductId, quantity: 1 }],
          },
        );

        // Product lookup must be scoped too, even when the customer is valid.
        await expectSameNotFoundReply(
          connectorClient,
          ownerClient,
          `${label} create_sales_order unknown product`,
          "create_sales_order",
          {
            customerEmail: ownCustomerEmail,
            orderDate: "2026-12-04",
            items: [{ productName: otherProductName, quantity: 1 }],
          },
        );
        await expectSameNotFoundReply(
          connectorClient,
          ownerClient,
          `${label} create_order unknown product`,
          "create_order",
          {
            customer_id: ownCustomerId,
            items: [{ product_id: otherProductId, quantity: 1 }],
          },
        );
      } finally {
        await connectorClient.close();
        await ownerClient.close();
      }
    }
  }, 300_000);
});
