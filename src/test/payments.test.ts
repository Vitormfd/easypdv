import { describe, it, expect } from "vitest";
import { fitPaymentsToTotal, sumPayments } from "@/lib/payments";
import type { PaymentEntry } from "@/types/pdv";

describe("fitPaymentsToTotal", () => {
  it("returns the same list when payments fit the total", () => {
    const payments: PaymentEntry[] = [{ method: "dinheiro", amount: 10 }];
    expect(fitPaymentsToTotal(payments, 10)).toBe(payments);
    expect(fitPaymentsToTotal(payments, 15)).toBe(payments);
  });

  it("cuts the excess from the last payment added", () => {
    const payments: PaymentEntry[] = [
      { method: "dinheiro", amount: 20 },
      { method: "pix", amount: 30 },
    ];
    expect(fitPaymentsToTotal(payments, 40)).toEqual([
      { method: "dinheiro", amount: 20 },
      { method: "pix", amount: 20 },
    ]);
  });

  it("removes payments that drop to zero and keeps cents exact", () => {
    const payments: PaymentEntry[] = [
      { method: "dinheiro", amount: 10.1 },
      { method: "fiado", amount: 5.2 },
    ];
    const fitted = fitPaymentsToTotal(payments, 8.35);
    expect(fitted).toEqual([{ method: "dinheiro", amount: 8.35 }]);
    expect(sumPayments(fitted)).toBe(8.35);
  });

  it("clears everything when the cart is emptied", () => {
    expect(fitPaymentsToTotal([{ method: "pix", amount: 12 }], 0)).toEqual([]);
  });
});
