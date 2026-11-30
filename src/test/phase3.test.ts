import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/supabase/client", () => ({
  supabase: {},
  isSupabaseEnabled: () => false,
  getCurrentUserId: async () => null,
}));

import { buildCreditStatement, clampDueDay, statementDueDate, type CreditRules } from "@/lib/credit-statement";
import {
  isPromotionActive,
  parsePromotion,
  priceLine,
  promotionDiscount,
  validatePromotion,
} from "@/lib/promotions";
import { buildSalesReport } from "@/lib/reports";
import { getCreditRules, getCustomerCredit, getCustomerDebt, saveDebtPayment, saveSale, setCreditRules } from "@/lib/store";
import { validateFiadoSale } from "@/lib/credit";
import { resetOutboxForTests } from "@/lib/outbox";
import type { Customer, Product, Sale } from "@/types/pdv";

const rules = (partial: Partial<CreditRules> = {}): CreditRules => ({ dueDay: 10, lateFeePercent: 0, monthlyInterestPercent: 0, ...partial });
const at = (date: string) => `${date}T12:00:00`;
const day = (date: string) => new Date(at(date));

describe("credit statement", () => {
  it("purchases of a month are due on the due day of the next month", () => {
    expect(statementDueDate("2026-10", 10)).toBe("2026-11-10");
    expect(statementDueDate("2026-12", 5)).toBe("2027-01-05");
    expect(statementDueDate("2026-01", 31)).toBe("2026-02-28");
    expect(clampDueDay(0)).toBe(10);
    expect(clampDueDay(31)).toBe(28);
  });

  it("is open (no charges) until the due day", () => {
    const summary = buildCreditStatement([{ date: at("2026-10-05"), amount: 100 }], [], rules({ lateFeePercent: 2, monthlyInterestPercent: 1 }), day("2026-11-10"));
    expect(summary.statements[0]).toMatchObject({ month: "2026-10", dueDate: "2026-11-10", status: "open", daysLate: 0, open: 100 });
    expect(summary.totalDue).toBe(100);
    expect(summary.nextDue).toEqual({ dueDate: "2026-11-10", amount: 100 });
  });

  it("charges the late fee once and interest per day late", () => {
    const summary = buildCreditStatement([{ date: at("2026-10-05"), amount: 100 }], [], rules({ lateFeePercent: 2, monthlyInterestPercent: 1 }), day("2026-12-10"));
    expect(summary.statements[0]).toMatchObject({ status: "overdue", daysLate: 30, lateFee: 2, interest: 1, open: 103 });
    expect(summary).toMatchObject({ totalDue: 103, overdueAmount: 103, maxDaysLate: 30, accruedCharges: 3 });
  });

  it("a payment covers fee and interest first, then the purchases", () => {
    const summary = buildCreditStatement(
      [{ date: at("2026-10-05"), amount: 100 }],
      [{ date: at("2026-11-25"), amount: 50 }],
      rules({ lateFeePercent: 2, monthlyInterestPercent: 1 }),
      day("2026-12-10"),
    );
    // 25/11: multa 2 + juros 0,50 pagos; 47,50 abatem as compras (52,50 em aberto).
    // Até 10/12: mais 15 dias de juros sobre 52,50 = 0,26.
    expect(summary.principalOpen).toBe(52.5);
    expect(summary.chargesOpen).toBe(0.26);
    expect(summary.totalDue).toBe(52.76);
    expect(summary.accruedCharges).toBe(2.76);
  });

  it("pays the oldest statement first", () => {
    const summary = buildCreditStatement(
      [{ date: at("2026-09-03"), amount: 30 }, { date: at("2026-10-03"), amount: 40 }],
      [{ date: at("2026-10-20"), amount: 50 }],
      rules(),
      day("2026-10-25"),
    );
    expect(summary.statements.map((s) => [s.month, s.status, s.open])).toEqual([
      ["2026-09", "paid", 0],
      ["2026-10", "open", 20],
    ]);
  });

  it("no fee or interest for statements due before the start date, but they still show as overdue", () => {
    const summary = buildCreditStatement(
      [{ date: at("2026-08-05"), amount: 100 }, { date: at("2026-10-05"), amount: 50 }],
      [],
      rules({ lateFeePercent: 2, monthlyInterestPercent: 1, startDate: "2026-10-01" }),
      day("2026-12-10"),
    );
    const [old, recent] = summary.statements;
    expect(old).toMatchObject({ status: "overdue", lateFee: 0, interest: 0, open: 100 });
    expect(recent).toMatchObject({ status: "overdue", lateFee: 1, interest: 0.5 });
  });

  it("an overpayment becomes credit for the next purchases", () => {
    const summary = buildCreditStatement(
      [{ date: at("2026-10-05"), amount: 30 }, { date: at("2026-10-20"), amount: 25 }],
      [{ date: at("2026-10-10"), amount: 50 }],
      rules(),
      day("2026-10-25"),
    );
    expect(summary.totalDue).toBe(5);
    expect(summary.credit).toBe(0);
  });
});

describe("promotions", () => {
  const today = new Date("2026-12-03T10:00:00");

  it("is active only inside the period", () => {
    const promo = { type: "price" as const, price: 4.99, startsOn: "2026-12-01", endsOn: "2026-12-07" };
    expect(isPromotionActive(promo, today)).toBe(true);
    expect(isPromotionActive(promo, new Date("2026-12-08T00:01:00"))).toBe(false);
    expect(isPromotionActive(promo, new Date("2026-11-30T23:59:00"))).toBe(false);
    expect(isPromotionActive({ type: "price", price: 4 }, today)).toBe(true);
  });

  it("computes each kind of promotion", () => {
    expect(promotionDiscount({ type: "price", price: 4 }, 5, 3)).toBe(3);
    expect(promotionDiscount({ type: "wholesale", minQuantity: 6, price: 4.5 }, 5, 5)).toBe(0);
    expect(promotionDiscount({ type: "wholesale", minQuantity: 6, price: 4.5 }, 5, 6)).toBe(3);
    expect(promotionDiscount({ type: "buy_pay", buyQuantity: 3, payQuantity: 2 }, 5, 7)).toBe(10);
    expect(promotionDiscount({ type: "buy_pay", buyQuantity: 3, payQuantity: 2 }, 5, 2)).toBe(0);
  });

  it("applies the manual discount after the promotion", () => {
    const product = { price: 10, unit: "un" as const, promotion: { type: "buy_pay" as const, buyQuantity: 3, payQuantity: 2 } };
    expect(priceLine(product, 3, 10, today)).toEqual({ subtotal: 18, promoDiscount: 10, promoLabel: "Leve 3 pague 2" });
    expect(priceLine({ ...product, promotion: { ...product.promotion, endsOn: "2026-12-01" } }, 3, 0, today))
      .toEqual({ subtotal: 30, promoDiscount: 0 });
  });

  it("rejects promotions that make no sense", () => {
    expect(validatePromotion({ type: "price", price: 12 }, 10)).toMatch(/menor que o preço normal/);
    expect(validatePromotion({ type: "buy_pay", buyQuantity: 2, payQuantity: 2 }, 10)).toMatch(/menor que o "leve"/);
    expect(validatePromotion({ type: "buy_pay", buyQuantity: 3, payQuantity: 2 }, 10, "kg")).toMatch(/por unidade/);
    expect(validatePromotion({ type: "wholesale", minQuantity: 6, price: 9 }, 10)).toBeNull();
    expect(validatePromotion({ type: "price", price: 8, startsOn: "2026-12-10", endsOn: "2026-12-01" }, 10)).toMatch(/início/);
  });

  it("reads the promotion from the server and drops invalid data", () => {
    expect(parsePromotion({ type: "price", price: "4.50", endsOn: "2026-12-31", junk: 1 })).toEqual({ type: "price", price: 4.5, endsOn: "2026-12-31" });
    expect(parsePromotion({ type: "other" })).toBeUndefined();
    expect(parsePromotion(null)).toBeUndefined();
  });

  it("reports how much promotions discounted", () => {
    const sale: Sale = {
      id: "s1", total: 20, paymentMethod: "dinheiro", createdAt: "2026-12-03T10:00:00",
      items: [{ productId: "p1", productName: "A", quantity: 3, unitPrice: 10, subtotal: 20, promoDiscount: 10, promoLabel: "Leve 3 pague 2", unitCost: 4 }],
      payments: [{ method: "dinheiro", amount: 20 }],
    };
    const report = buildSalesReport([sale], { items: (s) => s.items, total: (s) => s.total, payments: (s) => s.payments, currentCost: () => undefined });
    expect(report.discounts).toBe(10);
    expect(report.promotionDiscounts).toBe(10);
    expect(report.grossProfit).toBe(8);
  });
});

describe("credit in the store", () => {
  const customer = (id: string, extra: Partial<Customer> = {}): Customer => ({ id, name: `Cliente ${id}`, phone: "", status: "active", createdAt: "", ...extra });
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
  const fiado = (customerId: string, amount: number, createdAt: string) => saveSale({
    items: [{ productId: "manual_debt", productName: "Débito", quantity: 1, unitPrice: amount, subtotal: amount }],
    total: amount, payments: [{ method: "fiado", amount }], paymentMethod: "fiado",
    customerId, fiadoAmount: amount, createdAt,
  });

  beforeEach(() => {
    localStorage.clear();
    resetOutboxForTests();
    localStorage.setItem("pdv_products", JSON.stringify([] as Product[]));
  });

  it("without fee and interest, the debt is the same as before, but shows what is overdue", () => {
    localStorage.setItem("pdv_customers", JSON.stringify([customer("c1")]));
    fiado("c1", 100, daysAgo(80));
    expect(getCustomerDebt("c1")).toBe(100);
    expect(getCustomerCredit("c1").overdueAmount).toBe(100);
    expect(validateFiadoSale(customer("c1"), 10).reasons.join()).toMatch(/vencido há/);
  });

  it("adds fee and interest to the debt and keeps them after a payment", () => {
    localStorage.setItem("pdv_customers", JSON.stringify([customer("c1")]));
    setCreditRules({ dueDay: 10, lateFeePercent: 2, monthlyInterestPercent: 1, startDate: "2000-01-01" });
    fiado("c1", 100, daysAgo(80));
    const credit = getCustomerCredit("c1");
    expect(credit.accruedCharges).toBeGreaterThan(2);
    expect(getCustomerDebt("c1")).toBe(Math.round((100 + credit.accruedCharges) * 100) / 100);

    saveDebtPayment({ customerId: "c1", amount: getCustomerDebt("c1"), paymentMethod: "dinheiro" });
    expect(getCustomerDebt("c1")).toBe(0);
    expect(getCustomerCredit("c1").statements.every((s) => s.status === "paid")).toBe(true);
  });

  it("uses the customer's own due day and caps the late fee at 2%", () => {
    setCreditRules({ dueDay: 10, lateFeePercent: 5, monthlyInterestPercent: 1 });
    expect(getCreditRules().lateFeePercent).toBe(2);
    localStorage.setItem("pdv_customers", JSON.stringify([customer("c1", { dueDay: 20 })]));
    fiado("c1", 50, daysAgo(1));
    expect(getCustomerCredit("c1").statements[0].dueDate.endsWith("-20")).toBe(true);
  });
});
