import type { PaymentEntry } from '@/types/pdv';

const round2 = (n: number) => Math.round(n * 100) / 100;

export function sumPayments(payments: PaymentEntry[]): number {
  return round2(payments.reduce((acc, p) => acc + p.amount, 0));
}

/**
 * Ajusta os pagamentos para não passarem do total da venda.
 * Quando o total diminui (item removido, desconto), o excesso sai primeiro da
 * última forma de pagamento adicionada. Formas que ficam zeradas são removidas.
 * Retorna a mesma lista quando nada precisa mudar.
 */
export function fitPaymentsToTotal(payments: PaymentEntry[], total: number): PaymentEntry[] {
  let excess = round2(sumPayments(payments) - Math.max(0, total));
  if (excess <= 0) return payments;

  const adjusted = payments.map(p => ({ ...p }));
  for (let i = adjusted.length - 1; i >= 0 && excess > 0; i--) {
    const cut = Math.min(adjusted[i].amount, excess);
    adjusted[i].amount = round2(adjusted[i].amount - cut);
    excess = round2(excess - cut);
  }
  return adjusted.filter(p => p.amount > 0);
}
