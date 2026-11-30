// src/lib/supabase/services/remote-ops.ts
/* eslint-disable @typescript-eslint/no-explicit-any -- linhas do PostgREST sem tipos gerados */
/**
 * Envio das operações da fila (outbox) e leituras paginadas usadas pela
 * sincronização.
 *
 * Diferente dos serviços antigos, estas funções LANÇAM o erro em vez de
 * devolver null ou lista vazia: a fila precisa saber que o envio falhou, e a
 * sincronização não pode confundir "erro" com "não há dados".
 */
import { supabase } from '../client'
import type { OutboxOp } from '@/lib/outbox'
import type {
  CashRegister,
  Customer,
  DebtPayment,
  PaymentEntry,
  Product,
  Sale,
  SaleAdjustment,
  StockMovement,
  StockMovementOrigin,
} from '@/types/pdv'
import { fromRemoteProductId, toRemoteProductId } from './sales'
import { normalizePromotion, parsePromotion } from '@/lib/promotions'

const PAGE_SIZE = 1000
/**
 * Margem ao buscar "o que mudou desde": uma gravação que demorou a terminar
 * pode ter hora um pouco anterior à última já vista.
 */
const CURSOR_OVERLAP_MS = 60 * 1000

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function uuidOrNull(value: string | undefined | null): string | null {
  return value && UUID_REGEX.test(value) ? value : null
}

class NotFoundError extends Error {
  code = 'not_found'
  constructor(what: string) {
    super(`not_found: ${what}`)
  }
}

type PageQuery = (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: unknown }>

async function fetchAllPages<T>(query: PageQuery): Promise<T[]> {
  const rows: T[] = []
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await query(from, from + PAGE_SIZE - 1)
    if (error) throw error
    const page = (data ?? []) as T[]
    rows.push(...page)
    if (page.length < PAGE_SIZE) break
  }
  return rows
}

function cursorWithOverlap(cursor: string | null | undefined): string | null {
  if (!cursor) return null
  const time = new Date(cursor).getTime()
  if (!Number.isFinite(time)) return null
  return new Date(time - CURSOR_OVERLAP_MS).toISOString()
}

function maxIso(values: Array<string | null | undefined>, fallback: string | null | undefined): string | null {
  let best = fallback ?? null
  for (const value of values) {
    if (value && (!best || value > best)) best = value
  }
  return best
}

const num = (value: unknown): number => {
  const parsed = parseFloat(String(value))
  return Number.isFinite(parsed) ? parsed : 0
}

// ---------------------------------------------------------------------------
// Mapeamentos
// ---------------------------------------------------------------------------

function mapItems(rows: any[] | null | undefined): Sale['items'] {
  return (rows ?? []).map((i) => ({
    productId: fromRemoteProductId(i.product_id, i.product_name),
    productName: i.product_name,
    quantity: num(i.quantity),
    unitPrice: num(i.unit_price),
    subtotal: num(i.subtotal),
    ...(i.discount != null && num(i.discount) > 0 ? { discount: num(i.discount) } : {}),
    ...(i.unit_cost != null ? { unitCost: num(i.unit_cost) } : {}),
    ...(num(i.promo_discount) > 0 ? { promoDiscount: num(i.promo_discount) } : {}),
    ...(i.promo_label ? { promoLabel: i.promo_label } : {}),
  }))
}

function mapPayments(rows: any[] | null | undefined): PaymentEntry[] {
  return (rows ?? []).map((p) => ({ method: p.method, amount: num(p.amount) }))
}

export function mapSaleRow(row: any): Sale {
  const items = mapItems(row.sale_items)
  const total = num(row.total)
  const fiadoAmount = row.fiado_amount ? num(row.fiado_amount) : undefined
  const legacyDebtPayment =
    items.length === 0 &&
    !!row.customer_id &&
    total > 0 &&
    row.payment_method !== 'fiado' &&
    !(fiadoAmount && fiadoAmount > 0)
  return {
    id: row.id,
    items,
    total,
    payments: mapPayments(row.sale_payments),
    paymentMethod: row.payment_method,
    customerId: row.customer_id ?? undefined,
    customerName: row.customer_name ?? undefined,
    fiadoAmount,
    isDebtPayment: typeof row.is_debt_payment === 'boolean' ? row.is_debt_payment : legacyDebtPayment,
    createdAt: row.created_at,
    ...(row.subtotal != null ? { subtotal: num(row.subtotal) } : {}),
    ...(num(row.discount_amount) > 0 ? { discountAmount: num(row.discount_amount) } : {}),
    ...(num(row.surcharge_amount) > 0 ? { surchargeAmount: num(row.surcharge_amount) } : {}),
    status: row.status === 'cancelled' ? 'cancelled' : 'completed',
    cancelledAt: row.cancelled_at ?? undefined,
    cancelReason: row.cancel_reason ?? undefined,
  }
}

function mapProductRow(p: any): Product {
  const isActive = typeof p.is_active === 'boolean'
    ? p.is_active
    : typeof p.status === 'string' ? p.status !== 'inactive' : true
  return {
    id: p.id,
    code: p.code,
    barcode: p.barcode ?? undefined,
    name: p.name,
    price: num(p.price),
    cost: num(p.cost),
    stock: num(p.stock),
    unit: p.unit,
    minStock: num(p.min_stock),
    isActive,
    status: isActive ? 'active' : 'inactive',
    expiryDate: p.expiry_date ?? undefined,
    ...(parsePromotion(p.promotion) ? { promotion: parsePromotion(p.promotion) } : {}),
    createdAt: p.created_at,
  }
}

function mapCustomerRow(c: any): Customer {
  return {
    id: c.id,
    name: c.name,
    phone: c.phone ?? '',
    address: c.address ?? undefined,
    cpf: c.cpf ?? undefined,
    notes: c.notes ?? undefined,
    creditLimit: c.credit_limit ? num(c.credit_limit) : undefined,
    monthlyLimit: c.monthly_limit ? num(c.monthly_limit) : undefined,
    ...(c.due_day != null ? { dueDay: num(c.due_day) } : {}),
    status: c.status === 'blocked' ? 'blocked' : 'active',
    createdAt: c.created_at,
  }
}

function mapDebtPaymentRow(p: any): DebtPayment {
  return {
    id: p.id,
    customerId: p.customer_id,
    amount: num(p.amount),
    paymentMethod: p.payment_method ?? undefined,
    createdAt: p.created_at,
    saleId: p.sale_id ?? undefined,
    cancelledAt: p.cancelled_at ?? undefined,
  }
}

function mapAdjustmentRow(a: any): SaleAdjustment {
  return {
    id: a.id,
    saleId: a.sale_id,
    items: mapItems(a.adjustment_items),
    previousTotal: num(a.previous_total),
    newTotal: num(a.new_total),
    difference: num(a.difference),
    payments: mapPayments(a.adjustment_payments),
    reason: a.reason,
    createdAt: a.created_at,
  }
}

function productRow(p: Product, userId: string, stock: number) {
  const isActive = p.isActive !== false
  return {
    id: p.id,
    user_id: userId,
    code: p.code,
    barcode: p.barcode || null,
    name: p.name,
    price: p.price,
    cost: p.cost ?? 0,
    stock,
    unit: p.unit,
    min_stock: p.minStock ?? 0,
    is_active: isActive,
    status: isActive ? 'active' : 'inactive',
    expiry_date: p.expiryDate || null,
    promotion: p.promotion ? normalizePromotion(p.promotion) : null,
    created_at: p.createdAt || new Date().toISOString(),
  }
}

function productUpdateRow(updates: Partial<Product>) {
  const row: Record<string, unknown> = {}
  if (updates.name) row.name = updates.name
  if (updates.code !== undefined) row.code = updates.code
  if ('barcode' in updates) row.barcode = updates.barcode || null
  if (updates.price !== undefined) row.price = updates.price
  if (updates.cost !== undefined) row.cost = updates.cost
  if (updates.unit) row.unit = updates.unit
  if (updates.minStock !== undefined) row.min_stock = updates.minStock
  if ('expiryDate' in updates) row.expiry_date = updates.expiryDate || null
  if ('promotion' in updates) row.promotion = updates.promotion ? normalizePromotion(updates.promotion) : null
  if (updates.isActive !== undefined) {
    row.is_active = updates.isActive
    row.status = updates.isActive ? 'active' : 'inactive'
  } else if (updates.status !== undefined) {
    row.status = updates.status
    row.is_active = updates.status !== 'inactive'
  }
  return row
}

function customerRow(c: Customer, userId: string) {
  return {
    id: c.id,
    user_id: userId,
    name: c.name,
    phone: c.phone ?? '',
    address: c.address || null,
    cpf: c.cpf || null,
    notes: c.notes || null,
    credit_limit: c.creditLimit ?? null,
    monthly_limit: c.monthlyLimit ?? null,
    due_day: c.dueDay ?? null,
    status: c.status || 'active',
    created_at: c.createdAt || new Date().toISOString(),
  }
}

function customerUpdateRow(updates: Partial<Customer>) {
  const row: Record<string, unknown> = {}
  if (updates.name) row.name = updates.name
  if ('phone' in updates) row.phone = updates.phone ?? ''
  if ('address' in updates) row.address = updates.address || null
  if ('cpf' in updates) row.cpf = updates.cpf || null
  if ('notes' in updates) row.notes = updates.notes || null
  if ('creditLimit' in updates) row.credit_limit = updates.creditLimit ?? null
  if ('monthlyLimit' in updates) row.monthly_limit = updates.monthlyLimit ?? null
  if ('dueDay' in updates) row.due_day = updates.dueDay ?? null
  if (updates.status) row.status = updates.status
  return row
}

function registerRow(r: CashRegister, userId: string) {
  return {
    id: r.id,
    user_id: userId,
    opened_at: r.openedAt,
    closed_at: r.closedAt ?? null,
    opening_amount: r.openingAmount,
    closing_amount: r.closingAmount ?? null,
    expected_amount: r.expectedAmount ?? null,
    difference: r.difference ?? null,
    total_sales: r.totalSales ?? 0,
    total_dinheiro: r.totalDinheiro ?? 0,
    total_pix: r.totalPix ?? 0,
    total_cartao: r.totalCartao ?? 0,
    total_fiado: r.totalFiado ?? 0,
    sales_count: r.salesCount ?? 0,
    status: r.status,
  }
}

function saleItemsPayload(items: Sale['items']) {
  return (items ?? []).map((item) => ({
    productId: toRemoteProductId(item.productId) ?? item.productId,
    productName: item.productName,
    quantity: item.quantity,
    unitPrice: item.unitPrice,
    subtotal: item.subtotal,
    discount: item.discount ?? 0,
    unitCost: item.unitCost ?? null,
    promoDiscount: item.promoDiscount ?? 0,
    promoLabel: item.promoLabel ?? null,
  }))
}

// ---------------------------------------------------------------------------
// Envio das operações da fila
// ---------------------------------------------------------------------------

async function requireUserId(): Promise<string> {
  const { data, error } = await supabase.auth.getSession()
  if (error) throw error
  const userId = data.session?.user?.id
  if (!userId) {
    const authError = new Error('not_authenticated') as Error & { code: string }
    authError.code = '28000'
    throw authError
  }
  return userId
}

async function callRpc(name: string, args: Record<string, unknown>) {
  const { data, error } = await supabase.rpc(name, args)
  if (error) throw error
  return data
}

export async function executeOutboxOp(op: OutboxOp): Promise<unknown> {
  switch (op.type) {
    case 'sale.finalize':
      return callRpc('pdv_finalize_sale', {
        p_sale: {
          id: op.sale.id,
          createdAt: op.sale.createdAt,
          total: op.sale.total,
          subtotal: op.sale.subtotal ?? null,
          discountAmount: op.sale.discountAmount ?? 0,
          surchargeAmount: op.sale.surchargeAmount ?? 0,
          paymentMethod: op.sale.paymentMethod,
          customerId: op.sale.customerId ?? null,
          customerName: op.sale.customerName ?? null,
          fiadoAmount: op.sale.fiadoAmount ?? 0,
          isDebtPayment: !!op.sale.isDebtPayment,
          items: saleItemsPayload(op.sale.items),
          payments: op.sale.payments ?? [],
        },
        p_apply_stock: op.applyStock,
      })

    case 'sale.cancel':
      return callRpc('pdv_cancel_sale', {
        p_sale_id: op.saleId,
        p_reason: op.reason,
        p_cancelled_at: op.cancelledAt,
        p_debt_payment_id: uuidOrNull(op.debtPaymentId),
      })

    case 'sale.adjust':
      return callRpc('pdv_adjust_sale', {
        p_adjustment: {
          id: op.adjustment.id,
          saleId: op.adjustment.saleId,
          createdAt: op.adjustment.createdAt,
          previousTotal: op.adjustment.previousTotal,
          newTotal: op.adjustment.newTotal,
          difference: op.adjustment.difference,
          reason: op.adjustment.reason,
          items: saleItemsPayload(op.adjustment.items),
          payments: op.adjustment.payments ?? [],
        },
        p_apply_stock: op.applyStock,
      })

    case 'stock.movement':
      return callRpc('pdv_stock_movement', {
        p_movement: {
          id: op.movement.id,
          productId: op.movement.productId,
          mode: op.movement.mode,
          quantity: op.movement.quantity,
          origin: op.movement.origin,
          reason: op.movement.reason ?? null,
          createdAt: op.movement.createdAt,
        },
      })

    case 'product.create': {
      const userId = await requireUserId()
      const { error } = await supabase
        .from('products')
        .upsert(productRow(op.product, userId, op.initialStock), { onConflict: 'id', ignoreDuplicates: true })
      if (error) throw error
      return null
    }

    case 'product.update': {
      const row = productUpdateRow(op.updates)
      if (Object.keys(row).length === 0) return null
      const { data, error } = await supabase.from('products').update(row).eq('id', op.productId).select('id')
      if (error) throw error
      if (!data?.length) throw new NotFoundError('product')
      return null
    }

    case 'product.delete': {
      const { error } = await supabase.from('products').delete().eq('id', op.productId)
      if (!error) return null
      // Produto com vendas ou movimentações não pode ser apagado: fica inativo.
      if ((error as { code?: string }).code === '23503') {
        const { error: updateError } = await supabase
          .from('products')
          .update({ is_active: false, status: 'inactive' })
          .eq('id', op.productId)
        if (updateError) throw updateError
        return { inactivated: true }
      }
      throw error
    }

    case 'customer.create': {
      const userId = await requireUserId()
      const { error } = await supabase
        .from('customers')
        .upsert(customerRow(op.customer, userId), { onConflict: 'id', ignoreDuplicates: true })
      if (error) throw error
      return null
    }

    case 'customer.update': {
      const row = customerUpdateRow(op.updates)
      if (Object.keys(row).length === 0) return null
      const { data, error } = await supabase.from('customers').update(row).eq('id', op.customerId).select('id')
      if (error) throw error
      if (!data?.length) throw new NotFoundError('customer')
      return null
    }

    case 'debt_payment.create': {
      const userId = await requireUserId()
      const { error } = await supabase.from('debt_payments').upsert({
        id: op.payment.id,
        user_id: userId,
        customer_id: op.payment.customerId,
        amount: op.payment.amount,
        payment_method: op.payment.paymentMethod ?? null,
        sale_id: uuidOrNull(op.payment.saleId),
        cancelled_at: op.payment.cancelledAt ?? null,
        created_at: op.payment.createdAt,
      }, { onConflict: 'id', ignoreDuplicates: true })
      if (error) throw error
      return null
    }

    case 'cash.open': {
      const userId = await requireUserId()
      const { error } = await supabase
        .from('cash_registers')
        .upsert(registerRow(op.register, userId), { onConflict: 'id', ignoreDuplicates: true })
      if (error) throw error
      return null
    }

    case 'cash.close': {
      const userId = await requireUserId()
      const { id: _id, user_id: _userId, opened_at: _openedAt, ...row } = registerRow(op.register, userId)
      const { data, error } = await supabase.from('cash_registers').update(row).eq('id', op.register.id).select('id')
      if (error) throw error
      if (!data?.length) throw new NotFoundError('cash_register')
      return null
    }
  }
}

// ---------------------------------------------------------------------------
// Leituras para a sincronização
// ---------------------------------------------------------------------------

const SALE_SELECT = `
  id, total, payment_method, customer_id, customer_name, created_at, updated_at,
  fiado_amount, status, cancelled_at, cancel_reason, is_debt_payment,
  subtotal, discount_amount, surcharge_amount,
  sale_items(product_id, product_name, quantity, unit_price, subtotal, discount, unit_cost, promo_discount, promo_label),
  sale_payments(method, amount)
`

/** Vendas alteradas desde o cursor (todas, na primeira vez). */
export async function fetchSalesChangedSince(userId: string, cursor: string | null | undefined): Promise<{ sales: Sale[]; cursor: string | null }> {
  const since = cursorWithOverlap(cursor)
  const rows = await fetchAllPages<any>((from, to) => {
    let query = supabase.from('sales').select(SALE_SELECT).eq('user_id', userId)
    if (since) query = query.gte('updated_at', since)
    return query.order('updated_at', { ascending: true }).order('id', { ascending: true }).range(from, to)
  })
  return { sales: rows.map(mapSaleRow), cursor: maxIso(rows.map((r) => r.updated_at), cursor) }
}

export async function fetchAllSaleIds(userId: string): Promise<Set<string>> {
  const rows = await fetchAllPages<{ id: string }>((from, to) =>
    supabase.from('sales').select('id').eq('user_id', userId).order('id', { ascending: true }).range(from, to),
  )
  return new Set(rows.map((r) => r.id))
}

export async function fetchAllProducts(userId: string): Promise<Product[]> {
  const rows = await fetchAllPages<any>((from, to) =>
    supabase
      .from('products')
      .select('id, code, barcode, name, price, cost, stock, unit, min_stock, is_active, status, expiry_date, promotion, created_at')
      .eq('user_id', userId)
      .order('id', { ascending: true })
      .range(from, to),
  )
  return rows.map(mapProductRow)
}

export async function fetchAllCustomers(userId: string): Promise<Customer[]> {
  const rows = await fetchAllPages<any>((from, to) =>
    supabase
      .from('customers')
      .select('id, name, phone, address, cpf, notes, credit_limit, monthly_limit, due_day, status, created_at')
      .eq('user_id', userId)
      .order('id', { ascending: true })
      .range(from, to),
  )
  return rows.map(mapCustomerRow)
}

export async function fetchDebtPaymentsChangedSince(userId: string, cursor: string | null | undefined): Promise<{ payments: DebtPayment[]; cursor: string | null }> {
  const since = cursorWithOverlap(cursor)
  const rows = await fetchAllPages<any>((from, to) => {
    let query = supabase
      .from('debt_payments')
      .select('id, customer_id, amount, payment_method, created_at, updated_at, sale_id, cancelled_at')
      .eq('user_id', userId)
    if (since) query = query.gte('updated_at', since)
    return query.order('updated_at', { ascending: true }).order('id', { ascending: true }).range(from, to)
  })
  return { payments: rows.map(mapDebtPaymentRow), cursor: maxIso(rows.map((r) => r.updated_at), cursor) }
}

export async function fetchAllDebtPaymentIds(userId: string): Promise<Set<string>> {
  const rows = await fetchAllPages<{ id: string }>((from, to) =>
    supabase.from('debt_payments').select('id').eq('user_id', userId).order('id', { ascending: true }).range(from, to),
  )
  return new Set(rows.map((r) => r.id))
}

export async function fetchAdjustmentsInsertedSince(userId: string, cursor: string | null | undefined): Promise<{ adjustments: SaleAdjustment[]; cursor: string | null }> {
  const since = cursorWithOverlap(cursor)
  const rows = await fetchAllPages<any>((from, to) => {
    let query = supabase
      .from('sale_adjustments')
      .select(`
        id, sale_id, previous_total, new_total, difference, reason, created_at, inserted_at,
        adjustment_items(product_id, product_name, quantity, unit_price, subtotal, discount, unit_cost, promo_discount, promo_label),
        adjustment_payments(method, amount)
      `)
      .eq('user_id', userId)
    if (since) query = query.gte('inserted_at', since)
    return query.order('inserted_at', { ascending: true }).order('id', { ascending: true }).range(from, to)
  })
  return { adjustments: rows.map(mapAdjustmentRow), cursor: maxIso(rows.map((r) => r.inserted_at), cursor) }
}

export async function fetchAllAdjustmentIds(userId: string): Promise<Set<string>> {
  const rows = await fetchAllPages<{ id: string }>((from, to) =>
    supabase.from('sale_adjustments').select('id').eq('user_id', userId).order('id', { ascending: true }).range(from, to),
  )
  return new Set(rows.map((r) => r.id))
}

/** Dívida (sem arredondar para zero) de cada cliente com movimento. */
export async function fetchCustomerDebts(): Promise<Record<string, number>> {
  const rows = await fetchAllPages<{ customer_id: string; debt: unknown }>((from, to) =>
    supabase.rpc('pdv_customer_debts').range(from, to) as unknown as PromiseLike<{ data: unknown[] | null; error: unknown }>,
  )
  return Object.fromEntries(rows.filter((r) => r.customer_id).map((r) => [r.customer_id, num(r.debt)]))
}

/** Histórico de movimentações de um produto (mais recentes primeiro). */
export async function fetchStockMovements(productId: string, limit = 200): Promise<StockMovement[]> {
  const { data, error } = await supabase
    .from('stock_entries')
    .select('id, product_id, quantity, type, origin, reason, sale_id, balance_after, created_at')
    .eq('product_id', productId)
    .order('created_at', { ascending: false })
    .limit(limit)
  if (error) throw error
  return (data ?? []).map((row: any) => {
    const quantity = num(row.quantity)
    const origin: StockMovementOrigin = row.origin
      ?? (row.type === 'saida' ? 'saida' : row.type === 'ajuste' ? 'inventario' : 'entrada')
    return {
      id: row.id,
      productId: row.product_id,
      mode: 'delta',
      quantity,
      origin,
      reason: row.reason ?? undefined,
      createdAt: row.created_at,
      balanceAfter: row.balance_after != null ? num(row.balance_after) : undefined,
      saleId: row.sale_id ?? undefined,
    }
  })
}
