import type {
  Product,
  Sale,
  Customer,
  DebtPayment,
  StockEntry,
  SaleAdjustment,
  CashRegister,
  PaymentEntry,
  StockMovement,
  StockMovementOrigin,
  ProductUnit,
} from '@/types/pdv';
import { initializeSync, repairLocalSalesMissingItems } from './supabase/sync';
import { PERSISTED_KEYS, storage } from './persist';
import {
  collectOverlayEntries,
  enqueue,
  enqueueMany,
  flushOutbox,
  getOutboxStatus,
  removePendingEntries,
  type OutboxEntry,
  type OutboxOp,
  roundQty,
  sumDebtDeltas,
  getPendingEntries,
  type OutboxEffects,
} from './outbox';
import { getDebtSnapshot, getLocalOnly, isLocalOnly, removeLocalOnly } from './sync-state';
import type { ReportHelpers } from './reports';
import { isLegacyId, newUuid, normalizeName, planLegacyRecords, remapDeep, type CandidateIds, type LegacyPlan } from './legacy-ids';
import {
  buildCreditStatement,
  clampDueDay,
  DEFAULT_CREDIT_RULES,
  MAX_LATE_FEE_PERCENT,
  type CreditEntry,
  type CreditRules,
  type CreditSummary,
} from './credit-statement';

// Inicializa sync em background
initializeSync();

/**
 * Leitura com cache: a lista só é convertida de novo quando o texto salvo
 * muda. Devolve uma cópia rasa para quem chamar poder alterar a lista.
 */
const parseCache = new Map<string, { raw: string; value: unknown[] }>();

function get<T>(key: string): T[] {
  const raw = storage.getItem(key);
  if (!raw) return [];
  const cached = parseCache.get(key);
  if (cached && cached.raw === raw) return cached.value.slice() as T[];
  try {
    const parsed = JSON.parse(raw);
    const value = Array.isArray(parsed) ? parsed : [];
    parseCache.set(key, { raw, value });
    return value.slice() as T[];
  } catch {
    return [];
  }
}

function set<T>(key: string, data: T[]) {
  storage.setItem(key, JSON.stringify(data));
}

function emitDataUpdated(key: string) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('pdv:data-updated', { detail: { key } }));
}

/** Sempre UUID: o servidor não aceita outro formato. */
function genId() {
  return newUuid();
}

const round2 = (value: number) => Math.round(value * 100) / 100;

const PRODUCT_ACTIVE_MAP_KEY = 'pdv_product_active_map';

function getProductActiveMap(): Record<string, boolean> {
  try {
    const raw = storage.getItem(PRODUCT_ACTIVE_MAP_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function setProductActiveState(productId: string, isActive: boolean) {
  const map = getProductActiveMap();
  map[productId] = isActive;
  storage.setItem(PRODUCT_ACTIVE_MAP_KEY, JSON.stringify(map));
}

function removeProductActiveState(productId: string) {
  const map = getProductActiveMap();
  delete map[productId];
  storage.setItem(PRODUCT_ACTIVE_MAP_KEY, JSON.stringify(map));
}

// ---- Estoque local ----

/** Variação de estoque por produto para uma lista de itens (sinal -1 = saída). */
function itemStockDeltas(items: Sale['items'], sign: 1 | -1): Record<string, number> {
  const known = new Set(get<Product>('pdv_products').map(p => p.id));
  const deltas: Record<string, number> = {};
  for (const item of items ?? []) {
    if (!known.has(item.productId)) continue;
    deltas[item.productId] = roundQty((deltas[item.productId] ?? 0) + sign * item.quantity);
  }
  return deltas;
}

/** Aplica variações no estoque mostrado neste computador. Pode ficar negativo. */
function applyLocalStockDeltas(deltas: Record<string, number>) {
  const ids = Object.keys(deltas);
  if (ids.length === 0) return;
  const products = get<Product>('pdv_products').map(p =>
    p.id in deltas ? { ...p, stock: roundQty((p.stock ?? 0) + deltas[p.id]) } : p
  );
  set('pdv_products', products);
  emitDataUpdated('pdv_products');
}

function setLocalStock(productId: string, value: number) {
  const products = get<Product>('pdv_products').map(p => p.id === productId ? { ...p, stock: roundQty(value) } : p);
  set('pdv_products', products);
  emitDataUpdated('pdv_products');
}

/**
 * Registros antigos que só existem neste computador (não chegaram ao servidor
 * na versão anterior) e voltam a ser usados: são enviados antes da operação
 * que depende deles.
 */
function ensureProductOnServer(productId: string) {
  if (isLegacyId(productId)) {
    resolveLegacyProductId(productId);
    return;
  }
  if (!isLocalOnly('products', productId)) return;
  const product = getProducts().find(p => p.id === productId);
  if (!product) return;
  enqueue({ type: 'product.create', product, initialStock: product.stock });
  removeLocalOnly('products', [productId]);
}

function ensureCustomerOnServer(customerId: string | undefined) {
  if (customerId && isLegacyId(customerId)) {
    resolveLegacyCustomerId(customerId);
    return;
  }
  if (!customerId || !isLocalOnly('customers', customerId)) return;
  const customer = get<Customer>('pdv_customers').find(c => c.id === customerId);
  if (!customer) return;
  enqueue({ type: 'customer.create', customer });
  removeLocalOnly('customers', [customerId]);
}

// ---- Produtos ----
export function getProducts(): Product[] {
  const products = get<Product>('pdv_products');
  const activeMap = getProductActiveMap();

  return products.map((p) => {
    const fromMap = activeMap[p.id];
    const derivedIsActive = fromMap ?? p.isActive ?? (p.status ? p.status !== 'inactive' : true);
    return {
      ...p,
      isActive: derivedIsActive,
      status: derivedIsActive ? 'active' : 'inactive',
    };
  });
}
export function saveProduct(p: Omit<Product, 'id' | 'createdAt'>): Product {
  const products = getProducts();
  const isActive = p.isActive ?? (p.status ? p.status !== 'inactive' : true);
  const initialStock = roundQty(p.stock || 0);
  const product: Product = {
    ...p,
    stock: initialStock,
    isActive,
    status: isActive ? 'active' : 'inactive',
    id: genId(),
    createdAt: new Date().toISOString()
  };
  products.push(product);
  set('pdv_products', products);
  setProductActiveState(product.id, isActive);
  emitDataUpdated('pdv_products');

  // O produto chega ao servidor com estoque zero; o estoque inicial vira uma
  // movimentação, para o histórico do produto fechar com o saldo.
  enqueue({ type: 'product.create', product: { ...product, stock: 0 }, initialStock: 0 });
  if (initialStock !== 0) {
    queueStockMovement({
      productId: product.id,
      mode: 'delta',
      quantity: initialStock,
      origin: 'inicial',
      reason: 'Estoque inicial',
    });
  }
  return product;
}
/**
 * Procura outro produto com o mesmo código ou código de barras.
 * Retorna a mensagem de erro para mostrar ao usuário, ou null se não houver conflito.
 */
export function findProductConflict(
  fields: { code?: string; barcode?: string },
  excludeId?: string,
  products: Product[] = getProducts()
): string | null {
  const code = fields.code?.trim().toLowerCase();
  const barcode = fields.barcode?.trim();
  for (const p of products) {
    if (p.id === excludeId) continue;
    if (code && p.code?.trim().toLowerCase() === code) {
      return `O código "${fields.code?.trim()}" já é usado por "${p.name}"`;
    }
    if (barcode && p.barcode?.trim() === barcode) {
      return `O código de barras ${barcode} já é usado por "${p.name}"`;
    }
  }
  return null;
}

/** Gera um código numérico de 6 dígitos que ainda não está em uso. */
export function generateProductCode(products: Product[] = getProducts()): string {
  const used = new Set(products.map(p => p.code?.trim()));
  for (let attempt = 0; attempt < 50; attempt++) {
    const code = String(Math.floor(100000 + Math.random() * 900000));
    if (!used.has(code)) return code;
  }
  return Date.now().toString();
}

/**
 * Atualiza o cadastro do produto. O estoque não é mais enviado pronto: se
 * `updates.stock` for diferente do atual, vira um inventário (movimentação
 * registrada com o motivo).
 */
export function updateProduct(id: string, updates: Partial<Product>, stockReason = 'Ajuste na edição do produto') {
  id = resolveLegacyProductId(id);
  const { stock: newStock, ...fields } = updates;
  const current = getProducts().find(p => p.id === id);

  if (Object.keys(fields).length > 0) {
    const products = getProducts().map(p => {
      if (p.id !== id) return p;
      const merged = { ...p, ...fields };
      const isActive = fields.isActive ?? (fields.status ? fields.status !== 'inactive' : (merged.isActive ?? true));
      return {
        ...merged,
        isActive,
        status: isActive ? 'active' : 'inactive',
      } as Product;
    });
    set('pdv_products', products);
    const updated = products.find(p => p.id === id);
    if (updated) {
      setProductActiveState(id, updated.isActive !== false);
    }
    emitDataUpdated('pdv_products');
    if (current) {
      ensureProductOnServer(id);
      enqueue({ type: 'product.update', productId: id, updates: fields });
    }
  }

  if (current && newStock !== undefined && roundQty(newStock) !== roundQty(current.stock)) {
    registerStockMovement({ productId: id, kind: 'inventario', quantity: newStock, reason: stockReason });
  }
}
export function deleteProduct(id: string) {
  set('pdv_products', getProducts().filter(p => p.id !== id));
  removeProductActiveState(id);
  emitDataUpdated('pdv_products');
  if (isLocalOnly('products', id)) {
    removeLocalOnly('products', [id]);
  } else {
    enqueue({ type: 'product.delete', productId: id });
  }
}

// ---- Movimentações de estoque ----

export type StockMovementKind = 'entrada' | 'saida' | 'inventario';

function queueStockMovement(input: Omit<StockMovement, 'id' | 'createdAt'>): StockMovement {
  ensureProductOnServer(input.productId);
  const movement: StockMovement = { ...input, id: genId(), createdAt: new Date().toISOString() };
  const effects: OutboxEffects = movement.mode === 'set'
    ? { stockSet: { productId: movement.productId, value: movement.quantity } }
    : { stockDeltas: { [movement.productId]: movement.quantity } };
  enqueue({ type: 'stock.movement', movement }, effects);
  return movement;
}

/**
 * Entrada, saída (perda, quebra, consumo) ou inventário de um produto.
 * O estoque deste computador muda na hora; o servidor recalcula o saldo.
 */
export function registerStockMovement(input: {
  productId: string;
  kind: StockMovementKind;
  quantity: number;
  reason?: string;
}): StockMovement | null {
  input = { ...input, productId: resolveLegacyProductId(input.productId) };
  const product = getProducts().find(p => p.id === input.productId);
  if (!product) return null;
  ensureProductOnServer(product.id);
  const quantity = roundQty(Math.abs(input.quantity));

  if (input.kind === 'inventario') {
    setLocalStock(product.id, quantity);
    return queueStockMovement({ productId: product.id, mode: 'set', quantity, origin: 'inventario', reason: input.reason });
  }

  const delta = input.kind === 'saida' ? -quantity : quantity;
  if (delta === 0) return null;
  applyLocalStockDeltas({ [product.id]: delta });
  const movement = queueStockMovement({
    productId: product.id,
    mode: 'delta',
    quantity: delta,
    origin: input.kind as StockMovementOrigin,
    reason: input.reason,
  });

  if (input.kind === 'entrada') {
    const entries = getStockEntries();
    entries.push({ id: movement.id, productId: product.id, quantity, createdAt: movement.createdAt });
    set('pdv_stock_entries', entries);
  }
  return movement;
}

/** Movimentações deste computador que ainda não chegaram ao servidor. */
export function getPendingStockMovements(productId: string): StockMovement[] {
  return getPendingEntries()
    .filter(e => e.op.type === 'stock.movement' && e.op.movement.productId === productId)
    .map(e => (e.op as { movement: StockMovement }).movement);
}

// ---- Vendas ----

function getStoredSales(): Sale[] { return get<Sale>('pdv_sales'); }

export function isSaleCancelled(sale: Sale): boolean {
  return sale.status === 'cancelled';
}

/** Vendas válidas (sem as canceladas). Use para totais, caixa e relatórios. */
export function getSales(): Sale[] { return getStoredSales().filter(s => !isSaleCancelled(s)); }

/** Todas as vendas, inclusive canceladas (para históricos). */
export function getAllSales(): Sale[] { return getStoredSales(); }

function insertSale(sale: Sale): Sale {
  sale = resolveLegacySaleRefs(sale);
  ensureCustomerOnServer(sale.customerId);
  if (!sale.isDebtPayment) sale.items?.forEach(item => ensureProductOnServer(item.productId));

  const sales = getStoredSales();
  sales.push(sale);
  set('pdv_sales', sales);

  const stockDeltas = sale.isDebtPayment ? {} : itemStockDeltas(sale.items, -1);
  applyLocalStockDeltas(stockDeltas);

  const debtDeltas: Record<string, number> = {};
  if (sale.customerId && !sale.isDebtPayment) {
    debtDeltas[sale.customerId] = getEffectiveFiadoAmount(sale);
  }
  enqueue({ type: 'sale.finalize', sale, applyStock: true }, { stockDeltas, debtDeltas });
  emitDataUpdated('pdv_sales');
  return sale;
}

export function saveSale(s: Omit<Sale, 'id' | 'createdAt'> & { createdAt?: string }): Sale {
  const sale: Sale = { ...s, id: genId(), createdAt: s.createdAt || new Date().toISOString(), status: 'completed' };
  return insertSale(sale);
}

function isDebtPaymentRecord(sale: Sale): boolean {
  if (sale.isDebtPayment) return true;
  const payments = sale.payments ?? [];
  const hasFiado = payments.some(p => p.method === 'fiado') || (sale.fiadoAmount || 0) > 0 || sale.paymentMethod === 'fiado';
  return !hasFiado && (sale.items?.length ?? 0) === 0 && !!sale.customerId && sale.total > 0;
}

function findDebtPaymentForSale(sale: Sale): DebtPayment | undefined {
  if (!sale.customerId) return undefined;
  const all = getStoredDebtPayments().filter(p => !p.cancelledAt);

  const linked = all.find(p => p.saleId === sale.id);
  if (linked) return linked;

  const paymentMethod = sale.payments?.[0]?.method || sale.paymentMethod;
  const saleTime = new Date(sale.createdAt).getTime();
  if (!Number.isFinite(saleTime)) return undefined;

  const candidates = all.filter(payment => {
    if (payment.customerId !== sale.customerId) return false;
    if (Math.abs(payment.amount - sale.total) >= 0.01) return false;
    if ((payment.paymentMethod || 'dinheiro') !== paymentMethod) return false;

    const paymentTime = new Date(payment.createdAt).getTime();
    if (!Number.isFinite(paymentTime)) return false;

    // Permite pequena diferença de timestamp entre venda espelho e pagamento após sync.
    return Math.abs(paymentTime - saleTime) <= 5 * 60 * 1000;
  });

  if (candidates.length === 0) return undefined;

  return candidates
    .slice()
    .sort((a, b) => {
      const aDiff = Math.abs(new Date(a.createdAt).getTime() - saleTime);
      const bDiff = Math.abs(new Date(b.createdAt).getTime() - saleTime);
      return aDiff - bDiff;
    })[0];
}

/**
 * Cancela a venda (não apaga): guarda o motivo, devolve o estoque e, se for
 * recebimento de fiado, cancela o pagamento. A venda continua no histórico.
 */
export function cancelSale(saleId: string, reason: string): boolean {
  const sales = getStoredSales();
  const sale = sales.find(s => s.id === saleId);
  if (!sale || isSaleCancelled(sale)) return false;

  const cancelledAt = new Date().toISOString();
  const trimmedReason = reason.trim();
  const stockDeltas: Record<string, number> = {};
  const debtDeltas: Record<string, number> = {};
  let debtPaymentId: string | undefined;

  if (isDebtPaymentRecord(sale)) {
    const payment = findDebtPaymentForSale(sale);
    if (payment) {
      debtPaymentId = payment.id;
      debtDeltas[payment.customerId] = payment.amount;
      set('pdv_debt_payments', getStoredDebtPayments().map(p => p.id === payment.id ? { ...p, cancelledAt } : p));
      emitDataUpdated('pdv_debt_payments');
    }
  } else {
    Object.assign(stockDeltas, itemStockDeltas(getLatestSaleItems(sale), 1));
    if (sale.customerId) debtDeltas[sale.customerId] = -getEffectiveFiadoAmount(sale);
  }

  set('pdv_sales', sales.map(s => s.id === saleId
    ? { ...s, status: 'cancelled' as const, cancelledAt, cancelReason: trimmedReason }
    : s));
  applyLocalStockDeltas(stockDeltas);

  // Venda antiga que nunca chegou ao servidor: o cancelamento vai junto quando
  // ela for enviada pela revisão de pendências.
  if (!isLocalOnly('sales', saleId)) {
    enqueue({ type: 'sale.cancel', saleId, reason: trimmedReason, cancelledAt, debtPaymentId }, { stockDeltas, debtDeltas });
  }

  emitDataUpdated('pdv_sales');
  emitDataUpdated('pdv_products');
  emitDataUpdated('pdv_cash_registers');
  return true;
}

// ---- Clientes ----
export function getCustomers(): Customer[] {
  return get<Customer>('pdv_customers')
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' }));
}
export function saveCustomer(c: Omit<Customer, 'id' | 'createdAt'>): Customer {
  const customers = getCustomers();
  const customer: Customer = { ...c, id: genId(), createdAt: new Date().toISOString() };
  customers.push(customer);
  set('pdv_customers', customers);
  emitDataUpdated('pdv_customers');
  enqueue({ type: 'customer.create', customer });
  return customer;
}
export function updateCustomer(id: string, updates: Partial<Customer>) {
  id = resolveLegacyCustomerId(id) ?? id;
  const customers = getCustomers().map(c => c.id === id ? { ...c, ...updates } : c);
  set('pdv_customers', customers);
  emitDataUpdated('pdv_customers');
  if (isLocalOnly('customers', id)) {
    // Envia o cadastro completo, já com a alteração.
    ensureCustomerOnServer(id);
  } else {
    enqueue({ type: 'customer.update', customerId: id, updates });
  }
}

// ---- Pagamentos de dívida ----
function getStoredDebtPayments(): DebtPayment[] { return get<DebtPayment>('pdv_debt_payments'); }

/** Recebimentos válidos (sem os cancelados). */
export function getDebtPayments(): DebtPayment[] { return getStoredDebtPayments().filter(p => !p.cancelledAt); }

export function saveDebtPayment(dp: Omit<DebtPayment, 'id' | 'createdAt'>): DebtPayment {
  dp = { ...dp, customerId: resolveLegacyCustomerId(dp.customerId) ?? dp.customerId };
  ensureCustomerOnServer(dp.customerId);
  const mirrorSaleId = genId();
  const payment: DebtPayment = { ...dp, id: genId(), createdAt: new Date().toISOString(), saleId: mirrorSaleId };
  const payments = getStoredDebtPayments();
  payments.push(payment);
  set('pdv_debt_payments', payments);
  emitDataUpdated('pdv_debt_payments');
  enqueue({ type: 'debt_payment.create', payment }, { debtDeltas: { [payment.customerId]: -payment.amount } });

  // Registra o recebimento na lista de vendas do dia para o caixa bater.
  const customer = getCustomers().find(c => c.id === dp.customerId);
  const paymentMethod = dp.paymentMethod || 'dinheiro';
  insertSale({
    id: mirrorSaleId,
    items: [],
    total: dp.amount,
    payments: [{ method: paymentMethod, amount: dp.amount }],
    paymentMethod,
    customerId: dp.customerId,
    customerName: customer?.name,
    fiadoAmount: 0,
    isDebtPayment: true,
    createdAt: payment.createdAt,
    status: 'completed',
  });

  return payment;
}

// ---- Entradas de estoque ----
export function getStockEntries(): StockEntry[] { return get<StockEntry>('pdv_stock_entries'); }
export function saveStockEntry(se: Omit<StockEntry, 'id' | 'createdAt'>): StockEntry | null {
  const movement = registerStockMovement({ productId: se.productId, kind: 'entrada', quantity: se.quantity });
  return movement ? { id: movement.id, productId: se.productId, quantity: se.quantity, createdAt: movement.createdAt } : null;
}

// ---- Ajustes de venda ----

/** Índice de ajustes por venda (mais recente primeiro), refeito só quando os dados mudam. */
let adjustmentIndex: { raw: string | null; bySale: Map<string, SaleAdjustment[]> } = { raw: null, bySale: new Map() };

function getAdjustmentIndex(): Map<string, SaleAdjustment[]> {
  const raw = storage.getItem('pdv_sale_adjustments');
  if (adjustmentIndex.raw === raw && raw !== null) return adjustmentIndex.bySale;
  const bySale = new Map<string, SaleAdjustment[]>();
  for (const adjustment of get<SaleAdjustment>('pdv_sale_adjustments')) {
    const list = bySale.get(adjustment.saleId);
    if (list) list.push(adjustment);
    else bySale.set(adjustment.saleId, [adjustment]);
  }
  for (const list of bySale.values()) {
    list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }
  adjustmentIndex = { raw, bySale };
  return bySale;
}

function getLatestAdjustment(saleId: string): SaleAdjustment | undefined {
  return getAdjustmentIndex().get(saleId)?.[0];
}

export function getSaleAdjustments(): SaleAdjustment[] { return get<SaleAdjustment>('pdv_sale_adjustments'); }
export function getAdjustmentsForSale(saleId: string): SaleAdjustment[] {
  return getAdjustmentIndex().get(saleId)?.slice() ?? [];
}
export function saveSaleAdjustment(adj: Omit<SaleAdjustment, 'id' | 'createdAt'>): SaleAdjustment {
  const sale = getStoredSales().find(s => s.id === adj.saleId);
  if (sale && !isLocalOnly('sales', sale.id)) {
    adj = { ...adj, items: adj.items.map(item => ({ ...item, productId: resolveLegacyProductId(item.productId) })) };
    adj.items.forEach(item => ensureProductOnServer(item.productId));
  }
  const lastItems = sale ? getLatestSaleItems(sale) : [];
  const previousFiado = sale ? getEffectiveFiadoAmount(sale) : 0;

  const adjustments = getSaleAdjustments();
  const adjustment: SaleAdjustment = { ...adj, id: genId(), createdAt: new Date().toISOString() };
  adjustments.push(adjustment);
  set('pdv_sale_adjustments', adjustments);

  const stockDeltas: Record<string, number> = {};
  const debtDeltas: Record<string, number> = {};
  if (sale && !sale.isDebtPayment) {
    // Devolve os itens anteriores e baixa os novos: o estoque muda só pela diferença.
    const before = itemStockDeltas(lastItems, 1);
    const after = itemStockDeltas(getLatestSaleItems(sale), -1);
    for (const [productId, delta] of [...Object.entries(before), ...Object.entries(after)]) {
      stockDeltas[productId] = roundQty((stockDeltas[productId] ?? 0) + delta);
    }
    applyLocalStockDeltas(stockDeltas);
    if (sale.customerId) debtDeltas[sale.customerId] = getEffectiveFiadoAmount(sale) - previousFiado;
  }

  if (!isLocalOnly('sales', adj.saleId)) {
    enqueue({ type: 'sale.adjust', adjustment, applyStock: true }, { stockDeltas, debtDeltas });
  }
  emitDataUpdated('pdv_sale_adjustments');
  return adjustment;
}

type SaleItem = Sale['items'][number];

/** Get the effective items for a sale considering its latest adjustment */
export function getLatestSaleItems(sale: Sale): SaleItem[] {
  const latest = getLatestAdjustment(sale.id);
  if (!latest) return sale.items ?? [];
  const adjustmentItems = latest.items ?? [];
  // Ajuste sem itens no remoto não deve apagar os itens originais da venda.
  if (adjustmentItems.length === 0) return sale.items ?? [];
  return adjustmentItems;
}

/** Resolve o nome exibido de um item (histórico não depende do estoque atual). */
export function resolveSaleItemName(item: SaleItem): string {
  const stored = item.productName?.trim();
  if (stored) return stored;
  const product = getProducts().find(p => p.id === item.productId);
  if (product?.name?.trim()) return product.name;
  return 'Produto removido';
}

/** Itens efetivos da venda com nomes resolvidos para exibição. */
export function getEffectiveSaleItems(sale: Sale): SaleItem[] {
  return getLatestSaleItems(sale).map(item => ({
    ...item,
    productName: resolveSaleItemName(item),
  }));
}

/** Recupera itens de vendas antigas a partir do Supabase. */
export { repairLocalSalesMissingItems };

/** Get the effective total for a sale considering adjustments */
export function getEffectiveSaleTotal(sale: Sale): number {
  const latest = getLatestAdjustment(sale.id);
  return latest ? latest.newTotal : sale.total;
}

/** Get effective payments for a sale considering latest adjustment */
export function getEffectiveSalePayments(sale: Sale): PaymentEntry[] {
  const basePayments = sale.payments?.length
    ? sale.payments
    : [{ method: sale.paymentMethod, amount: sale.total }];

  const latest = getLatestAdjustment(sale.id);
  if (!latest) return basePayments;

  const adjustedTotal = latest.payments.reduce((acc, p) => acc + p.amount, 0);

  // Formato novo: payments do ajuste representam o pagamento final da venda.
  if (Math.abs(adjustedTotal - latest.newTotal) < 0.01) {
    return latest.payments;
  }

  // Formato legado: fallback para pagamentos originais.
  return basePayments;
}

function getBaseFiadoAmount(sale: Sale): number {
  if (sale.fiadoAmount != null) return sale.fiadoAmount;
  if (sale.payments?.length) {
    return sale.payments
      .filter(p => p.method === 'fiado')
      .reduce((acc, p) => acc + p.amount, 0);
  }
  if (sale.paymentMethod === 'fiado') return sale.total;
  return 0;
}

function getEffectiveFiadoAmount(sale: Sale): number {
  const baseFiado = getBaseFiadoAmount(sale);
  const latest = getLatestAdjustment(sale.id);
  if (!latest) return baseFiado;

  const adjustmentTotal = latest.payments.reduce((acc, p) => acc + p.amount, 0);
  const adjustmentFiado = latest.payments
    .filter(p => p.method === 'fiado')
    .reduce((acc, p) => acc + p.amount, 0);

  // Novo formato: payments representa o total final da venda ajustada.
  if (Math.abs(adjustmentTotal - latest.newTotal) < 0.01) {
    return adjustmentFiado;
  }

  // Formato legado: payments representa apenas a diferença do ajuste.
  const deltaFiado = latest.payments.reduce((acc, p) => {
    if (p.method === 'fiado') return acc + p.amount;
    return acc - p.amount;
  }, 0);

  return Math.max(0, +(baseFiado + deltaFiado).toFixed(2));
}

// ---- Registros que só existem neste computador ----

export interface LocalOnlySummary {
  products: Product[];
  customers: Customer[];
  sales: Sale[];
  debtPayments: DebtPayment[];
  adjustments: SaleAdjustment[];
  total: number;
}

/** Registros antigos que nunca chegaram ao servidor (ou foram apagados lá pela versão anterior). */
export function getLocalOnlySummary(): LocalOnlySummary {
  const ids = getLocalOnly();
  const pick = <T extends { id: string }>(list: T[], wanted: string[]) => {
    const set = new Set(wanted);
    return list.filter(item => set.has(item.id));
  };
  const summary = {
    products: pick(get<Product>('pdv_products'), ids.products),
    customers: pick(get<Customer>('pdv_customers'), ids.customers),
    sales: pick(getStoredSales(), ids.sales).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    debtPayments: pick(getStoredDebtPayments(), ids.debtPayments),
    adjustments: pick(getSaleAdjustments(), ids.adjustments).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
  };
  return {
    ...summary,
    total: summary.products.length + summary.customers.length + summary.sales.length
      + summary.debtPayments.length + summary.adjustments.length,
  };
}

// ---- Registros com código antigo ----

const EMPTY_CANDIDATES = (): CandidateIds => ({ products: [], customers: [], sales: [], debtPayments: [], adjustments: [] });
const CANDIDATE_KINDS = ['products', 'customers', 'sales', 'debtPayments', 'adjustments'] as const;

/** Cadastro com código antigo que ficou parado na fila (o servidor recusa o código). */
function isQueuedLegacyCreate(entry: OutboxEntry): boolean {
  return (entry.op.type === 'product.create' && isLegacyId(entry.op.product.id))
    || (entry.op.type === 'customer.create' && isLegacyId(entry.op.customer.id));
}

/** Registros que só existem aqui, mais os cadastros de código antigo parados na fila. */
function getUploadCandidates(): CandidateIds {
  const local = getLocalOnly();
  const candidates: CandidateIds = { ...EMPTY_CANDIDATES(), ...local };
  for (const entry of getPendingEntries()) {
    if (!isQueuedLegacyCreate(entry)) continue;
    if (entry.op.type === 'product.create' && !candidates.products.includes(entry.op.product.id)) {
      candidates.products = [...candidates.products, entry.op.product.id];
    }
    if (entry.op.type === 'customer.create' && !candidates.customers.includes(entry.op.customer.id)) {
      candidates.customers = [...candidates.customers, entry.op.customer.id];
    }
  }
  return candidates;
}

function codeGenerator(used: Set<string>): string {
  for (let attempt = 0; attempt < 200; attempt++) {
    const code = String(Math.floor(100000 + Math.random() * 900000));
    if (!used.has(code)) return code;
  }
  return Date.now().toString();
}

function buildLegacyPlan(candidates: CandidateIds, only?: { kind: 'products' | 'customers'; id: string }): LegacyPlan {
  const pick = <T extends { id: string }>(list: T[], kind: keyof CandidateIds) => {
    if (!only) return list;
    if (only.kind !== kind) return [];
    const others = new Set(candidates[kind]);
    return list.filter(item => item.id === only.id || !others.has(item.id));
  };
  return planLegacyRecords({
    products: pick(get<Product>('pdv_products'), 'products'),
    customers: pick(get<Customer>('pdv_customers'), 'customers'),
    sales: pick(getStoredSales(), 'sales'),
    debtPayments: pick(getStoredDebtPayments(), 'debtPayments'),
    adjustments: pick(getSaleAdjustments(), 'adjustments'),
    candidates: only ? { ...EMPTY_CANDIDATES(), [only.kind]: [only.id] } : candidates,
  }, codeGenerator);
}

/**
 * Aplica o plano neste computador: tira as cópias de registros que já estão
 * no servidor e troca os códigos antigos em todos os dados guardados (vendas,
 * itens, fila de envio, estoque...).
 */
function applyLegacyPlan(plan: LegacyPlan) {
  for (const kind of CANDIDATE_KINDS) removeLocalOnly(kind, plan.drop[kind]);

  const without = <T extends { id: string }>(list: T[], ids: string[]) => {
    const remove = new Set(ids);
    return list.filter(item => !remove.has(item.id));
  };
  if (plan.drop.products.length) {
    set('pdv_products', without(get<Product>('pdv_products'), plan.drop.products));
    plan.drop.products.forEach(removeProductActiveState);
  }
  if (plan.drop.customers.length) set('pdv_customers', without(get<Customer>('pdv_customers'), plan.drop.customers));
  if (plan.drop.sales.length) set('pdv_sales', without(getStoredSales(), plan.drop.sales));
  if (plan.drop.adjustments.length) set('pdv_sale_adjustments', without(getSaleAdjustments(), plan.drop.adjustments));
  if (plan.drop.debtPayments.length) set('pdv_debt_payments', without(getStoredDebtPayments(), plan.drop.debtPayments));
  if (plan.newProductCodes.size) {
    set('pdv_products', get<Product>('pdv_products').map(p => plan.newProductCodes.has(p.id) ? { ...p, code: plan.newProductCodes.get(p.id)! } : p));
  }

  if (plan.idMap.size) {
    for (const key of PERSISTED_KEYS) {
      const raw = storage.getItem(key);
      if (!raw) continue;
      try {
        const { value, changed } = remapDeep(JSON.parse(raw), plan.idMap);
        if (changed) storage.setItem(key, JSON.stringify(value));
      } catch {
        // Valor que não é JSON: não tem códigos de registro.
      }
    }
  }
  creditCache = null;
  ['pdv_products', 'pdv_customers', 'pdv_sales', 'pdv_sale_adjustments', 'pdv_debt_payments', 'pdv_stock_entries'].forEach(emitDataUpdated);
}

/**
 * Produto ou cliente com código antigo usado agora (numa venda, edição...):
 * passa a usar o código do servidor (se já existe lá) ou um código novo, que
 * é enviado. Devolve o código que vale.
 */
function adoptLegacyRecord(kind: 'products' | 'customers', id: string): string {
  const exists = kind === 'products'
    ? get<Product>('pdv_products').some(p => p.id === id)
    : get<Customer>('pdv_customers').some(c => c.id === id);
  if (!exists) return id;

  const plan = buildLegacyPlan(getUploadCandidates(), { kind, id });
  removePendingEntries(entry => isQueuedLegacyCreate(entry)
    && (entry.op.type === 'product.create' ? entry.op.product.id : entry.op.type === 'customer.create' ? entry.op.customer.id : '') === id);
  applyLegacyPlan(plan);

  const finalId = plan.idMap.get(id) ?? id;
  if (plan.send[kind].includes(finalId)) {
    if (kind === 'products') {
      const product = getProducts().find(p => p.id === finalId);
      if (product) enqueue({ type: 'product.create', product, initialStock: product.stock });
    } else {
      const customer = get<Customer>('pdv_customers').find(c => c.id === finalId);
      if (customer) enqueue({ type: 'customer.create', customer });
    }
    removeLocalOnly(kind, [finalId]);
  }
  return finalId;
}

function resolveLegacyProductId(productId: string): string {
  return isLegacyId(productId) ? adoptLegacyRecord('products', productId) : productId;
}

function resolveLegacyCustomerId(customerId: string | undefined): string | undefined {
  return customerId && isLegacyId(customerId) ? adoptLegacyRecord('customers', customerId) : customerId;
}

function resolveLegacySaleRefs(sale: Sale): Sale {
  const needsCustomer = isLegacyId(sale.customerId);
  const needsItems = !sale.isDebtPayment && (sale.items ?? []).some(item => isLegacyId(item.productId));
  if (!needsCustomer && !needsItems) return sale;
  return {
    ...sale,
    customerId: resolveLegacyCustomerId(sale.customerId),
    items: needsItems ? sale.items.map(item => ({ ...item, productId: resolveLegacyProductId(item.productId) })) : sale.items,
  };
}

export interface LocalOnlyUploadPreview {
  /** Vão para o servidor (com código novo quando o antigo não serve). */
  send: { products: number; customers: number; sales: number; salesTotal: number; debtPayments: number; adjustments: number };
  /** Cópias de registros que já estão no servidor: são unificadas, sem envio. */
  duplicates: { products: number; customers: number; sales: number; debtPayments: number; adjustments: number };
  /** Registros que recebem um código novo. */
  renamed: number;
  total: number;
}

/** O que o envio vai fazer, sem mudar nada. */
export function getLocalOnlyUploadPreview(): LocalOnlyUploadPreview {
  const plan = buildLegacyPlan(getUploadCandidates());
  const salesById = new Map(getStoredSales().map(s => [s.id, s]));
  const reverse = new Map([...plan.idMap].map(([from, to]) => [to, from]));
  const salesTotal = plan.send.sales.reduce((acc, id) => {
    const sale = salesById.get(id) ?? salesById.get(reverse.get(id) ?? '');
    return acc + (sale && !sale.isDebtPayment ? getEffectiveSaleTotal(sale) : 0);
  }, 0);
  const renamed = [...plan.idMap.values()].filter(id => CANDIDATE_KINDS.some(kind => plan.send[kind].includes(id))).length;
  const send = {
    products: plan.send.products.length,
    customers: plan.send.customers.length,
    sales: plan.send.sales.length,
    salesTotal: round2(salesTotal),
    debtPayments: plan.send.debtPayments.length,
    adjustments: plan.send.adjustments.length,
  };
  const duplicates = {
    products: plan.drop.products.length,
    customers: plan.drop.customers.length,
    sales: plan.drop.sales.length,
    debtPayments: plan.drop.debtPayments.length,
    adjustments: plan.drop.adjustments.length,
  };
  return {
    send,
    duplicates,
    renamed,
    total: send.products + send.customers + send.sales + send.debtPayments + send.adjustments
      + duplicates.products + duplicates.customers + duplicates.sales + duplicates.debtPayments + duplicates.adjustments,
  };
}

interface PreparedOp {
  kind: keyof CandidateIds;
  id: string;
  op: OutboxOp;
  effects?: OutboxEffects;
}

/**
 * Unifica as cópias, troca os códigos antigos e monta as operações de envio,
 * na ordem certa (cadastros antes das vendas). O estoque já foi descontado
 * pela versão anterior, então vendas e edições antigas não mexem no estoque
 * do servidor.
 */
function prepareLocalOnlyOps(): PreparedOp[] {
  const plan = buildLegacyPlan(getUploadCandidates());
  removePendingEntries(isQueuedLegacyCreate);
  applyLegacyPlan(plan);

  const pick = <T extends { id: string }>(list: T[], ids: string[]) => {
    const wanted = new Set(ids);
    return list.filter(item => wanted.has(item.id));
  };
  const ops: PreparedOp[] = [];
  for (const product of pick(getProducts(), plan.send.products)) {
    ops.push({ kind: 'products', id: product.id, op: { type: 'product.create', product, initialStock: product.stock } });
  }
  for (const customer of pick(get<Customer>('pdv_customers'), plan.send.customers)) {
    ops.push({ kind: 'customers', id: customer.id, op: { type: 'customer.create', customer } });
  }
  const sales = pick(getStoredSales(), plan.send.sales).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const sale of sales) {
    const cancelled = isSaleCancelled(sale);
    const debtDeltas: Record<string, number> = {};
    if (sale.customerId && !sale.isDebtPayment && !cancelled) {
      debtDeltas[sale.customerId] = getEffectiveFiadoAmount(sale);
    }
    ops.push({ kind: 'sales', id: sale.id, op: { type: 'sale.finalize', sale: { ...sale, status: 'completed' }, applyStock: false }, effects: { debtDeltas } });
    if (cancelled) {
      ops.push({
        kind: 'sales',
        id: sale.id,
        op: {
          type: 'sale.cancel',
          saleId: sale.id,
          reason: sale.cancelReason || 'Cancelada antes do envio',
          cancelledAt: sale.cancelledAt || new Date().toISOString(),
        },
      });
    }
  }
  const adjustments = pick(getSaleAdjustments(), plan.send.adjustments).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const adjustment of adjustments) {
    ops.push({ kind: 'adjustments', id: adjustment.id, op: { type: 'sale.adjust', adjustment, applyStock: false } });
  }
  for (const payment of pick(getStoredDebtPayments(), plan.send.debtPayments)) {
    ops.push({
      kind: 'debtPayments',
      id: payment.id,
      op: { type: 'debt_payment.create', payment },
      effects: payment.cancelledAt ? {} : { debtDeltas: { [payment.customerId]: -payment.amount } },
    });
  }
  return ops;
}

function queuePrepared(ops: PreparedOp[]): OutboxEntry[] {
  // Primeiro tira da lista "só local" (que já somava esses registros na
  // dívida); a partir daqui o efeito na dívida vem pela fila.
  const byKind = EMPTY_CANDIDATES();
  for (const item of ops) byKind[item.kind].push(item.id);
  for (const kind of CANDIDATE_KINDS) removeLocalOnly(kind, byKind[kind]);
  return enqueueMany(ops.map(({ op, effects }) => ({ op, effects })));
}

/** Põe na fila, de uma vez, todos os registros que só existem aqui. */
export function sendLocalOnlyRecords() {
  queuePrepared(prepareLocalOnlyOps());
}

export interface LocalOnlyUploadResult {
  ok: boolean;
  sent: number;
  total: number;
  error?: string;
}

const UPLOAD_BATCH_SIZE = 100;

/**
 * Espera os itens chegarem ao servidor. Para quando todos foram, quando algum
 * falhou, quando a conexão caiu ou depois de 1 minuto sem nenhum avanço.
 */
async function waitForEntries(ids: Set<string>): Promise<OutboxEntry[]> {
  let left = getPendingEntries().filter(e => ids.has(e.id));
  let idleRounds = 0;
  while (left.length > 0) {
    await flushOutbox({ force: true });
    const now = getPendingEntries().filter(e => ids.has(e.id));
    if (now.length === 0 || now.some(e => e.lastError)) return now;
    const state = getOutboxStatus().state;
    if (state === 'offline' || state === 'logged_out' || state === 'migration') return now;
    idleRounds = now.length < left.length ? 0 : idleRounds + 1;
    if (idleRounds > 120) return now;
    left = now;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  return left;
}

/**
 * Envia os registros que só existem aqui em lotes, esperando cada lote chegar
 * ao servidor antes do próximo (a fila não fica enorme e o caixa continua
 * rápido). Se algo falhar, para: o que não foi enviado continua guardado e
 * pode ser enviado depois.
 */
export async function uploadLocalOnlyRecords(onProgress?: (sent: number, total: number) => void): Promise<LocalOnlyUploadResult> {
  const ops = prepareLocalOnlyOps();
  const total = ops.length;
  let sent = 0;
  onProgress?.(0, total);
  let next = 0;
  while (next < ops.length) {
    let end = Math.min(next + UPLOAD_BATCH_SIZE, ops.length);
    // Uma venda e seu cancelamento ficam no mesmo lote.
    while (end < ops.length && ops[end].op.type === 'sale.cancel') end++;
    const entries = queuePrepared(ops.slice(next, end));
    next = end;
    const left = await waitForEntries(new Set(entries.map(e => e.id)));
    sent += entries.length - left.length;
    onProgress?.(sent, total);
    if (left.length > 0) {
      const state = getOutboxStatus().state;
      const failed = left.find(e => e.lastError);
      const error = failed?.lastError
        ?? (state === 'offline' ? 'Sem conexão com o servidor' : state === 'logged_out' ? 'Sessão expirada: entre de novo' : 'Envio parado: há itens esperando na fila');
      return { ok: false, sent, total, error };
    }
  }
  return { ok: true, sent, total };
}

/** Remove deste computador os registros que só existem aqui. */
export function discardLocalOnlyRecords() {
  const ids = getLocalOnly();
  const without = <T extends { id: string }>(list: T[], wanted: string[]) => {
    const remove = new Set(wanted);
    return list.filter(item => !remove.has(item.id));
  };
  if (ids.products.length) set('pdv_products', without(get<Product>('pdv_products'), ids.products));
  if (ids.customers.length) set('pdv_customers', without(get<Customer>('pdv_customers'), ids.customers));
  if (ids.sales.length) set('pdv_sales', without(getStoredSales(), ids.sales));
  if (ids.adjustments.length) set('pdv_sale_adjustments', without(getSaleAdjustments(), ids.adjustments));
  if (ids.debtPayments.length) set('pdv_debt_payments', without(getStoredDebtPayments(), ids.debtPayments));
  removeLocalOnly('products', ids.products);
  removeLocalOnly('customers', ids.customers);
  removeLocalOnly('sales', ids.sales);
  removeLocalOnly('adjustments', ids.adjustments);
  removeLocalOnly('debtPayments', ids.debtPayments);
  ['pdv_products', 'pdv_customers', 'pdv_sales', 'pdv_sale_adjustments', 'pdv_debt_payments'].forEach(emitDataUpdated);
}

// ---- Produtos juntados por engano ----

/**
 * Produto que existe nas vendas com um nome, mas cujo item aponta para outro
 * produto, de nome diferente. Acontecia quando o envio dos registros antigos
 * juntava produtos só por terem o mesmo código.
 */
export interface MergedProductCandidate {
  /** Nome normalizado (identifica o candidato). */
  key: string;
  /** Nome como aparece na venda mais recente. */
  name: string;
  mergedIntoName: string;
  mergedIntoCode: string;
  sales: number;
  lastSaleAt: string;
  price: number;
  cost?: number;
  unit: ProductUnit;
  /** Nome parecido com o do produto em que foi juntado: pode ser o mesmo produto com outro nome. */
  similar: boolean;
}

const NON_PRODUCT_ITEM_IDS = new Set(['manual_debt', 'import']);

/** Item de venda que aponta para um produto de outro nome (e nenhum produto tem o nome do item). */
function mergedItemKey(item: { productId: string; productName: string }, byId: Map<string, Product>, names: Set<string>): string | null {
  if (NON_PRODUCT_ITEM_IDS.has(item.productId)) return null;
  const product = byId.get(item.productId);
  const key = normalizeName(item.productName);
  if (!product || !key || names.has(key) || normalizeName(product.name) === key) return null;
  return key;
}

export function findMergedProducts(): MergedProductCandidate[] {
  const products = getProducts();
  const byId = new Map(products.map(p => [p.id, p]));
  const names = new Set(products.map(p => normalizeName(p.name)));
  const found = new Map<string, MergedProductCandidate & { into: Map<string, number> }>();

  for (const sale of getStoredSales()) {
    if (sale.isDebtPayment) continue;
    for (const item of sale.items ?? []) {
      const key = mergedItemKey(item, byId, names);
      if (!key) continue;
      let entry = found.get(key);
      if (!entry) {
        entry = {
          key, name: item.productName.trim(), mergedIntoName: '', mergedIntoCode: '',
          sales: 0, lastSaleAt: '', price: item.unitPrice, unit: 'un', similar: false, into: new Map(),
        };
        found.set(key, entry);
      }
      entry.sales += 1;
      entry.into.set(item.productId, (entry.into.get(item.productId) ?? 0) + 1);
      if (!Number.isInteger(Number(item.quantity))) entry.unit = 'kg';
      if ((sale.createdAt ?? '') >= entry.lastSaleAt) {
        entry.lastSaleAt = sale.createdAt ?? '';
        entry.name = item.productName.trim();
        entry.price = Number(item.unitPrice) || 0;
        if (item.unitCost !== undefined) entry.cost = Number(item.unitCost) || 0;
      }
    }
  }

  return [...found.values()].map(({ into, ...entry }) => {
    const mainId = [...into].sort((a, b) => b[1] - a[1])[0][0];
    const target = byId.get(mainId)!;
    const firstWord = (s: string) => normalizeName(s).split(' ')[0];
    return {
      ...entry,
      mergedIntoName: target.name,
      mergedIntoCode: target.code,
      similar: firstWord(target.name) === firstWord(entry.name),
    };
  }).sort((a, b) => b.sales - a.sales);
}

/**
 * Recria os produtos escolhidos (código novo, estoque zero, último preço de
 * venda) e faz as vendas deste computador apontarem para eles de novo.
 * Devolve quantos foram recriados.
 */
export function recoverMergedProducts(keys: string[]): number {
  const wanted = new Set(keys);
  const candidates = findMergedProducts().filter(c => wanted.has(c.key));
  if (candidates.length === 0) return 0;

  // Quem aponta para onde é decidido antes de criar os produtos novos.
  const before = getProducts();
  const byId = new Map(before.map(p => [p.id, p]));
  const names = new Set(before.map(p => normalizeName(p.name)));

  const newIds = new Map<string, string>();
  for (const candidate of candidates) {
    const product = saveProduct({
      code: generateProductCode(),
      name: candidate.name,
      price: candidate.price,
      cost: candidate.cost ?? 0,
      stock: 0,
      unit: candidate.unit,
      minStock: 0,
    });
    newIds.set(candidate.key, product.id);
  }

  const remapItems = <T extends { productId: string; productName: string }>(items: T[] | undefined) => {
    let changed = false;
    const next = (items ?? []).map(item => {
      const key = mergedItemKey(item, byId, names);
      const id = key ? newIds.get(key) : undefined;
      if (!id) return item;
      changed = true;
      return { ...item, productId: id };
    });
    return { next, changed };
  };

  let salesChanged = false;
  const sales = getStoredSales().map(sale => {
    if (sale.isDebtPayment) return sale;
    const { next, changed } = remapItems(sale.items);
    if (!changed) return sale;
    salesChanged = true;
    return { ...sale, items: next };
  });
  if (salesChanged) {
    set('pdv_sales', sales);
    emitDataUpdated('pdv_sales');
  }

  let adjustmentsChanged = false;
  const adjustments = getSaleAdjustments().map(adjustment => {
    const { next, changed } = remapItems(adjustment.items);
    if (!changed) return adjustment;
    adjustmentsChanged = true;
    return { ...adjustment, items: next };
  });
  if (adjustmentsChanged) {
    set('pdv_sale_adjustments', adjustments);
    emitDataUpdated('pdv_sale_adjustments');
  }

  return candidates.length;
}

// ---- Dívida dos clientes ----

/** Compras no fiado menos pagamentos, só com os dados deste computador (pode ser negativo). */
function computeLocalCustomerBalance(customerId: string): number {
  const sales = getSales().filter(s => s.customerId === customerId && !s.isDebtPayment);
  const totalFiado = sales.reduce((acc, s) => acc + getEffectiveFiadoAmount(s), 0);
  const payments = getDebtPayments().filter(p => p.customerId === customerId);
  const totalPayments = payments.reduce((acc, p) => acc + p.amount, 0);
  return round2(totalFiado - totalPayments);
}

/** Dívida calculada só com os dados deste computador (sem multa e juros). */
export function computeLocalCustomerDebt(customerId: string): number {
  return Math.max(0, computeLocalCustomerBalance(customerId));
}

let debtOverlayCache: { parts: unknown[]; deltas: Record<string, number> } | null = null;

/**
 * O que ainda não está na dívida calculada pelo servidor: operações na fila
 * (ou enviadas depois do cálculo) e registros antigos que só existem aqui.
 */
function getDebtOverlay(fetchedFrom: number): Record<string, number> {
  // Refaz a conta só quando algum dos dados usados muda.
  const parts: unknown[] = [
    fetchedFrom,
    storage.getItem('pdv_outbox'),
    storage.getItem('pdv_outbox_done'),
    storage.getItem('pdv_sync_state'),
    storage.getItem('pdv_sales'),
    storage.getItem('pdv_debt_payments'),
    storage.getItem('pdv_sale_adjustments'),
  ];
  if (debtOverlayCache && debtOverlayCache.parts.every((part, i) => part === parts[i])) {
    return debtOverlayCache.deltas;
  }

  const deltas = sumDebtDeltas(collectOverlayEntries(fetchedFrom));
  const localOnly = getLocalOnly();
  if (localOnly.sales.length > 0) {
    const ids = new Set(localOnly.sales);
    for (const sale of getSales()) {
      if (!ids.has(sale.id) || !sale.customerId || sale.isDebtPayment) continue;
      deltas[sale.customerId] = (deltas[sale.customerId] ?? 0) + getEffectiveFiadoAmount(sale);
    }
  }
  if (localOnly.debtPayments.length > 0) {
    const ids = new Set(localOnly.debtPayments);
    for (const payment of getDebtPayments()) {
      if (!ids.has(payment.id)) continue;
      deltas[payment.customerId] = (deltas[payment.customerId] ?? 0) - payment.amount;
    }
  }

  debtOverlayCache = { parts, deltas };
  return deltas;
}

/**
 * Dívida do cliente. Com internet, vem do servidor (todas as vendas da loja,
 * de todos os computadores) somada ao que este computador ainda não enviou.
 * Sem cálculo do servidor, usa só os dados locais.
 */
function getCustomerBalance(customerId: string): number {
  const snapshot = getDebtSnapshot();
  if (!snapshot) return computeLocalCustomerBalance(customerId);
  const overlay = getDebtOverlay(snapshot.fetchedFrom);
  return round2((snapshot.debts[customerId] ?? 0) + (overlay[customerId] ?? 0));
}

/**
 * Total que o cliente deve hoje: compras no fiado menos pagamentos, mais a
 * multa e os juros de atraso do crediário (quando ligados).
 */
export function getCustomerDebt(customerId: string): number {
  const accrued = getCustomerCredit(customerId).accruedCharges;
  return Math.max(0, round2(getCustomerBalance(customerId) + accrued));
}

// ---- Crediário (vencimento, multa e juros) ----

const CREDIT_RULES_KEY = 'pdv_credit_rules';

function cleanCreditRules(input: Partial<CreditRules>): CreditRules {
  return {
    dueDay: clampDueDay(input.dueDay),
    lateFeePercent: Math.min(MAX_LATE_FEE_PERCENT, Math.max(0, Number(input.lateFeePercent) || 0)),
    monthlyInterestPercent: Math.min(100, Math.max(0, Number(input.monthlyInterestPercent) || 0)),
    ...(typeof input.startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.startDate) ? { startDate: input.startDate } : {}),
  };
}

/** Regras do crediário da loja. O dia de vencimento pode mudar por cliente. */
export function getCreditRules(): CreditRules {
  try {
    const raw = storage.getItem(CREDIT_RULES_KEY);
    return raw ? cleanCreditRules(JSON.parse(raw)) : { ...DEFAULT_CREDIT_RULES };
  } catch {
    return { ...DEFAULT_CREDIT_RULES };
  }
}

export function setCreditRules(rules: CreditRules) {
  storage.setItem(CREDIT_RULES_KEY, JSON.stringify(cleanCreditRules(rules)));
  creditCache = null;
  emitDataUpdated(CREDIT_RULES_KEY);
}

function localDayKey(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

let creditCache: {
  parts: unknown[];
  entries: Map<string, { charges: CreditEntry[]; payments: CreditEntry[] }>;
  summaries: Map<string, CreditSummary>;
} | null = null;

function getCreditCache() {
  const parts: unknown[] = [
    localDayKey(),
    storage.getItem(CREDIT_RULES_KEY),
    storage.getItem('pdv_sales'),
    storage.getItem('pdv_debt_payments'),
    storage.getItem('pdv_sale_adjustments'),
    storage.getItem('pdv_customers'),
  ];
  if (creditCache && creditCache.parts.every((part, i) => part === parts[i])) return creditCache;

  const entries = new Map<string, { charges: CreditEntry[]; payments: CreditEntry[] }>();
  const entryFor = (customerId: string) => {
    let entry = entries.get(customerId);
    if (!entry) {
      entry = { charges: [], payments: [] };
      entries.set(customerId, entry);
    }
    return entry;
  };
  for (const sale of getSales()) {
    if (!sale.customerId || sale.isDebtPayment) continue;
    const amount = getEffectiveFiadoAmount(sale);
    if (amount > 0) entryFor(sale.customerId).charges.push({ date: sale.createdAt, amount });
  }
  for (const payment of getDebtPayments()) {
    entryFor(payment.customerId).payments.push({ date: payment.createdAt, amount: payment.amount });
  }

  creditCache = { parts, entries, summaries: new Map() };
  return creditCache;
}

/** Dia de vencimento do cliente (o dele, ou o padrão da loja). */
export function getCustomerDueDay(customer: Pick<Customer, 'dueDay'> | undefined, rules = getCreditRules()): number {
  return clampDueDay(customer?.dueDay, rules.dueDay);
}

/** Faturas do cliente, com vencimento, multa e juros calculados até hoje. */
export function getCustomerCredit(customerId: string): CreditSummary {
  const cache = getCreditCache();
  const cached = cache.summaries.get(customerId);
  if (cached) return cached;
  const rules = getCreditRules();
  const customer = get<Customer>('pdv_customers').find(c => c.id === customerId);
  const entry = cache.entries.get(customerId) ?? { charges: [], payments: [] };
  const summary = buildCreditStatement(entry.charges, entry.payments, { ...rules, dueDay: getCustomerDueDay(customer, rules) });
  cache.summaries.set(customerId, summary);
  return summary;
}

export function getSalesByDateRange(start: Date, end: Date): Sale[] {
  return getSales().filter(s => {
    const d = new Date(s.createdAt);
    return d >= start && d <= end;
  });
}

// ---- Caixa ----
export function getCashRegisters(): CashRegister[] { return get<CashRegister>('pdv_cash_registers'); }

export function getOpenCashRegister(): CashRegister | null {
  const openRegisters = getCashRegisters().filter(c => c.status === 'open');
  if (openRegisters.length === 0) return null;
  return openRegisters.sort((a, b) => new Date(b.openedAt).getTime() - new Date(a.openedAt).getTime())[0];
}

export function openCashRegister(openingAmount: number): CashRegister {
  if (getOpenCashRegister()) throw new Error('Já existe um caixa aberto');
  const registers = getCashRegisters();
  const register: CashRegister = {
    id: genId(),
    openedAt: new Date().toISOString(),
    openingAmount,
    totalSales: 0,
    totalDinheiro: 0,
    totalPix: 0,
    totalCartao: 0,
    totalFiado: 0,
    salesCount: 0,
    status: 'open',
  };
  registers.push(register);
  set('pdv_cash_registers', registers);
  storage.removeItem('pdv_cash_just_closed_at');
  emitDataUpdated('pdv_cash_registers');
  enqueue({ type: 'cash.open', register });
  return register;
}

function computeRegisterTotals(register: CashRegister) {
  const sales = getSales()
    .filter(s => new Date(s.createdAt) >= new Date(register.openedAt))
    .filter(s => getEffectiveSaleTotal(s) > 0.01);

  let totalDinheiro = 0, totalPix = 0, totalCartao = 0, totalFiado = 0;
  sales.forEach(s => {
    getEffectiveSalePayments(s).forEach(p => {
      if (p.method === 'dinheiro') totalDinheiro += p.amount;
      else if (p.method === 'pix') totalPix += p.amount;
      else if (p.method === 'cartao_credito' || p.method === 'cartao_debito') totalCartao += p.amount;
      else if (p.method === 'fiado') totalFiado += p.amount;
    });
  });

  const totalSales = sales.filter(s => !s.isDebtPayment).reduce((a, s) => a + getEffectiveSaleTotal(s), 0);
  const cancelled = getAllSales().filter(s =>
    isSaleCancelled(s) && !s.isDebtPayment && new Date(s.createdAt) >= new Date(register.openedAt)
  );
  return {
    totalSales,
    totalDinheiro,
    totalPix,
    totalCartao,
    totalFiado,
    salesCount: sales.filter(s => !s.isDebtPayment).length,
    cancelledCount: cancelled.length,
    cancelledTotal: cancelled.reduce((a, s) => a + getEffectiveSaleTotal(s), 0),
  };
}

export function closeCashRegister(closingAmount: number): CashRegister {
  const register = getOpenCashRegister();
  if (!register) throw new Error('Nenhum caixa aberto');

  const totals = computeRegisterTotals(register);
  const expectedAmount = +(register.openingAmount + totals.totalDinheiro).toFixed(2);
  const difference = +(closingAmount - expectedAmount).toFixed(2);

  const updated: CashRegister = {
    ...register,
    closedAt: new Date().toISOString(),
    closingAmount,
    expectedAmount,
    difference,
    totalSales: totals.totalSales,
    totalDinheiro: totals.totalDinheiro,
    totalPix: totals.totalPix,
    totalCartao: totals.totalCartao,
    totalFiado: totals.totalFiado,
    salesCount: totals.salesCount,
    status: 'closed',
  };

  const registers = getCashRegisters().map(r => r.id === register.id ? updated : r);
  set('pdv_cash_registers', registers);
  storage.setItem('pdv_cash_just_closed_at', Date.now().toString());
  emitDataUpdated('pdv_cash_registers');
  // Fecha no servidor exatamente este caixa, com os mesmos valores calculados aqui.
  enqueue({ type: 'cash.close', register: updated });
  return updated;
}

/** Get live totals for the currently open register */
// ---- Nome do sistema ----
export function getSystemName(): string {
  return storage.getItem('pdv_system_name') || 'EasyCleanPDV';
}
export function setSystemName(name: string) {
  storage.setItem('pdv_system_name', name);
}

// ---- Config de impressão ----
export interface PrintConfig {
  showLogo: boolean;
  headerText: string;
  footerText: string;
  showCustomer: boolean;
  showPaymentDetails: boolean;
  showDate: boolean;
  fontSize: number;
}

const defaultPrintConfig: PrintConfig = {
  showLogo: true,
  headerText: '',
  footerText: 'Obrigado pela preferência! 😊\nVolte sempre!',
  showCustomer: true,
  showPaymentDetails: true,
  showDate: true,
  fontSize: 12,
};

export function getPrintConfig(): PrintConfig {
  try {
    const data = storage.getItem('pdv_print_config');
    return data ? { ...defaultPrintConfig, ...JSON.parse(data) } : defaultPrintConfig;
  } catch { return defaultPrintConfig; }
}

export function savePrintConfig(config: PrintConfig) {
  storage.setItem('pdv_print_config', JSON.stringify(config));
}

export function isAutoPrintEnabled(): boolean {
  return storage.getItem('pdv_auto_print') === 'true';
}

export function setAutoPrintEnabled(enabled: boolean) {
  storage.setItem('pdv_auto_print', enabled ? 'true' : 'false');
}

/**
 * Desconto máximo permitido no caixa, em % do valor (vale para o desconto do
 * item e para o da venda). 100 = sem limite.
 */
export function getMaxDiscountPercent(): number {
  const value = parseFloat(storage.getItem('pdv_max_discount_percent') ?? '');
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 100;
}

export function setMaxDiscountPercent(percent: number) {
  storage.setItem('pdv_max_discount_percent', String(Math.min(100, Math.max(0, percent))));
}

export function isBackupOnCloseEnabled(): boolean {
  return storage.getItem('pdv_backup_on_close') !== 'false';
}

export function setBackupOnCloseEnabled(enabled: boolean) {
  storage.setItem('pdv_backup_on_close', enabled ? 'true' : 'false');
}

/** Mostrar a aba Painel no menu (padrão: sim). */
export function isDashboardTabVisible(): boolean {
  return storage.getItem('pdv_show_dashboard_tab') !== 'false';
}

export function setDashboardTabVisible(visible: boolean) {
  storage.setItem('pdv_show_dashboard_tab', visible ? 'true' : 'false');
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('pdv:menu-changed'));
}

export function getOpenRegisterTotals() {
  const register = getOpenCashRegister();
  if (!register) return null;
  return { register, ...computeRegisterTotals(register) };
}

// ---- Relatórios ----

/** Funções que o relatório usa para ler cada venda já com as edições. */
export function getReportHelpers(): ReportHelpers {
  const costById = new Map(getProducts().map(p => [p.id, p.cost]));
  return {
    items: getLatestSaleItems,
    total: getEffectiveSaleTotal,
    payments: getEffectiveSalePayments,
    currentCost: (productId: string) => costById.get(productId),
  };
}
