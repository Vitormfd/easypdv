// src/lib/sale-totals.ts
/** Contas do total da venda no caixa: desconto, acréscimo e limite de desconto. */

const round2 = (value: number) => Math.round(value * 100) / 100;

export interface SaleTotalsInput {
  /** Soma dos itens, já com o desconto de cada item. */
  itemsSubtotal: number;
  discountType: 'percent' | 'fixed';
  /** % ou R$, conforme discountType. */
  discountValue: number;
  /** Acréscimo em R$. */
  surcharge: number;
  /** Desconto máximo permitido, em % (100 = sem limite). */
  maxDiscountPercent: number;
}

export interface SaleTotals {
  subtotal: number;
  discountAmount: number;
  surchargeAmount: number;
  total: number;
  /** O desconto pedido passou do limite e foi reduzido. */
  discountCapped: boolean;
}

export function computeSaleTotals(input: SaleTotalsInput): SaleTotals {
  const subtotal = round2(Math.max(0, input.itemsSubtotal));
  const requested = Math.max(0, input.discountValue || 0);
  const maxPercent = Math.min(100, Math.max(0, input.maxDiscountPercent));
  const maxAmount = round2(subtotal * (maxPercent / 100));

  const wanted = input.discountType === 'percent'
    ? round2(subtotal * (Math.min(100, requested) / 100))
    : round2(Math.min(subtotal, requested));
  const discountAmount = Math.min(wanted, maxAmount);
  const surchargeAmount = round2(Math.max(0, input.surcharge || 0));

  return {
    subtotal,
    discountAmount,
    surchargeAmount,
    total: round2(subtotal - discountAmount + surchargeAmount),
    discountCapped: wanted - discountAmount > 0.004,
  };
}

/** Desconto do item limitado ao máximo permitido. */
export function clampItemDiscount(percent: number, maxDiscountPercent: number): number {
  return Math.max(0, Math.min(100, maxDiscountPercent, percent || 0));
}
