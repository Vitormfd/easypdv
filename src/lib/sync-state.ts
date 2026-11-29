// src/lib/sync-state.ts
/**
 * Estado da sincronização de cada conta: até onde já baixamos cada tabela,
 * quando foi tirada a última "foto" do servidor e quais registros existem só
 * neste computador. Fica no armazenamento local separado por conta.
 */
import { storage } from './persist'

const SYNC_STATE_KEY = 'pdv_sync_state'
const DEBTS_KEY = 'pdv_customer_debts'

export type LocalOnlyKind = 'products' | 'customers' | 'sales' | 'debtPayments' | 'adjustments'

/** Registros que existem neste computador e não no servidor (versões antigas que falharam ao enviar). */
export type LocalOnlyRecords = Record<LocalOnlyKind, string[]>

export interface SyncState {
  /** Maior updated_at de venda já baixado. */
  salesCursor?: string | null
  debtPaymentsCursor?: string | null
  adjustmentsCursor?: string | null
  /** Momento em que começou a busca da última lista completa de produtos/clientes. */
  productsSnapshotFrom?: number
  customersSnapshotFrom?: number
  localOnly?: LocalOnlyRecords
  localOnlyCheckedAt?: number
  lastDownloadAt?: number
  lastDownloadError?: string | null
}

/** Dívida de cada cliente calculada no servidor. */
export interface DebtSnapshot {
  /** Momento em que a busca começou: operações enviadas depois disso ainda não estão nos valores. */
  fetchedFrom: number
  debts: Record<string, number>
}

export const EMPTY_LOCAL_ONLY: LocalOnlyRecords = {
  products: [],
  customers: [],
  sales: [],
  debtPayments: [],
  adjustments: [],
}

const jsonCache = new Map<string, { raw: string; value: unknown }>()

/** Lê e converte o JSON só quando o texto salvo muda (é consultado muitas vezes por tela). */
function readJson<T>(key: string): T | null {
  try {
    const raw = storage.getItem(key)
    if (!raw) return null
    const cached = jsonCache.get(key)
    if (cached && cached.raw === raw) return cached.value as T
    const value = JSON.parse(raw) as T
    jsonCache.set(key, { raw, value })
    return value
  } catch {
    return null
  }
}

export function getSyncState(): SyncState {
  return { ...(readJson<SyncState>(SYNC_STATE_KEY) ?? {}) }
}

export function updateSyncState(patch: Partial<SyncState>): SyncState {
  const next = { ...getSyncState(), ...patch }
  storage.setItem(SYNC_STATE_KEY, JSON.stringify(next))
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('pdv:data-updated', { detail: { key: SYNC_STATE_KEY } }))
  }
  return next
}

export function getLocalOnly(): LocalOnlyRecords {
  return { ...EMPTY_LOCAL_ONLY, ...(getSyncState().localOnly ?? {}) }
}

export function isLocalOnly(kind: LocalOnlyKind, id: string): boolean {
  return getLocalOnly()[kind].includes(id)
}

export function removeLocalOnly(kind: LocalOnlyKind, ids: string[]) {
  if (ids.length === 0) return
  const remove = new Set(ids)
  const current = getLocalOnly()
  updateSyncState({ localOnly: { ...current, [kind]: current[kind].filter((id) => !remove.has(id)) } })
}

export function getDebtSnapshot(): DebtSnapshot | null {
  const snapshot = readJson<DebtSnapshot>(DEBTS_KEY)
  return snapshot && typeof snapshot.fetchedFrom === 'number' && snapshot.debts ? snapshot : null
}

export function setDebtSnapshot(snapshot: DebtSnapshot) {
  storage.setItem(DEBTS_KEY, JSON.stringify(snapshot))
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('pdv:data-updated', { detail: { key: DEBTS_KEY } }))
  }
}
