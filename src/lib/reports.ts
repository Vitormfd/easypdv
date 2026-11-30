// src/lib/reports.ts
/**
 * Números dos relatórios, com as definições:
 *
 * - Faturamento: vendas válidas (sem canceladas), com o valor depois das
 *   edições, descontos e acréscimos. NÃO entram recebimentos de fiado (a venda
 *   já foi contada quando foi feita) nem saldos importados de clientes.
 * - Recebido: dinheiro, PIX e cartão que entraram: das vendas e dos
 *   recebimentos de fiado.
 * - Lucro bruto: faturamento menos o custo das mercadorias, usando o custo
 *   gravado na venda. Vendas antigas, sem custo gravado, usam o custo atual
 *   do produto (contadas em `itemsWithCurrentCost`).
 * - Ticket médio: faturamento ÷ número de vendas.
 */
import type { PaymentEntry, PaymentMethod, Sale, SaleItem } from '@/types/pdv';

export interface ReportHelpers {
  /** Itens que valem para a venda (depois das edições). */
  items: (sale: Sale) => SaleItem[];
  /** Total que vale para a venda (depois das edições). */
  total: (sale: Sale) => number;
  /** Pagamentos que valem para a venda (depois das edições). */
  payments: (sale: Sale) => PaymentEntry[];
  /** Custo atual do produto, para vendas sem custo gravado. */
  currentCost: (productId: string) => number | undefined;
}

export interface ProductLine {
  productId: string;
  name: string;
  quantity: number;
  revenue: number;
  cost: number;
  profit: number;
}

export interface SalesReport {
  revenue: number;
  salesCount: number;
  averageTicket: number;
  received: number;
  receivedFromSales: number;
  receivedFromDebts: number;
  debtPaymentsCount: number;
  fiadoGiven: number;
  /** Todos os descontos: da venda, do item e das promoções. */
  discounts: number;
  /** Parte dos descontos que veio de promoções. */
  promotionDiscounts: number;
  surcharges: number;
  cogs: number;
  grossProfit: number;
  margin: number;
  itemsWithCurrentCost: number;
  byPayment: Partial<Record<PaymentMethod, number>>;
  /** Por produto, do maior faturamento para o menor (sem débito manual e saldo importado). */
  products: ProductLine[];
  /** Faturamento por dia (AAAA-MM-DD, horário local). */
  daily: { date: string; revenue: number }[];
  /** Faturamento por hora do dia (0 a 23). */
  hourly: number[];
}

/** Itens que não são produtos de verdade. */
const NON_PRODUCT_IDS = new Set(['import', 'manual_debt']);

const round2 = (value: number) => Math.round(value * 100) / 100;

export function isImportSale(sale: Sale): boolean {
  return (sale.items ?? []).some(item => item.productId === 'import');
}

export function isDebtPaymentSale(sale: Sale): boolean {
  if (sale.isDebtPayment) return true;
  const payments = sale.payments ?? [];
  const hasFiado = payments.some(p => p.method === 'fiado') || (sale.fiadoAmount ?? 0) > 0 || sale.paymentMethod === 'fiado';
  return !hasFiado && (sale.items?.length ?? 0) === 0 && !!sale.customerId && sale.total > 0;
}

function localDateKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function buildSalesReport(sales: Sale[], helpers: ReportHelpers): SalesReport {
  let revenue = 0;
  let salesCount = 0;
  let receivedFromSales = 0;
  let receivedFromDebts = 0;
  let debtPaymentsCount = 0;
  let fiadoGiven = 0;
  let discounts = 0;
  let promotionDiscounts = 0;
  let surcharges = 0;
  let cogs = 0;
  let itemsWithCurrentCost = 0;
  const byPayment: Partial<Record<PaymentMethod, number>> = {};
  const products = new Map<string, ProductLine>();
  const daily = new Map<string, number>();
  const hourly = Array.from({ length: 24 }, () => 0);

  for (const sale of sales) {
    if (sale.status === 'cancelled') continue;

    if (isDebtPaymentSale(sale)) {
      const received = helpers.payments(sale)
        .filter(p => p.method !== 'fiado')
        .reduce((acc, p) => acc + p.amount, 0);
      if (received > 0) {
        receivedFromDebts += received;
        debtPaymentsCount += 1;
      }
      continue;
    }
    if (isImportSale(sale)) continue;

    const total = helpers.total(sale);
    if (total <= 0.004) continue;
    const items = helpers.items(sale);
    const itemsTotal = items.reduce((acc, item) => acc + item.subtotal, 0);
    // Desconto e acréscimo da venda são divididos entre os itens, proporcionalmente.
    const factor = itemsTotal > 0 ? total / itemsTotal : 0;

    revenue += total;
    salesCount += 1;
    discounts += sale.discountAmount ?? 0;
    surcharges += sale.surchargeAmount ?? 0;

    for (const payment of helpers.payments(sale)) {
      byPayment[payment.method] = (byPayment[payment.method] ?? 0) + payment.amount;
      if (payment.method === 'fiado') fiadoGiven += payment.amount;
      else receivedFromSales += payment.amount;
    }

    for (const item of items) {
      const gross = item.quantity * item.unitPrice;
      if (gross > item.subtotal) discounts += gross - item.subtotal;
      promotionDiscounts += item.promoDiscount ?? 0;
      if (NON_PRODUCT_IDS.has(item.productId)) continue;

      let unitCost = item.unitCost;
      if (unitCost === undefined) {
        unitCost = helpers.currentCost(item.productId) ?? 0;
        itemsWithCurrentCost += 1;
      }
      const cost = unitCost * item.quantity;
      const itemRevenue = item.subtotal * factor;
      cogs += cost;

      const line = products.get(item.productId) ?? {
        productId: item.productId, name: item.productName, quantity: 0, revenue: 0, cost: 0, profit: 0,
      };
      line.quantity += item.quantity;
      line.revenue += itemRevenue;
      line.cost += cost;
      line.profit += itemRevenue - cost;
      products.set(item.productId, line);
    }

    const date = new Date(sale.createdAt);
    if (Number.isFinite(date.getTime())) {
      const key = localDateKey(date);
      daily.set(key, (daily.get(key) ?? 0) + total);
      hourly[date.getHours()] += total;
    }
  }

  const grossProfit = revenue - cogs;
  return {
    revenue: round2(revenue),
    salesCount,
    averageTicket: salesCount > 0 ? round2(revenue / salesCount) : 0,
    received: round2(receivedFromSales + receivedFromDebts),
    receivedFromSales: round2(receivedFromSales),
    receivedFromDebts: round2(receivedFromDebts),
    debtPaymentsCount,
    fiadoGiven: round2(fiadoGiven),
    discounts: round2(discounts),
    promotionDiscounts: round2(promotionDiscounts),
    surcharges: round2(surcharges),
    cogs: round2(cogs),
    grossProfit: round2(grossProfit),
    margin: revenue > 0 ? (grossProfit / revenue) * 100 : 0,
    itemsWithCurrentCost,
    byPayment,
    products: [...products.values()]
      .map(line => ({ ...line, revenue: round2(line.revenue), cost: round2(line.cost), profit: round2(line.profit) }))
      .sort((a, b) => b.revenue - a.revenue),
    daily: [...daily.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, value]) => ({ date, revenue: round2(value) })),
    hourly: hourly.map(round2),
  };
}
