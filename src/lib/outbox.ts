// src/lib/outbox.ts
/**
 * Fila de envio (outbox).
 *
 * Toda gravação que precisa chegar ao servidor (venda, cancelamento, entrada
 * de estoque, cliente...) vira um item desta fila, guardado no armazenamento
 * local da conta. A fila é enviada em ordem e cada item só sai dela quando o
 * servidor confirma. Se a internet cair, os itens ficam guardados e são
 * reenviados depois, com espera crescente entre as tentativas.
 *
 * Reenviar é seguro: cada operação tem id próprio e o servidor ignora o que
 * já recebeu.
 *
 * Um item que falha bloqueia só os itens seguintes que dependem dele (mesma
 * venda, mesmo produto, mesmo cliente). O resto da fila continua.
 *
 * Itens enviados ficam um tempo na lista de concluídos: o saldo de estoque e a
 * dívida mostrados na tela são "foto do servidor + operações que a foto ainda
 * não inclui" (ver collectOverlayEntries).
 */
import type {
  CashRegister,
  Customer,
  DebtPayment,
  Product,
  Sale,
  SaleAdjustment,
  StockMovement,
} from '@/types/pdv'
import { getStorageOwner, storage } from './persist'

const OUTBOX_KEY = 'pdv_outbox'
const DONE_KEY = 'pdv_outbox_done'
const OUTBOX_EVENT = 'pdv:outbox-updated'
const MAX_DONE_ENTRIES = 2000
const MAX_DONE_AGE_MS = 24 * 60 * 60 * 1000
const BASE_RETRY_MS = 5000
const MAX_RETRY_MS = 5 * 60 * 1000

export type OutboxOp =
  | { type: 'sale.finalize'; sale: Sale; applyStock: boolean }
  | { type: 'sale.cancel'; saleId: string; reason: string; cancelledAt: string; debtPaymentId?: string }
  | { type: 'sale.adjust'; adjustment: SaleAdjustment; applyStock: boolean }
  | { type: 'stock.movement'; movement: StockMovement }
  | { type: 'product.create'; product: Product; initialStock: number }
  | { type: 'product.update'; productId: string; updates: Partial<Product> }
  | { type: 'product.delete'; productId: string }
  | { type: 'customer.create'; customer: Customer }
  | { type: 'customer.update'; customerId: string; updates: Partial<Customer> }
  | { type: 'debt_payment.create'; payment: DebtPayment }
  | { type: 'cash.open'; register: CashRegister }
  | { type: 'cash.close'; register: CashRegister }

export type OutboxOpType = OutboxOp['type']

export interface OutboxEffects {
  /** Variação de estoque por produto que a operação causa. */
  stockDeltas?: Record<string, number>
  /** Inventário: o estoque do produto passa a ser este valor. */
  stockSet?: { productId: string; value: number }
  /** Variação da dívida por cliente. */
  debtDeltas?: Record<string, number>
}

export interface OutboxEntry extends OutboxEffects {
  id: string
  op: OutboxOp
  createdAt: string
  attempts: number
  nextAttemptAt?: number
  lastError?: string
  lastErrorAt?: number
  /** Quando o servidor confirmou (só em itens concluídos). */
  doneAt?: number
  /** Resposta do servidor (ex.: diferença aplicada num inventário). */
  result?: unknown
}

export type OutboxErrorKind = 'network' | 'auth' | 'schema' | 'error'

export type OutboxState =
  | 'idle'          // nada pendente
  | 'pending'       // há itens esperando a próxima tentativa
  | 'sending'
  | 'offline'
  | 'error'         // algum item falhou e vai ser tentado de novo
  | 'migration'     // o banco ainda não tem as funções novas
  | 'logged_out'

export interface OutboxStatus {
  state: OutboxState
  pending: number
  failing: number
  lastSuccessAt?: number
  lastError?: string
}

export interface OutboxConfig {
  execute: (op: OutboxOp) => Promise<unknown>
  getUserId: () => Promise<string | null>
}

let config: OutboxConfig | null = null
let flushing: Promise<void> | null = null
let rerunRequested = false
let flushTimer: ReturnType<typeof setTimeout> | null = null
let pauseCount = 0
let flushWhenResumed = false
let status: OutboxStatus = { state: 'idle', pending: 0, failing: 0 }
const listeners = new Set<(status: OutboxStatus) => void>()

function genId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

function readList(key: string): OutboxEntry[] {
  try {
    const raw = storage.getItem(key)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeList(key: string, entries: OutboxEntry[]) {
  storage.setItem(key, JSON.stringify(entries))
}

function emit() {
  const pending = readList(OUTBOX_KEY)
  status = {
    ...status,
    pending: pending.length,
    failing: pending.filter((e) => e.lastError).length,
  }
  if (status.pending === 0 && (status.state === 'pending' || status.state === 'error')) {
    status = { ...status, state: 'idle', lastError: undefined }
  }
  listeners.forEach((listener) => listener(status))
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OUTBOX_EVENT, { detail: status }))
  }
}

function setState(state: OutboxState, lastError?: string) {
  status = { ...status, state, lastError }
  emit()
}

export function configureOutbox(next: OutboxConfig) {
  config = next
}

export function getOutboxStatus(): OutboxStatus {
  return status
}

export function subscribeOutbox(listener: (status: OutboxStatus) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getPendingEntries(): OutboxEntry[] {
  return readList(OUTBOX_KEY)
}

export function getDoneEntries(): OutboxEntry[] {
  return readList(DONE_KEY)
}

/** Adiciona uma operação ao fim da fila e agenda o envio. */
export function enqueue(op: OutboxOp, effects: OutboxEffects = {}): OutboxEntry {
  const entry: OutboxEntry = {
    id: genId(),
    op,
    createdAt: new Date().toISOString(),
    attempts: 0,
    ...cleanEffects(effects),
  }
  writeList(OUTBOX_KEY, [...readList(OUTBOX_KEY), entry])
  if (status.state === 'idle') status = { ...status, state: 'pending' }
  emit()
  scheduleFlush()
  return entry
}

function cleanEffects(effects: OutboxEffects): OutboxEffects {
  const result: OutboxEffects = {}
  const stock = Object.entries(effects.stockDeltas ?? {}).filter(([, v]) => v !== 0)
  const debt = Object.entries(effects.debtDeltas ?? {}).filter(([, v]) => Math.abs(v) >= 0.005)
  if (stock.length) result.stockDeltas = Object.fromEntries(stock)
  if (debt.length) result.debtDeltas = Object.fromEntries(debt)
  if (effects.stockSet) result.stockSet = effects.stockSet
  return result
}

/** Põe várias operações na fila de uma vez (uma gravação só, para listas grandes). */
export function enqueueMany(items: Array<{ op: OutboxOp; effects?: OutboxEffects }>): OutboxEntry[] {
  if (items.length === 0) return []
  const createdAt = new Date().toISOString()
  const entries = items.map(({ op, effects }) => ({
    id: genId(),
    op,
    createdAt,
    attempts: 0,
    ...cleanEffects(effects ?? {}),
  }))
  writeList(OUTBOX_KEY, [...readList(OUTBOX_KEY), ...entries])
  if (status.state === 'idle') status = { ...status, state: 'pending' }
  emit()
  scheduleFlush()
  return entries
}

/** Tira da fila (sem enviar) os itens que a função escolher. Devolve os retirados. */
export function removePendingEntries(predicate: (entry: OutboxEntry) => boolean): OutboxEntry[] {
  const all = readList(OUTBOX_KEY)
  const removed = all.filter(predicate)
  if (removed.length === 0) return []
  writeList(OUTBOX_KEY, all.filter((entry) => !predicate(entry)))
  emit()
  return removed
}

/** Remove um item da fila sem enviar (ação manual do usuário). */
export function discardEntry(entryId: string) {
  writeList(OUTBOX_KEY, readList(OUTBOX_KEY).filter((e) => e.id !== entryId))
  emit()
}

/** Registros que a operação toca; itens com chaves em comum são enviados em ordem. */
export function entryKeys(op: OutboxOp): string[] {
  switch (op.type) {
    case 'sale.finalize': {
      const keys = [`sale:${op.sale.id}`]
      if (op.sale.customerId) keys.push(`customer:${op.sale.customerId}`)
      for (const item of op.sale.items ?? []) keys.push(`product:${item.productId}`)
      return keys
    }
    case 'sale.cancel':
      return [`sale:${op.saleId}`]
    case 'sale.adjust':
      return [
        `sale:${op.adjustment.saleId}`,
        ...(op.adjustment.items ?? []).map((item) => `product:${item.productId}`),
      ]
    case 'stock.movement':
      return [`product:${op.movement.productId}`]
    case 'product.create':
      return [`product:${op.product.id}`]
    case 'product.update':
    case 'product.delete':
      return [`product:${op.productId}`]
    case 'customer.create':
      return [`customer:${op.customer.id}`]
    case 'customer.update':
      return [`customer:${op.customerId}`]
    case 'debt_payment.create': {
      const keys = [`customer:${op.payment.customerId}`]
      if (op.payment.saleId) keys.push(`sale:${op.payment.saleId}`)
      return keys
    }
    case 'cash.open':
    case 'cash.close':
      return [`cash:${op.register.id}`]
  }
}

export function classifyError(error: unknown): OutboxErrorKind {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'network'
  const err = (error ?? {}) as { code?: unknown; message?: unknown; name?: unknown; status?: unknown }
  const code = typeof err.code === 'string' ? err.code : ''
  const message = String(err.message ?? error ?? '')
  if (code === 'PGRST202' || code === '42883' || code === '42703' || code === 'PGRST204') return 'schema'
  if (/could not find the function|schema cache/i.test(message)) return 'schema'
  if (err.name === 'AuthRetryableFetchError') return 'network'
  if (/failed to fetch|networkerror|load failed|fetch failed|network request failed|err_internet|timed? ?out/i.test(message)) {
    return 'network'
  }
  if (code === '28000' || code === 'PGRST301' || code === 'PGRST303' || /not_authenticated|jwt expired|invalid jwt/i.test(message)) {
    return 'auth'
  }
  return 'error'
}

const ERROR_MESSAGES: Record<string, string> = {
  customer_not_found: 'O cliente desta operação ainda não está no servidor',
  product_not_found: 'O produto desta operação não está no servidor',
  sale_not_found: 'A venda desta operação ainda não está no servidor',
  sale_cancelled: 'A venda foi cancelada antes de a edição chegar ao servidor',
  not_found: 'O registro ainda não está no servidor',
}

export function describeError(error: unknown): string {
  const err = (error ?? {}) as { code?: unknown; message?: unknown; details?: unknown }
  const message = String(err.message ?? error ?? 'Erro desconhecido')
  for (const [key, text] of Object.entries(ERROR_MESSAGES)) {
    if (message.includes(key)) return text
  }
  if (err.code === '23505') {
    if (/code/i.test(message)) return 'Já existe outro produto com este código no servidor'
    if (/cpf/i.test(message)) return 'Já existe outro cliente com este CPF'
    return 'Registro duplicado no servidor'
  }
  if (classifyError(error) === 'schema') {
    return 'O banco de dados precisa da atualização da Fase 1 (SQL ainda não executado)'
  }
  return message
}

export function retryDelay(attempts: number): number {
  return Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.max(0, attempts - 1))
}

function markDone(entryId: string, result: unknown) {
  const pending = readList(OUTBOX_KEY)
  const entry = pending.find((e) => e.id === entryId)
  writeList(OUTBOX_KEY, pending.filter((e) => e.id !== entryId))
  if (entry) {
    const done: OutboxEntry = {
      ...entry,
      doneAt: Date.now(),
      result,
      lastError: undefined,
      lastErrorAt: undefined,
      nextAttemptAt: undefined,
    }
    writeList(DONE_KEY, [...readList(DONE_KEY), done])
  }
}

function markFailed(entryId: string, error: unknown) {
  const now = Date.now()
  const pending = readList(OUTBOX_KEY).map((e) => {
    if (e.id !== entryId) return e
    const attempts = e.attempts + 1
    return {
      ...e,
      attempts,
      lastError: describeError(error),
      lastErrorAt: now,
      nextAttemptAt: now + retryDelay(attempts),
    }
  })
  writeList(OUTBOX_KEY, pending)
}

/**
 * Apaga concluídos antigos. Mantém os que ainda podem faltar na foto mais
 * antiga em uso (`keepAfter`), para o saldo mostrado não voltar atrás.
 */
export function pruneDoneEntries(keepAfter: number | null) {
  const now = Date.now()
  const done = readList(DONE_KEY)
  const kept = done
    .filter((e) => {
      const doneAt = e.doneAt ?? 0
      if (now - doneAt > MAX_DONE_AGE_MS) return false
      if (keepAfter === null) return true
      return doneAt >= keepAfter - 60_000
    })
    .slice(-MAX_DONE_ENTRIES)
  if (kept.length !== done.length) writeList(DONE_KEY, kept)
}

export function scheduleFlush(delayMs = 400) {
  if (flushTimer) clearTimeout(flushTimer)
  flushTimer = setTimeout(() => {
    flushTimer = null
    void flushOutbox()
  }, delayMs)
}

/**
 * Pausa o envio enquanto uma foto do servidor é baixada, para nenhuma
 * operação ser confirmada no meio da busca (ela poderia ser contada duas
 * vezes). Espera o envio em andamento terminar.
 */
export async function withOutboxPaused<T>(fn: () => Promise<T>): Promise<T> {
  pauseCount += 1
  try {
    if (flushing) await flushing
    return await fn()
  } finally {
    pauseCount -= 1
    if (pauseCount === 0 && flushWhenResumed) {
      flushWhenResumed = false
      scheduleFlush(0)
    }
  }
}

async function withTabLock(owner: string, fn: () => Promise<void>) {
  const locks = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined
  if (!locks?.request) {
    await fn()
    return
  }
  // Só uma aba envia a fila de cada conta por vez.
  await locks.request(`easypdv-outbox-${owner}`, { ifAvailable: true }, async (lock) => {
    if (!lock) return
    await fn()
  })
}

/** Envia o que estiver pendente. `force` ignora a espera entre tentativas. */
export function flushOutbox(options?: { force?: boolean }): Promise<void> {
  if (pauseCount > 0) {
    flushWhenResumed = true
    return Promise.resolve()
  }
  if (flushing) {
    rerunRequested = true
    return flushing
  }
  flushing = runFlush(!!options?.force).finally(() => {
    flushing = null
    if (rerunRequested) {
      rerunRequested = false
      scheduleFlush(0)
    }
  })
  return flushing
}

async function runFlush(force: boolean) {
  if (!config) return
  if (readList(OUTBOX_KEY).length === 0) {
    emit()
    return
  }

  const owner = getStorageOwner()
  let userId: string | null = null
  try {
    userId = await config.getUserId()
  } catch (error) {
    setState(classifyError(error) === 'network' ? 'offline' : 'logged_out')
    return
  }
  if (!owner || !userId || userId !== owner) {
    setState(typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'logged_out')
    return
  }

  await withTabLock(owner, async () => {
    const execute = config!.execute
    const blocked = new Set<string>()
    const now = Date.now()
    let stopped: OutboxState | null = null
    let stopMessage: string | undefined
    let hadFailure = false
    let nextWakeAt: number | null = null

    setState('sending')

    for (const entry of readList(OUTBOX_KEY)) {
      // A conta mudou no meio do envio: para aqui.
      if (getStorageOwner() !== owner) {
        stopped = 'logged_out'
        break
      }
      const keys = entryKeys(entry.op)
      if (keys.some((key) => blocked.has(key))) continue

      if (!force && entry.nextAttemptAt && entry.nextAttemptAt > now) {
        keys.forEach((key) => blocked.add(key))
        nextWakeAt = Math.min(nextWakeAt ?? entry.nextAttemptAt, entry.nextAttemptAt)
        hadFailure = hadFailure || !!entry.lastError
        continue
      }

      try {
        const result = await execute(entry.op)
        markDone(entry.id, result ?? null)
        status = { ...status, lastSuccessAt: Date.now() }
        emit()
      } catch (error) {
        const kind = classifyError(error)
        if (kind === 'network') {
          stopped = 'offline'
          break
        }
        if (kind === 'auth') {
          stopped = 'logged_out'
          break
        }
        markFailed(entry.id, error)
        if (kind === 'schema') {
          stopped = 'migration'
          stopMessage = describeError(error)
          break
        }
        hadFailure = true
        stopMessage = describeError(error)
        keys.forEach((key) => blocked.add(key))
        const failed = readList(OUTBOX_KEY).find((e) => e.id === entry.id)
        if (failed?.nextAttemptAt) nextWakeAt = Math.min(nextWakeAt ?? failed.nextAttemptAt, failed.nextAttemptAt)
        console.error('[Outbox] Falha ao enviar', entry.op.type, error)
      }
    }

    const remaining = readList(OUTBOX_KEY)
    if (stopped) {
      setState(stopped, stopMessage)
    } else if (remaining.length === 0) {
      setState('idle')
    } else {
      const failing = remaining.find((e) => e.lastError)
      setState(hadFailure || failing ? 'error' : 'pending', stopMessage ?? failing?.lastError)
    }

    // Agenda a próxima tentativa de quem está esperando.
    if (!stopped && nextWakeAt !== null) {
      scheduleFlush(Math.max(1000, nextWakeAt - Date.now()))
    }
  })
}

// ---------------------------------------------------------------------------
// Saldos "foto do servidor + operações ainda não incluídas"
// ---------------------------------------------------------------------------

/**
 * Operações que uma foto tirada a partir de `since` ainda não inclui:
 * as pendentes e as confirmadas depois de `since`. Em ordem de criação.
 */
export function collectOverlayEntries(since: number): OutboxEntry[] {
  const done = readList(DONE_KEY).filter((e) => (e.doneAt ?? 0) > since)
  return [...done, ...readList(OUTBOX_KEY)].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

/** Estoque do servidor com as operações que a foto ainda não inclui. */
export function applyStockOverlay(stockById: Map<string, number>, entries: OutboxEntry[]): Map<string, number> {
  const result = new Map(stockById)
  for (const entry of entries) {
    if (entry.stockSet) {
      const { productId, value } = entry.stockSet
      if (entry.doneAt) {
        const delta = Number((entry.result as { delta?: unknown } | null)?.delta)
        if (Number.isFinite(delta) && result.has(productId)) {
          result.set(productId, roundQty((result.get(productId) ?? 0) + delta))
        }
      } else if (result.has(productId)) {
        result.set(productId, value)
      }
    }
    for (const [productId, delta] of Object.entries(entry.stockDeltas ?? {})) {
      if (result.has(productId)) result.set(productId, roundQty((result.get(productId) ?? 0) + delta))
    }
  }
  return result
}

/** Soma das variações de dívida por cliente. */
export function sumDebtDeltas(entries: OutboxEntry[]): Record<string, number> {
  const result: Record<string, number> = {}
  for (const entry of entries) {
    for (const [customerId, delta] of Object.entries(entry.debtDeltas ?? {})) {
      result[customerId] = (result[customerId] ?? 0) + delta
    }
  }
  return result
}

export function roundQty(value: number): number {
  return Math.round(value * 1000) / 1000
}

/** Só para testes. */
export function resetOutboxForTests() {
  config = null
  flushing = null
  rerunRequested = false
  if (flushTimer) clearTimeout(flushTimer)
  flushTimer = null
  pauseCount = 0
  flushWhenResumed = false
  status = { state: 'idle', pending: 0, failing: 0 }
  listeners.clear()
}
