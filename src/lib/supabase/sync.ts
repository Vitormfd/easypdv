// src/lib/supabase/sync.ts
/**
 * SINCRONIZAÇÃO HÍBRIDA: localStorage + Supabase
 * 
 * Estratégia:
 * - Sempre escreve em localStorage (rápido, offline)
 * - Se Supabase ativado, sincroniza em background
 * - Leitura: localStorage como fonte de verdade (offline-first)
 * - Sincronização: quando online, envia dados para Supabase
 */

import { getCurrentUserId, isSupabaseEnabled } from './client'
import { getStorageOwner, setStorageOwner, storage } from '../persist'
import {
  getProductsFromSupabase,
  saveProductToSupabase,
  updateProductInSupabase,
  deleteProductFromSupabase,
} from './services/products'
import {
  getCustomersFromSupabase,
  saveCustomerToSupabase,
  updateCustomerInSupabase,
  deleteCustomerFromSupabase,
} from './services/customers'
import {
  getSalesFromSupabase,
  saveSaleToSupabase,
  getSalesByDateRangeFromSupabase,
  deleteSaleFromSupabase,
  backfillSaleItemsToSupabase,
  getSaleItemsBySaleIdsFromSupabase,
} from './services/sales'
import { getLatestAdjustmentItemsBySaleIdsFromSupabase } from './services/sale-adjustments'
import type { Sale } from '@/types/pdv'
import {
  getCashRegistersFromSupabase,
  getOpenCashRegisterFromSupabase,
  openCashRegisterInSupabase,
  closeCashRegisterInSupabase,
} from './services/cash-register'
import {
  getDebtPaymentsFromSupabase,
  saveDebtPaymentToSupabase,
  getDebtPaymentsForCustomerFromSupabase,
} from './services/debt-payments'
import {
  getStockEntriesFromSupabase,
  saveStockEntryToSupabase,
  recordStockMovementInSupabase,
} from './services/stock'
import {
  getSaleAdjustmentsFromSupabase,
  getAdjustmentsForSaleFromSupabase,
  saveSaleAdjustmentToSupabase,
} from './services/sale-adjustments'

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
const SYNC_INTERVAL = 30000 // 30 segundos
const SLOW_SYNC_EVERY = 10  // dados estáticos a cada 10 ciclos (5 minutos)
const DATA_UPDATED_EVENT = 'pdv:data-updated'
const CASH_REOPEN_GRACE_MS = 30000
const PENDING_SALE_DELETIONS_KEY = 'pdv_sales_pending_deletions'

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

export function markSalePendingDeletion(saleId: string) {
  if (!saleId) return
  const ids = getPendingSaleDeletionIds()
  if (ids.includes(saleId)) return
  setPendingSaleDeletionIds([...ids, saleId])
}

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

function syncLocalSnapshot(key: string, data: unknown, options?: { preventShrink?: boolean }) {
  // A conta mudou durante o sync: estes dados são da conta anterior.
  if (syncOwner && getStorageOwner() !== syncOwner) return

  const next = JSON.stringify(data)
  const current = storage.getItem(key)

  if (options?.preventShrink) {
    try {
      const currentParsed = current ? JSON.parse(current) : []
      const nextParsed = Array.isArray(data) ? data : []
      if (Array.isArray(currentParsed) && currentParsed.length > nextParsed.length) {
        // Evita regressão visual quando a escrita local ainda não foi refletida no Supabase.
        return
      }
    } catch {
      // Se falhar parse, segue fluxo padrão de atualização.
    }
  }

  if (current !== next) {
    storage.setItem(key, next)
    notifyDataUpdated(key)
  }
}

function syncCashRegistersSnapshot(supabaseRegisters: unknown) {
  const nextRegisters = Array.isArray(supabaseRegisters)
    ? supabaseRegisters.filter(isSyncCashRegister)
    : []
  const currentRaw = storage.getItem('pdv_cash_registers')
  const currentRegisters: unknown = currentRaw ? JSON.parse(currentRaw) : []
  const localList = Array.isArray(currentRegisters)
    ? currentRegisters.filter(isSyncCashRegister)
    : []

  const hasLocalOpen = localList.some((r) => r.status === 'open')
  const hasSupabaseOpen = nextRegisters.some((r) => r.status === 'open')
  const justClosedAt = Number(storage.getItem('pdv_cash_just_closed_at') || 0)
  const inCloseGraceWindow = justClosedAt > 0 && (Date.now() - justClosedAt) < CASH_REOPEN_GRACE_MS

  // Evita "caixa fechado" falso por atraso de sincronização do registro aberto.
  if (hasLocalOpen && !hasSupabaseOpen) return
  // Evita "caixa aberto" falso logo após fechamento local.
  if (!hasLocalOpen && hasSupabaseOpen && inCloseGraceWindow) return

  const supabaseById = new Map(
    nextRegisters
      .map((r) => [r.id, r] as const)
  )

  const mergedById = new Map<string, SyncCashRegister>()

  for (const localRegister of localList) {
    if (!localRegister?.id) continue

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
    if (!remoteRegister?.id) continue
    if (!mergedById.has(remoteRegister.id)) {
      mergedById.set(remoteRegister.id, remoteRegister)
    }
  }

  const mergedRegisters = Array.from(mergedById.values()).sort(
    (a, b) => new Date(b.openedAt || 0).getTime() - new Date(a.openedAt || 0).getTime()
  )

  syncLocalSnapshot('pdv_cash_registers', mergedRegisters)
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
  if (!userId) return

  // Garante que os dados locais em uso são desta conta antes de gravar qualquer coisa.
  await setStorageOwner(userId)
  const fullSync = !!options?.force || lastFullSyncOwner !== userId

  const now = Date.now()
  if (!fullSync && now - lastSyncTime < SYNC_INTERVAL) return

  isSyncing = true
  syncOwner = userId
  lastSyncTime = now

  try {
    slowSyncCycle = (slowSyncCycle + 1) % SLOW_SYNC_EVERY
    // Na primeira sincronização (e ao trocar de conta) baixa tudo, inclusive produtos e clientes.
    const isSlowCycle = fullSync || slowSyncCycle === 0
    if (isSlowCycle) {
      lastFullSyncOwner = userId
      slowSyncCycle = 0
    }

    // Dados dinâmicos: sincronizados em todo ciclo (30s)
    const fastSyncs = [
      syncSalesInBackground(),
      syncCashRegistersInBackground(),
    ]

    // Dados estáticos: sincronizados a cada 10 ciclos (5 min) para reduzir carga no Supabase
    const slowSyncs = isSlowCycle ? [
      syncProductsInBackground(),
      syncCustomersInBackground(),
      syncDebtPaymentsInBackground(),
      syncStockEntriesInBackground(),
      syncSaleAdjustmentsInBackground(),
    ] : []

    await Promise.allSettled([...fastSyncs, ...slowSyncs])
  } catch (error) {
    console.error('Erro na sincronização com Supabase:', error)
  } finally {
    isSyncing = false
    syncOwner = null
    if (rerunRequested) {
      rerunRequested = false
      void syncWithSupabase({ force: true })
    }
  }
}

// ============================================================================
// BACKGROUND SYNCS (não bloqueia o frontend)
// ============================================================================

async function syncProductsInBackground() {
  try {
    const supabaseProducts = await getProductsFromSupabase()
    const localProductsRaw = storage.getItem('pdv_products')
    const localProducts = localProductsRaw ? JSON.parse(localProductsRaw) : []
    const localActiveById = new Map(
      (Array.isArray(localProducts) ? localProducts : []).map((p: any) => [p?.id, p?.isActive])
    )

    // OPTIMIZATION: Preserve local active states and merge with Supabase data
    const mergedProducts = supabaseProducts.map((p: any) => {
      if (typeof p.isActive !== 'boolean') {
        const localIsActive = localActiveById.get(p.id)
        if (typeof localIsActive === 'boolean') {
          return { ...p, isActive: localIsActive, status: localIsActive ? 'active' : 'inactive' }
        }
      }
      return p
    })

    syncLocalSnapshot('pdv_products', mergedProducts, { preventShrink: true })
    console.debug(`[Sync] ${mergedProducts.length} produtos sincronizados`)
  } catch (error) {
    console.error('[Sync] Erro ao sincronizar produtos:', error)
  }
}

async function syncCustomersInBackground() {
  try {
    const supabaseCustomers = await getCustomersFromSupabase()
    syncLocalSnapshot('pdv_customers', supabaseCustomers, { preventShrink: true })
    console.debug(`[Sync] ${supabaseCustomers.length} clientes sincronizados`)
  } catch (error) {
    console.error('[Sync] Erro ao sincronizar clientes:', error)
  }
}

function readLocalSales(): Sale[] {
  try {
    const raw = storage.getItem('pdv_sales')
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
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
  const updatedSales = localSales.map((sale) => {
    const recoveredItems = itemsBySaleId[sale.id]
    if (!recoveredItems?.length || !isSaleMissingItems(sale)) return sale
    repaired += 1
    return { ...sale, items: recoveredItems }
  })

  if (repaired > 0) {
    syncLocalSnapshot('pdv_sales', updatedSales, { preventShrink: true })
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

function mergeSaleRecord(local: Sale, remote: Sale): Sale {
  const mergedItems = mergeSaleItems(local.items, remote.items)

  return {
    ...remote,
    items: mergedItems,
    payments: remote.payments?.length ? remote.payments : (local.payments ?? []),
    customerId: remote.customerId ?? local.customerId,
    customerName: remote.customerName ?? local.customerName,
    fiadoAmount: remote.fiadoAmount ?? local.fiadoAmount,
    isDebtPayment: remote.isDebtPayment ?? local.isDebtPayment,
  }
}

function mergeSalesWithLocal(localSales: Sale[], remoteSales: Sale[]): Sale[] {
  const localById = new Map(localSales.map((sale) => [sale.id, sale]))
  const mergedById = new Map<string, Sale>()

  for (const remoteSale of remoteSales) {
    const localSale = localById.get(remoteSale.id)
    mergedById.set(remoteSale.id, localSale ? mergeSaleRecord(localSale, remoteSale) : remoteSale)
  }

  for (const localSale of localSales) {
    if (!mergedById.has(localSale.id)) {
      mergedById.set(localSale.id, localSale)
    }
  }

  return Array.from(mergedById.values())
}

async function syncSalesInBackground() {
  try {
    const pendingDeletionIds = getPendingSaleDeletionIds()
    if (pendingDeletionIds.length > 0) {
      const deletionResults = await Promise.allSettled(
        pendingDeletionIds.map(async (saleId) => ({ saleId, deleted: await deleteSaleFromSupabase(saleId) }))
      )

      deletionResults.forEach((result) => {
        if (result.status === 'fulfilled' && result.value.deleted) {
          clearPendingSaleDeletion(result.value.saleId)
        }
      })
    }

    // OPTIMIZATION: Only sync recent sales (last 30 days) to reduce payload
    // Local storage already has older sales
    const thirtyDaysAgo = new Date()
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30)
    const supabaseSales = await getSalesByDateRangeFromSupabase(thirtyDaysAgo, new Date())
    const activePendingDeletionIds = new Set(getPendingSaleDeletionIds())
    const visibleSupabaseSales = supabaseSales.filter((sale) => !activePendingDeletionIds.has(sale.id))
    
    const localSalesRaw = storage.getItem('pdv_sales')
    const localSales: Sale[] = Array.isArray(localSalesRaw ? JSON.parse(localSalesRaw) : [])
      ? (localSalesRaw ? JSON.parse(localSalesRaw) : [])
      : []
    const visibleLocalSales = localSales.filter((sale) => !activePendingDeletionIds.has(sale.id))

    const recentLocalSales = visibleLocalSales.filter((sale) => {
      const createdAt = new Date(sale.createdAt)
      return Number.isFinite(createdAt.getTime()) && createdAt >= thirtyDaysAgo
    })

    const mergedRecentSales = mergeSalesWithLocal(recentLocalSales, visibleSupabaseSales)
    const mergedRecentIds = new Set(mergedRecentSales.map((sale) => sale.id))
    const olderLocalSales = visibleLocalSales.filter((sale) => !mergedRecentIds.has(sale.id))
    const mergedSales = [...olderLocalSales, ...mergedRecentSales]

    // Repõe itens no Supabase quando a venda existe lá sem itens mas o local ainda tem.
    // Vendas que não existem no Supabase ficam de fora: inserir itens nelas é
    // barrado pelo RLS (403) e repetia a cada sync.
    const remoteSalesById = new Map(visibleSupabaseSales.map((remote) => [remote.id, remote]))
    await Promise.allSettled(
      mergedRecentSales
        .filter((sale) => (sale.items?.length ?? 0) > 0)
        .map(async (sale) => {
          const remoteSale = remoteSalesById.get(sale.id)
          if (remoteSale && (remoteSale.items?.length ?? 0) === 0) {
            await backfillSaleItemsToSupabase(sale.id, sale.items)
          }
        })
    )

    syncLocalSnapshot('pdv_sales', mergedSales, { preventShrink: true })
    console.debug(`[Sync] ${visibleSupabaseSales.length} vendas sincronizadas (últimos 30 dias)`)

    await repairLocalSalesMissingItems()
  } catch (error) {
    console.error('[Sync] Erro ao sincronizar vendas:', error)
  }
}

async function syncCashRegistersInBackground() {
  try {
    const supabaseRegisters = await getCashRegistersFromSupabase()
    syncCashRegistersSnapshot(supabaseRegisters)
    console.debug(`[Sync] ${supabaseRegisters.length} caixas sincronizadas`)
  } catch (error) {
    console.error('[Sync] Erro ao sincronizar caixas:', error)
  }
}

async function syncDebtPaymentsInBackground() {
  try {
    const supabasePayments = await getDebtPaymentsFromSupabase()
    syncLocalSnapshot('pdv_debt_payments', supabasePayments, { preventShrink: true })
    console.debug(`[Sync] ${supabasePayments.length} pagamentos de dívida sincronizados`)
  } catch (error) {
    console.error('[Sync] Erro ao sincronizar pagamentos de dívida:', error)
  }
}

async function syncStockEntriesInBackground() {
  try {
    const supabaseEntries = await getStockEntriesFromSupabase()
    syncLocalSnapshot('pdv_stock_entries', supabaseEntries)
    console.debug(`[Sync] ${supabaseEntries.length} entradas de estoque sincronizadas`)
  } catch (error) {
    console.error('[Sync] Erro ao sincronizar estoque:', error)
  }
}

async function syncSaleAdjustmentsInBackground() {
  try {
    const supabaseAdjustments = await getSaleAdjustmentsFromSupabase()
    syncLocalSnapshot('pdv_sale_adjustments', supabaseAdjustments)
    console.debug(`[Sync] ${supabaseAdjustments.length} ajustes de venda sincronizados`)
  } catch (error) {
    console.error('[Sync] Erro ao sincronizar ajustes:', error)
  }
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
  syncWithSupabase()
}
