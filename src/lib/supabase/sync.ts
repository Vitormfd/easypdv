// src/lib/supabase/sync.ts
/**
 * SINCRONIZAÇÃO COM O SUPABASE
 *
 * Envio: toda gravação vai para a fila (src/lib/outbox.ts), que reenvia até o
 * servidor confirmar. Cada ciclo começa enviando a fila.
 *
 * Download:
 * - Vendas, recebimentos e edições de venda: só o que mudou desde a última
 *   vez (por updated_at / inserted_at), com paginação. Na primeira vez em cada
 *   computador, baixa o histórico inteiro.
 * - Produtos, clientes e dívidas: lista completa paginada (a cada 5 min para
 *   produtos e clientes, a cada ciclo para dívidas). O valor mostrado é a foto
 *   do servidor mais as operações que a foto ainda não inclui, para o estoque
 *   e a dívida não "voltarem" enquanto a fila não foi enviada.
 * - Registros que existem só neste computador (versões antigas que falharam
 *   ao enviar) são listados para o usuário decidir; nada é apagado sozinho.
 */

import { getCurrentUserId, isServerUnreachable, isSupabaseEnabled } from './client'
import { getStorageOwner, setStorageOwner, storage } from '../persist'
import {
  applyStockOverlay,
  collectOverlayEntries,
  configureOutbox,
  describeError,
  flushOutbox,
  getDoneEntries,
  getPendingEntries,
  pruneDoneEntries,
  withOutboxPaused,
  type OutboxEntry,
} from '../outbox'
import {
  executeOutboxOp,
  fetchAdjustmentsInsertedSince,
  fetchAllAdjustmentIds,
  fetchAllCustomers,
  fetchAllDebtPaymentIds,
  fetchAllProducts,
  fetchAllSaleIds,
  fetchCustomerDebts,
  fetchDebtPaymentsChangedSince,
  fetchSalesChangedSince,
} from './services/remote-ops'
import {
  deleteSaleFromSupabase,
  backfillSaleItemsToSupabase,
  getSaleItemsBySaleIdsFromSupabase,
} from './services/sales'
import { getLatestAdjustmentItemsBySaleIdsFromSupabase } from './services/sale-adjustments'
import { getCashRegistersFromSupabase } from './services/cash-register'
import { getStockEntriesFromSupabase } from './services/stock'
import type { Customer, DebtPayment, Product, Sale, SaleAdjustment } from '@/types/pdv'
import {
  EMPTY_LOCAL_ONLY,
  getDebtSnapshot,
  getSyncState,
  setDebtSnapshot,
  updateSyncState,
  type LocalOnlyRecords,
} from '../sync-state'

/** Usuário confirmado pelo servidor; sem conexão, lança erro de rede (a fila espera). */
async function getOutboxUserId(): Promise<string | null> {
  const userId = await getCurrentUserId()
  if (!userId && isServerUnreachable()) throw new TypeError('Failed to fetch')
  return userId
}

configureOutbox({ execute: executeOutboxOp, getUserId: getOutboxUserId })

// Flag para controlar sincronização
let isSyncing = false
let lastSyncTime = 0
/** Conta da última sincronização completa (produtos, clientes...). */
let lastFullSyncOwner: string | null = null
/** Conta do sync em andamento; dados baixados para outra conta são descartados. */
let syncOwner: string | null = null
let rerunRequested = false
let syncInitialized = false
let syncIntervalId: ReturnType<typeof setInterval> | null = null
let onlineHandlerRegistered = false
let slowSyncCycle = 0
/** Ids vistos na última lista completa do servidor (para achar registros só locais). */
let lastRemoteProductIds: Set<string> | null = null
let lastRemoteCustomerIds: Set<string> | null = null

const SYNC_INTERVAL = 30000 // 30 segundos
const SLOW_SYNC_EVERY = 10  // dados estáticos a cada 10 ciclos (5 minutos)
const DATA_UPDATED_EVENT = 'pdv:data-updated'
const SYNC_ACTIVITY_EVENT = 'pdv:sync-activity'
const CASH_REOPEN_GRACE_MS = 30000
const PENDING_SALE_DELETIONS_KEY = 'pdv_sales_pending_deletions'

export function isSyncRunning() {
  return isSyncing
}

function emitActivity() {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(SYNC_ACTIVITY_EVENT, {
    detail: { syncing: isSyncing, unreachable: isServerUnreachable() },
  }))
}

function getPendingSaleDeletionIds(): string[] {
  try {
    const raw = storage.getItem(PENDING_SALE_DELETIONS_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

function setPendingSaleDeletionIds(ids: string[]) {
  storage.setItem(PENDING_SALE_DELETIONS_KEY, JSON.stringify(Array.from(new Set(ids))))
}

/** Exclusões feitas pela versão antiga do app que ainda não chegaram ao servidor. */
export function clearPendingSaleDeletion(saleId: string) {
  if (!saleId) return
  const ids = getPendingSaleDeletionIds()
  if (!ids.includes(saleId)) return
  setPendingSaleDeletionIds(ids.filter((id) => id !== saleId))
}

type SyncCashRegister = {
  id: string
  status?: 'open' | 'closed' | string
  openedAt?: string
  closedAt?: string
  closingAmount?: number
}

function isSyncCashRegister(value: unknown): value is SyncCashRegister {
  return !!value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string'
}

function notifyDataUpdated(key: string) {
  window.dispatchEvent(new CustomEvent(DATA_UPDATED_EVENT, { detail: { key } }))
}

/** A conta mudou durante o sync: os dados baixados são da conta anterior. */
function ownerChanged() {
  return !!syncOwner && getStorageOwner() !== syncOwner
}

function readList<T>(key: string): T[] {
  try {
    const raw = storage.getItem(key)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeListIfChanged(key: string, data: unknown[]) {
  if (ownerChanged()) return
  const next = JSON.stringify(data)
  if (storage.getItem(key) !== next) {
    storage.setItem(key, next)
    notifyDataUpdated(key)
  }
}

function syncCashRegistersSnapshot(supabaseRegisters: unknown) {
  const nextRegisters = Array.isArray(supabaseRegisters)
    ? supabaseRegisters.filter(isSyncCashRegister)
    : []
  const localList = readList<unknown>('pdv_cash_registers').filter(isSyncCashRegister)

  const hasLocalOpen = localList.some((r) => r.status === 'open')
  const hasSupabaseOpen = nextRegisters.some((r) => r.status === 'open')
  const justClosedAt = Number(storage.getItem('pdv_cash_just_closed_at') || 0)
  const inCloseGraceWindow = justClosedAt > 0 && (Date.now() - justClosedAt) < CASH_REOPEN_GRACE_MS

  // Evita "caixa fechado" falso por atraso de sincronização do registro aberto.
  if (hasLocalOpen && !hasSupabaseOpen) return
  // Evita "caixa aberto" falso logo após fechamento local.
  if (!hasLocalOpen && hasSupabaseOpen && inCloseGraceWindow) return

  const supabaseById = new Map(nextRegisters.map((r) => [r.id, r] as const))
  const mergedById = new Map<string, SyncCashRegister>()

  for (const localRegister of localList) {
    const remoteRegister = supabaseById.get(localRegister.id)
    if (!remoteRegister) {
      // Mantém registros locais ainda não refletidos no Supabase.
      mergedById.set(localRegister.id, localRegister)
      continue
    }

    // Se local já fechou e remoto ainda está aberto, prioriza local para não "reabrir" caixa.
    if (localRegister.status === 'closed' && remoteRegister.status === 'open') {
      mergedById.set(localRegister.id, localRegister)
      continue
    }

    // Se ambos fechados, prioriza quem tiver dados de fechamento mais completos.
    if (localRegister.status === 'closed' && remoteRegister.status === 'closed') {
      const localHasClosing = localRegister.closingAmount != null || localRegister.closedAt
      const remoteHasClosing = remoteRegister.closingAmount != null || remoteRegister.closedAt
      if (localHasClosing && !remoteHasClosing) {
        mergedById.set(localRegister.id, localRegister)
        continue
      }
    }

    mergedById.set(localRegister.id, remoteRegister)
  }

  for (const remoteRegister of nextRegisters) {
    if (!mergedById.has(remoteRegister.id)) {
      mergedById.set(remoteRegister.id, remoteRegister)
    }
  }

  const mergedRegisters = Array.from(mergedById.values()).sort(
    (a, b) => new Date(b.openedAt || 0).getTime() - new Date(a.openedAt || 0).getTime()
  )

  writeListIfChanged('pdv_cash_registers', mergedRegisters)
}

/**
 * Sincronizar dados com Supabase (background)
 * Chamado periodicamente
 */
export async function syncWithSupabase(options?: { force?: boolean }) {
  if (!isSupabaseEnabled()) return
  if (isSyncing) {
    // Um sync já está rodando (talvez de outra conta): roda de novo ao terminar.
    if (options?.force) rerunRequested = true
    return
  }

  // Evita sobrescrever cache local com listas vazias antes do login.
  const userId = await getCurrentUserId()
  emitActivity()
  if (!userId) return

  // Garante que os dados locais em uso são desta conta antes de gravar qualquer coisa.
  await setStorageOwner(userId)
  const sessionStart = lastFullSyncOwner !== userId
  const fullSync = !!options?.force || sessionStart

  const now = Date.now()
  if (!fullSync && now - lastSyncTime < SYNC_INTERVAL) return

  isSyncing = true
  syncOwner = userId
  lastSyncTime = now
  emitActivity()

  try {
    slowSyncCycle = (slowSyncCycle + 1) % SLOW_SYNC_EVERY
    // Na primeira sincronização (e ao trocar de conta) baixa tudo, inclusive produtos e clientes.
    const isSlowCycle = fullSync || slowSyncCycle === 0
    if (isSlowCycle) {
      lastFullSyncOwner = userId
      slowSyncCycle = 0
    }

    // 1. Envia o que está na fila antes de baixar.
    await flushOutbox()

    // 2. Registros que se juntam pelo id.
    const results = await Promise.allSettled([
      syncLegacyPendingDeletions(),
      syncSales(userId),
      syncCashRegisters(),
      ...(isSlowCycle ? [
        syncDebtPayments(userId),
        syncAdjustments(userId),
        syncStockEntries(),
      ] : []),
    ])

    // 3. Fotos completas. O envio fica pausado para nenhuma operação ser
    //    confirmada no meio da busca e acabar contada duas vezes.
    await withOutboxPaused(async () => {
      results.push(...await Promise.allSettled([
        syncCustomerDebts(),
        ...(isSlowCycle ? [syncProducts(userId), syncCustomers(userId)] : []),
      ]))
      // 4. Uma vez por sessão: registros antigos que só existem neste computador.
      if (sessionStart && isSlowCycle) {
        results.push(...await Promise.allSettled([detectLocalOnlyRecords(userId)]))
      }
    })

    pruneDoneEntries(oldestSnapshotInUse())

    const failure = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (!ownerChanged()) {
      updateSyncState({
        lastDownloadAt: Date.now(),
        lastDownloadError: failure ? describeError(failure.reason) : null,
      })
    }
    if (failure) console.error('[Sync] Falha ao baixar dados:', failure.reason)
  } catch (error) {
    console.error('Erro na sincronização com Supabase:', error)
  } finally {
    isSyncing = false
    syncOwner = null
    emitActivity()
    if (rerunRequested) {
      rerunRequested = false
      void syncWithSupabase({ force: true })
    }
  }
}

/** Foto mais antiga ainda usada para calcular saldos (os concluídos depois dela não podem sumir). */
function oldestSnapshotInUse(): number | null {
  const state = getSyncState()
  const times = [state.productsSnapshotFrom, getDebtSnapshot()?.fetchedFrom].filter(
    (t): t is number => typeof t === 'number',
  )
  return times.length ? Math.min(...times) : null
}

// ============================================================================
// VENDAS, RECEBIMENTOS E EDIÇÕES (incremental)
// ============================================================================

function readLocalSales(): Sale[] {
  return readList<Sale>('pdv_sales')
}

function isSaleMissingItems(sale: Sale): boolean {
  if (sale.isDebtPayment) return false
  if (sale.total <= 0.01) return false
  return (sale.items?.length ?? 0) === 0
}

/** Recupera itens de vendas antigas a partir do Supabase (sale_items / ajustes). */
export async function repairLocalSalesMissingItems(options?: {
  saleId?: string
  saleIds?: string[]
}): Promise<number> {
  if (!isSupabaseEnabled()) return 0

  const userId = await getCurrentUserId()
  if (!userId) return 0

  const localSales = readLocalSales()
  const targetIdSet = options?.saleIds?.length
    ? new Set(options.saleIds)
    : options?.saleId
      ? new Set([options.saleId])
      : null

  const targets = localSales.filter((sale) => {
    if (!isSaleMissingItems(sale)) return false
    if (!targetIdSet) return true
    return targetIdSet.has(sale.id)
  })

  if (targets.length === 0) return 0

  const saleIds = targets.map((sale) => sale.id)
  const itemsBySaleId = await getSaleItemsBySaleIdsFromSupabase(saleIds)

  const stillMissingIds = saleIds.filter((id) => !(itemsBySaleId[id]?.length))
  if (stillMissingIds.length > 0) {
    const adjustmentItems = await getLatestAdjustmentItemsBySaleIdsFromSupabase(stillMissingIds)
    for (const [saleId, items] of Object.entries(adjustmentItems)) {
      if (items.length > 0) {
        itemsBySaleId[saleId] = items
      }
    }
  }

  let repaired = 0
  const updatedSales = readLocalSales().map((sale) => {
    const recoveredItems = itemsBySaleId[sale.id]
    if (!recoveredItems?.length || !isSaleMissingItems(sale)) return sale
    repaired += 1
    return { ...sale, items: recoveredItems }
  })

  if (repaired > 0) {
    writeListIfChanged('pdv_sales', updatedSales)
    console.debug(`[Sync] ${repaired} venda(s) recuperada(s) com itens do Supabase`)
  }

  return repaired
}

function mergeSaleItems(localItems: Sale['items'], remoteItems: Sale['items']): Sale['items'] {
  const local = localItems ?? []
  const remote = remoteItems ?? []

  if (remote.length === 0) return local
  if (local.length === 0) return remote

  if (local.length > remote.length) return local

  return remote.map(remoteItem => {
    const localItem = local.find(li => li.productId === remoteItem.productId)
    const productName = remoteItem.productName?.trim()
      ? remoteItem.productName
      : (localItem?.productName?.trim() || remoteItem.productName)

    return { ...remoteItem, productName }
  })
}

export function mergeSaleRecord(local: Sale, remote: Sale): Sale {
  // Cancelamento não se desfaz: vale o lado que já cancelou.
  const cancelled = local.status === 'cancelled' || remote.status === 'cancelled'
  const cancelSource = remote.status === 'cancelled' ? remote : local
  return {
    ...remote,
    items: mergeSaleItems(local.items, remote.items),
    payments: remote.payments?.length ? remote.payments : (local.payments ?? []),
    customerId: remote.customerId ?? local.customerId,
    customerName: remote.customerName ?? local.customerName,
    fiadoAmount: remote.fiadoAmount ?? local.fiadoAmount,
    isDebtPayment: local.isDebtPayment || remote.isDebtPayment,
    status: cancelled ? 'cancelled' : 'completed',
    cancelledAt: cancelled ? cancelSource.cancelledAt : undefined,
    cancelReason: cancelled ? cancelSource.cancelReason : undefined,
  }
}

/** Junta registros pelo id. Devolve a lista nova e se algo mudou. */
function mergeById<T extends { id: string }>(
  local: T[],
  remote: T[],
  merge: (local: T, remote: T) => T,
): { list: T[]; changed: boolean } {
  const indexById = new Map(local.map((item, index) => [item.id, index]))
  const list = local.slice()
  let changed = false
  for (const remoteItem of remote) {
    const index = indexById.get(remoteItem.id)
    if (index === undefined) {
      indexById.set(remoteItem.id, list.length)
      list.push(remoteItem)
      changed = true
      continue
    }
    const merged = merge(list[index], remoteItem)
    if (JSON.stringify(merged) !== JSON.stringify(list[index])) {
      list[index] = merged
      changed = true
    }
  }
  return { list, changed }
}

async function syncLegacyPendingDeletions() {
  const pendingDeletionIds = getPendingSaleDeletionIds()
  if (pendingDeletionIds.length === 0) return
  const results = await Promise.allSettled(
    pendingDeletionIds.map(async (saleId) => ({ saleId, deleted: await deleteSaleFromSupabase(saleId) }))
  )
  results.forEach((result) => {
    if (result.status === 'fulfilled' && result.value.deleted) {
      clearPendingSaleDeletion(result.value.saleId)
    }
  })
}

async function syncSales(userId: string) {
  const { sales: remoteSales, cursor } = await fetchSalesChangedSince(userId, getSyncState().salesCursor)
  if (ownerChanged()) return

  const pendingDeletion = new Set(getPendingSaleDeletionIds())
  const visibleRemote = remoteSales.filter((sale) => !pendingDeletion.has(sale.id))
  const local = readLocalSales()
  const localById = new Map(local.map((sale) => [sale.id, sale]))
  const { list, changed } = mergeById(local, visibleRemote, mergeSaleRecord)
  if (changed) writeListIfChanged('pdv_sales', list)
  updateSyncState({ salesCursor: cursor })

  // Repõe itens no Supabase quando a venda existe lá sem itens mas o local ainda tem.
  await Promise.allSettled(
    visibleRemote
      .filter((remote) => !remote.isDebtPayment && (remote.items?.length ?? 0) === 0)
      .map(async (remote) => {
        const localSale = localById.get(remote.id)
        if (localSale && (localSale.items?.length ?? 0) > 0) {
          await backfillSaleItemsToSupabase(remote.id, localSale.items)
        }
      })
  )

  if (remoteSales.length > 0) console.debug(`[Sync] ${remoteSales.length} venda(s) baixada(s)`)
  await repairLocalSalesMissingItems()
}

async function syncDebtPayments(userId: string) {
  const { payments, cursor } = await fetchDebtPaymentsChangedSince(userId, getSyncState().debtPaymentsCursor)
  if (ownerChanged()) return
  const { list, changed } = mergeById(readList<DebtPayment>('pdv_debt_payments'), payments, (local, remote) => ({
    ...remote,
    saleId: remote.saleId ?? local.saleId,
    cancelledAt: remote.cancelledAt ?? local.cancelledAt,
  }))
  if (changed) writeListIfChanged('pdv_debt_payments', list)
  updateSyncState({ debtPaymentsCursor: cursor })
}

async function syncAdjustments(userId: string) {
  const { adjustments, cursor } = await fetchAdjustmentsInsertedSince(userId, getSyncState().adjustmentsCursor)
  if (ownerChanged()) return
  const { list, changed } = mergeById(readList<SaleAdjustment>('pdv_sale_adjustments'), adjustments, (local, remote) => ({
    ...remote,
    items: remote.items.length ? remote.items : local.items,
  }))
  if (changed) writeListIfChanged('pdv_sale_adjustments', list)
  updateSyncState({ adjustmentsCursor: cursor })
}

async function syncCashRegisters() {
  const supabaseRegisters = await getCashRegistersFromSupabase()
  syncCashRegistersSnapshot(supabaseRegisters)
}

async function syncStockEntries() {
  const supabaseEntries = await getStockEntriesFromSupabase()
  if (supabaseEntries.length === 0) return
  const { list, changed } = mergeById(readList<{ id: string }>('pdv_stock_entries'), supabaseEntries, (_local, remote) => remote)
  if (changed) writeListIfChanged('pdv_stock_entries', list)
}

// ============================================================================
// FOTOS COMPLETAS: PRODUTOS, CLIENTES E DÍVIDAS
// ============================================================================

/**
 * Produtos do servidor + o que a foto ainda não inclui (cadastros, edições,
 * exclusões e movimentações de estoque na fila) + produtos que só existem
 * neste computador.
 */
export function buildProductsView(
  remote: Product[],
  local: Product[],
  entries: OutboxEntry[],
): Product[] {
  const byId = new Map(remote.map((p) => [p.id, p]))
  const deleted = new Set<string>()

  for (const entry of entries) {
    const op = entry.op
    if (op.type === 'product.create' && !byId.has(op.product.id)) {
      byId.set(op.product.id, { ...op.product, stock: op.initialStock })
      deleted.delete(op.product.id)
    } else if (op.type === 'product.update') {
      const current = byId.get(op.productId)
      if (current) {
        const merged = { ...current, ...op.updates }
        if (op.updates.isActive !== undefined) merged.status = op.updates.isActive ? 'active' : 'inactive'
        else if (op.updates.status !== undefined) merged.isActive = op.updates.status !== 'inactive'
        byId.set(op.productId, merged)
      }
    } else if (op.type === 'product.delete') {
      byId.delete(op.productId)
      deleted.add(op.productId)
    }
  }

  const stock = applyStockOverlay(new Map([...byId].map(([id, p]) => [id, p.stock])), entries)
  const result = [...byId.values()].map((p) => ({ ...p, stock: stock.get(p.id) ?? p.stock }))

  for (const p of local) {
    if (!byId.has(p.id) && !deleted.has(p.id)) result.push(p)
  }

  return result.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
}

export function buildCustomersView(remote: Customer[], local: Customer[], entries: OutboxEntry[]): Customer[] {
  const byId = new Map(remote.map((c) => [c.id, c]))
  for (const entry of entries) {
    const op = entry.op
    if (op.type === 'customer.create' && !byId.has(op.customer.id)) {
      byId.set(op.customer.id, op.customer)
    } else if (op.type === 'customer.update') {
      const current = byId.get(op.customerId)
      if (current) byId.set(op.customerId, { ...current, ...op.updates })
    }
  }
  const result = [...byId.values()]
  for (const c of local) {
    if (!byId.has(c.id)) result.push(c)
  }
  return result
}

async function syncProducts(userId: string) {
  const startedAt = Date.now()
  const remote = await fetchAllProducts(userId)
  if (ownerChanged()) return
  lastRemoteProductIds = new Set(remote.map((p) => p.id))

  const view = buildProductsView(remote, readList<Product>('pdv_products'), collectOverlayEntries(startedAt))
  writeListIfChanged('pdv_products', view)
  // O estado ativo/inativo passa a seguir a lista sincronizada.
  storage.setItem('pdv_product_active_map', JSON.stringify(
    Object.fromEntries(view.map((p) => [p.id, p.isActive !== false]))
  ))
  updateSyncState({ productsSnapshotFrom: startedAt })
}

async function syncCustomers(userId: string) {
  const startedAt = Date.now()
  const remote = await fetchAllCustomers(userId)
  if (ownerChanged()) return
  lastRemoteCustomerIds = new Set(remote.map((c) => c.id))

  const view = buildCustomersView(remote, readList<Customer>('pdv_customers'), collectOverlayEntries(startedAt))
  writeListIfChanged('pdv_customers', view)
  updateSyncState({ customersSnapshotFrom: startedAt })
}

async function syncCustomerDebts() {
  const startedAt = Date.now()
  const debts = await fetchCustomerDebts()
  if (ownerChanged()) return
  setDebtSnapshot({ fetchedFrom: startedAt, debts })
}

// ============================================================================
// REGISTROS QUE SÓ EXISTEM NESTE COMPUTADOR
// ============================================================================

function queuedIds(entries: OutboxEntry[]) {
  const ids = { products: new Set<string>(), customers: new Set<string>(), sales: new Set<string>(), debtPayments: new Set<string>(), adjustments: new Set<string>() }
  for (const { op } of entries) {
    if (op.type === 'product.create') ids.products.add(op.product.id)
    else if (op.type === 'customer.create') ids.customers.add(op.customer.id)
    else if (op.type === 'sale.finalize') ids.sales.add(op.sale.id)
    else if (op.type === 'debt_payment.create') ids.debtPayments.add(op.payment.id)
    else if (op.type === 'sale.adjust') ids.adjustments.add(op.adjustment.id)
  }
  return ids
}

async function detectLocalOnlyRecords(userId: string) {
  if (!lastRemoteProductIds || !lastRemoteCustomerIds) return
  const [saleIds, paymentIds, adjustmentIds] = await Promise.all([
    fetchAllSaleIds(userId),
    fetchAllDebtPaymentIds(userId),
    fetchAllAdjustmentIds(userId),
  ])
  if (ownerChanged()) return

  const queued = queuedIds([...getPendingEntries(), ...getDoneEntries()])
  const pendingDeletion = new Set(getPendingSaleDeletionIds())
  const remoteProducts = lastRemoteProductIds
  const remoteCustomers = lastRemoteCustomerIds

  const localOnly: LocalOnlyRecords = {
    ...EMPTY_LOCAL_ONLY,
    products: readList<Product>('pdv_products')
      .filter((p) => !remoteProducts.has(p.id) && !queued.products.has(p.id))
      .map((p) => p.id),
    customers: readList<Customer>('pdv_customers')
      .filter((c) => !remoteCustomers.has(c.id) && !queued.customers.has(c.id))
      .map((c) => c.id),
    sales: readLocalSales()
      .filter((s) => !saleIds.has(s.id) && !queued.sales.has(s.id) && !pendingDeletion.has(s.id))
      .map((s) => s.id),
    debtPayments: readList<DebtPayment>('pdv_debt_payments')
      .filter((p) => !paymentIds.has(p.id) && !queued.debtPayments.has(p.id))
      .map((p) => p.id),
    adjustments: readList<SaleAdjustment>('pdv_sale_adjustments')
      .filter((a) => !adjustmentIds.has(a.id) && !queued.adjustments.has(a.id))
      .map((a) => a.id),
  }

  updateSyncState({ localOnly, localOnlyCheckedAt: Date.now() })
}

// ============================================================================
// INICIALIZAÇÃO
// ============================================================================

/**
 * Iniciar sincronização periódica com Supabase
 * Chamado uma vez ao carregar o app
 */
export function initializeSync() {
  if (!isSupabaseEnabled()) return
  if (syncInitialized) return

  syncInitialized = true

  // Sincronizar imediatamente
  syncWithSupabase()

  // Sincronizar periodicamente
  syncIntervalId = setInterval(() => {
    syncWithSupabase()
  }, SYNC_INTERVAL)

  // Sincronizar quando o app ficar online
  if (!onlineHandlerRegistered) {
    window.addEventListener('online', handleOnline)
    onlineHandlerRegistered = true
  }

  if (import.meta.hot) {
    import.meta.hot.dispose(() => {
      if (syncIntervalId) {
        clearInterval(syncIntervalId)
      }
      syncIntervalId = null
      if (onlineHandlerRegistered) {
        window.removeEventListener('online', handleOnline)
      }
      onlineHandlerRegistered = false
      syncInitialized = false
      isSyncing = false
    })
  }
}

function handleOnline() {
  console.log('Online - sincronizando com Supabase...')
  void flushOutbox({ force: true })
  syncWithSupabase()
}
