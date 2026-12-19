import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  fetchOrdersPage,
  fetchSalesSummary,
} from "../src/business-tools";

const DEMO = "demo-company";
const EMPTY = "org-with-no-sales-rows";

describe("list_orders query", () => {
  it("returns newest orders first with customer and totals", async () => {
    const page = await fetchOrdersPage(env, DEMO, { limit: 5 });

    expect(page.organization_id).toBe(DEMO);
    expect(page.orders).toHaveLength(5);
    expect(page.orders[0]?.order_id).toBe("ORD-2025-047");
    expect(page.orders[0]?.order_date).toBe("2025-12-18");
    expect(page.orders[0]?.total).toBeCloseTo(13.5);
    expect(page.orders[0]?.customer.name).toBeTruthy();
    expect(page.orders[0]?.customer.email).toContain("@");
    expect(page.orders[0]?.item_count).toBe(1);
    expect(page.has_more).toBe(true);
    expect(page.next_cursor).not.toBeNull();
  }, 30_000);

  it("pages with the opaque cursor without repeating orders", async () => {
    const first = await fetchOrdersPage(env, DEMO, { limit: 2 });
    expect(first.next_cursor).not.toBeNull();
    const second = await fetchOrdersPage(env, DEMO, {
      limit: 2,
      cursor: first.next_cursor ?? undefined,
    });

    const ids = [...first.orders, ...second.orders].map((order) => order.order_id);
    expect(ids).toEqual([
      "ORD-2025-047",
      "ORD-2025-046",
      "ORD-2025-045",
      "ORD-2025-044",
    ]);
    expect(new Set(ids).size).toBe(4);
    expect(
      second.orders[0]!.order_date <= first.orders[1]!.order_date,
    ).toBe(true);
  }, 30_000);

  it("returns a final page with no cursor", async () => {
    const page = await fetchOrdersPage(env, DEMO, { limit: 50 });

    expect(page.orders).toHaveLength(47);
    expect(page.has_more).toBe(false);
    expect(page.next_cursor).toBeNull();
  }, 30_000);

  it("filters by inclusive dates, customer and product", async () => {
    const december = await fetchOrdersPage(env, DEMO, {
      dateFrom: "2025-12-01",
      dateTo: "2025-12-31",
      limit: 50,
    });
    expect(december.orders.map((order) => order.order_id)).toEqual([
      "ORD-2025-047",
      "ORD-2025-046",
      "ORD-2025-045",
      "ORD-2025-044",
    ]);

    const ayesha = await fetchOrdersPage(env, DEMO, {
      customer: "ayesha",
      limit: 50,
    });
    expect(ayesha.orders).toHaveLength(7);
    for (const order of ayesha.orders) {
      expect(order.customer.name).toBe("Ayesha Khan");
    }

    const notebooks = await fetchOrdersPage(env, DEMO, {
      product: "notebook",
      limit: 50,
    });
    expect(notebooks.orders.length).toBeGreaterThan(0);
    expect(notebooks.has_more).toBe(false);
  }, 30_000);

  it("rejects an inverted date range", async () => {
    await expect(
      fetchOrdersPage(env, DEMO, {
        dateFrom: "2025-12-31",
        dateTo: "2025-01-01",
      }),
    ).rejects.toThrow("dateFrom");
  }, 30_000);

  it("returns nothing for an organization with no RLS-visible rows", async () => {
    const page = await fetchOrdersPage(env, EMPTY, {});

    expect(page.organization_id).toBe(EMPTY);
    expect(page.orders).toEqual([]);
    expect(page.has_more).toBe(false);
    expect(page.next_cursor).toBeNull();
  }, 30_000);
});

describe("get_sales_summary query", () => {
  it("sums monthly rows back to the overall totals", async () => {
    const summary = await fetchSalesSummary(env, DEMO, { groupBy: "month" });

    expect(summary.group_by).toBe("month");
    expect(summary.rows).toHaveLength(12);
    expect(summary.totals.orders).toBe(47);
    expect(summary.totals.units).toBe(145);
    expect(summary.totals.revenue).toBeCloseTo(4338.53);

    const summed = summary.rows.reduce(
      (total, row) => total + Number(row.revenue),
      0,
    );
    expect(summed).toBeCloseTo(4338.53);
    expect(summary.rows[0]?.month).toBe("2025-01");
    expect(summary.rows[11]?.month).toBe("2025-12");
  }, 30_000);

  it("ranks products by revenue and caps the rows without shrinking totals", async () => {
    const summary = await fetchSalesSummary(env, DEMO, {
      groupBy: "product",
      limit: 3,
    });

    expect(summary.rows.map((row) => row.product)).toEqual([
      "Noise-Cancelling Headphones",
      "Office Chair",
      "Mechanical Keyboard",
    ]);
    expect(summary.row_count).toBe(3);
    expect(summary.totals.orders).toBe(47);
    expect(summary.totals.revenue).toBeCloseTo(4338.53);
  }, 30_000);

  it("ranks customers and respects the limit", async () => {
    const summary = await fetchSalesSummary(env, DEMO, {
      groupBy: "customer",
      limit: 3,
    });

    expect(summary.rows).toHaveLength(3);
    expect(summary.row_count).toBe(3);
    for (const row of summary.rows) {
      expect(typeof row.customer).toBe("string");
      expect(Number(row.revenue)).toBeGreaterThan(0);
      expect(Number(row.orders)).toBeGreaterThan(0);
    }
  }, 30_000);

  it("applies the date range to totals and groups", async () => {
    const summary = await fetchSalesSummary(env, DEMO, {
      groupBy: "product",
      dateFrom: "2025-12-01",
      dateTo: "2025-12-31",
      limit: 50,
    });

    expect(summary.date_from).toBe("2025-12-01");
    expect(summary.date_to).toBe("2025-12-31");
    expect(summary.totals.orders).toBe(4);
    expect(summary.totals.revenue).toBeCloseTo(225.98);
    const summed = summary.rows.reduce(
      (total, row) => total + Number(row.revenue),
      0,
    );
    expect(summed).toBeCloseTo(225.98);
  }, 30_000);

  it("returns zero totals for an organization with no rows", async () => {
    const summary = await fetchSalesSummary(env, EMPTY, { groupBy: "month" });

    expect(summary.totals).toEqual({ revenue: 0, orders: 0, units: 0 });
    expect(summary.rows).toEqual([]);
    expect(summary.row_count).toBe(0);
  }, 30_000);
});
