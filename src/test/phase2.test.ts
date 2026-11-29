import { describe, it, expect } from "vitest";
import { buildSalesReport, type ReportHelpers } from "@/lib/reports";
import { clampItemDiscount, computeSaleTotals } from "@/lib/sale-totals";
import type { Sale } from "@/types/pdv";

const helpers = (costs: Record<string, number> = {}, overrides: Partial<ReportHelpers> = {}): ReportHelpers => ({
  items: (s) => s.items,
  total: (s) => s.total,
  payments: (s) => s.payments,
  currentCost: (id) => costs[id],
  ...overrides,
});

let n = 0;
const sale = (partial: Partial<Sale>): Sale => ({
  id: `s${++n}`,
  items: [],
  total: 0,
  payments: [],
  paymentMethod: "dinheiro",
  createdAt: "2026-11-29T10:30:00",
  ...partial,
});

describe("computeSaleTotals", () => {
  it("applies discount and surcharge", () => {
    expect(computeSaleTotals({ itemsSubtotal: 100, discountType: "percent", discountValue: 10, surcharge: 5, maxDiscountPercent: 100 }))
      .toEqual({ subtotal: 100, discountAmount: 10, surchargeAmount: 5, total: 95, discountCapped: false });
  });

  it("caps the discount at the configured limit", () => {
    const totals = computeSaleTotals({ itemsSubtotal: 80, discountType: "fixed", discountValue: 30, surcharge: 0, maxDiscountPercent: 10 });
    expect(totals).toMatchObject({ discountAmount: 8, total: 72, discountCapped: true });
  });

  it("never discounts more than the subtotal", () => {
    expect(computeSaleTotals({ itemsSubtotal: 20, discountType: "fixed", discountValue: 50, surcharge: 0, maxDiscountPercent: 100 }).total).toBe(0);
  });

  it("limits the item discount", () => {
    expect(clampItemDiscount(25, 15)).toBe(15);
    expect(clampItemDiscount(-3, 15)).toBe(0);
    expect(clampItemDiscount(150, 100)).toBe(100);
  });
});

describe("buildSalesReport", () => {
  it("counts revenue without debt receipts, imported balances or cancelled sales", () => {
    const report = buildSalesReport([
      sale({ total: 50, items: [{ productId: "p1", productName: "A", quantity: 5, unitPrice: 10, subtotal: 50, unitCost: 6 }],
        payments: [{ method: "dinheiro", amount: 30 }, { method: "fiado", amount: 20 }], customerId: "c1", fiadoAmount: 20 }),
      sale({ total: 20, isDebtPayment: true, customerId: "c1", payments: [{ method: "pix", amount: 20 }] }),
      sale({ total: 300, customerId: "c1", items: [{ productId: "import", productName: "Saldo importado", quantity: 1, unitPrice: 300, subtotal: 300 }],
        payments: [{ method: "fiado", amount: 300 }] }),
      sale({ total: 99, status: "cancelled", items: [{ productId: "p1", productName: "A", quantity: 9, unitPrice: 11, subtotal: 99 }],
        payments: [{ method: "dinheiro", amount: 99 }] }),
    ], helpers());

    expect(report.revenue).toBe(50);
    expect(report.salesCount).toBe(1);
    expect(report.averageTicket).toBe(50);
    expect(report.receivedFromSales).toBe(30);
    expect(report.receivedFromDebts).toBe(20);
    expect(report.received).toBe(50);
    expect(report.fiadoGiven).toBe(20);
    expect(report.cogs).toBe(30);
    expect(report.grossProfit).toBe(20);
    expect(report.products).toHaveLength(1);
  });

  it("uses the cost from the day of the sale, and the current cost only for old sales", () => {
    const report = buildSalesReport([
      sale({ total: 10, items: [{ productId: "p1", productName: "A", quantity: 1, unitPrice: 10, subtotal: 10, unitCost: 4 }], payments: [{ method: "pix", amount: 10 }] }),
      sale({ total: 10, items: [{ productId: "p1", productName: "A", quantity: 1, unitPrice: 10, subtotal: 10 }], payments: [{ method: "pix", amount: 10 }] }),
    ], helpers({ p1: 7 }));
    expect(report.cogs).toBe(11);
    expect(report.itemsWithCurrentCost).toBe(1);
  });

  it("spreads the sale discount and surcharge across the products", () => {
    const report = buildSalesReport([
      sale({
        total: 90, subtotal: 100, discountAmount: 15, surchargeAmount: 5,
        items: [
          { productId: "a", productName: "A", quantity: 3, unitPrice: 20, subtotal: 60, unitCost: 10 },
          { productId: "b", productName: "B", quantity: 2, unitPrice: 25, subtotal: 40, discount: 20, unitCost: 10 },
        ],
        payments: [{ method: "dinheiro", amount: 90 }],
      }),
    ], helpers());
    const byId = Object.fromEntries(report.products.map((p) => [p.productId, p]));
    expect(byId.a.revenue).toBe(54);
    expect(byId.b.revenue).toBe(36);
    expect(report.discounts).toBe(25); // 15 na venda + 10 no item B
    expect(report.surcharges).toBe(5);
    expect(report.grossProfit).toBe(40);
  });

  it("uses the edited version of a sale", () => {
    const original = sale({ total: 30, items: [{ productId: "p1", productName: "A", quantity: 3, unitPrice: 10, subtotal: 30, unitCost: 5 }],
      payments: [{ method: "dinheiro", amount: 30 }] });
    const report = buildSalesReport([original], helpers({}, {
      total: () => 10,
      items: () => [{ productId: "p1", productName: "A", quantity: 1, unitPrice: 10, subtotal: 10, unitCost: 5 }],
      payments: () => [{ method: "dinheiro", amount: 10 }],
    }));
    expect(report.revenue).toBe(10);
    expect(report.cogs).toBe(5);
  });

  it("keeps manual debt in revenue but out of the product list", () => {
    const report = buildSalesReport([
      sale({ total: 15, customerId: "c1", fiadoAmount: 15,
        items: [{ productId: "manual_debt", productName: "Débito manual", quantity: 1, unitPrice: 15, subtotal: 15 }],
        payments: [{ method: "fiado", amount: 15 }] }),
    ], helpers());
    expect(report.revenue).toBe(15);
    expect(report.products).toHaveLength(0);
    expect(report.itemsWithCurrentCost).toBe(0);
  });

  it("groups revenue by day and hour", () => {
    const report = buildSalesReport([
      sale({ total: 10, createdAt: "2026-11-28T09:15:00", payments: [{ method: "pix", amount: 10 }] }),
      sale({ total: 5, createdAt: "2026-11-29T09:45:00", payments: [{ method: "pix", amount: 5 }] }),
      sale({ total: 7, createdAt: "2026-11-29T14:00:00", payments: [{ method: "pix", amount: 7 }] }),
    ], helpers());
    expect(report.daily).toEqual([{ date: "2026-11-28", revenue: 10 }, { date: "2026-11-29", revenue: 12 }]);
    expect(report.hourly[9]).toBe(15);
    expect(report.hourly[14]).toBe(7);
  });
});
