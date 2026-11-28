// src/lib/persist.ts
/**
 * Armazenamento local dos dados do PDV.
 *
 * As listas grandes (vendas, produtos, clientes...) ficavam no localStorage,
 * que tem limite de ~5 MB por site. Lojas com muitas vendas estouravam esse
 * limite e a venda não era gravada ("memória do navegador cheia").
 *
 * Agora essas listas ficam no IndexedDB (limite de centenas de MB), com um
 * cache em memória para que a leitura continue síncrona, como antes.
 * Chaves pequenas (configurações) continuam no localStorage.
 *
 * Se o IndexedDB não estiver disponível, tudo continua no localStorage.
 */

const DB_NAME = 'easypdv'
const DB_VERSION = 1
const STORE_NAME = 'kv'
const CHANNEL_NAME = 'easypdv-storage'
const DATA_UPDATED_EVENT = 'pdv:data-updated'

/** Chaves que vão para o IndexedDB. Todas guardam um array JSON de registros com `id`. */
export const PERSISTED_KEYS: ReadonlySet<string> = new Set([
  'pdv_sales',
  'pdv_sale_adjustments',
  'pdv_products',
  'pdv_customers',
  'pdv_debt_payments',
  'pdv_stock_entries',
  'pdv_cash_registers',
])

const cache = new Map<string, string>()
let db: IDBDatabase | null = null
let useIndexedDb = false
let writeChain: Promise<void> = Promise.resolve()
let channel: BroadcastChannel | null = null

function localGet(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function localRemove(key: string) {
  try {
    localStorage.removeItem(key)
  } catch {
    // ignore
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB indisponível'))
      return
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('IndexedDB bloqueado'))
  })
}

function idbReadAll(database: IDBDatabase): Promise<Map<string, string>> {
  return new Promise((resolve, reject) => {
    const result = new Map<string, string>()
    const tx = database.transaction(STORE_NAME, 'readonly')
    const request = tx.objectStore(STORE_NAME).openCursor()
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) return
      if (typeof cursor.value === 'string') result.set(String(cursor.key), cursor.value)
      cursor.continue()
    }
    tx.oncomplete = () => resolve(result)
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

function idbWrite(database: IDBDatabase, key: string, value: string | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = database.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    if (value === null) store.delete(key)
    else store.put(value, key)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

/** Grava no IndexedDB em ordem, sem bloquear a tela. */
function persistInBackground(key: string, value: string | null) {
  const database = db
  if (!database) return
  writeChain = writeChain
    .then(() => idbWrite(database, key, value))
    .catch((error) => {
      console.error(`[Storage] Falha ao gravar "${key}" no IndexedDB:`, error)
    })
}

/**
 * Junta duas listas JSON de registros com `id`. Registros de `preferred`
 * substituem os de mesmo id em `base`; os demais são mantidos.
 * Usado quando há dados no localStorage e no IndexedDB ao mesmo tempo
 * (por exemplo, uma aba com a versão antiga do app continuou gravando).
 */
export function mergeRecordLists(baseRaw: string | null | undefined, preferredRaw: string): string {
  let base: unknown
  let preferred: unknown
  try {
    base = baseRaw ? JSON.parse(baseRaw) : []
    preferred = JSON.parse(preferredRaw)
  } catch {
    return preferredRaw
  }
  if (!Array.isArray(base) || !Array.isArray(preferred)) return preferredRaw

  const merged = new Map<string, unknown>()
  const withoutId: unknown[] = []
  for (const list of [base, preferred]) {
    for (const item of list) {
      const id = item && typeof item === 'object' ? (item as { id?: unknown }).id : undefined
      if (typeof id === 'string' && id) merged.set(id, item)
      else withoutId.push(item)
    }
  }
  return JSON.stringify([...merged.values(), ...withoutId])
}

function handleChannelMessage(event: MessageEvent) {
  const data = event.data as { key?: unknown; value?: unknown } | null
  if (!data || typeof data.key !== 'string' || !PERSISTED_KEYS.has(data.key)) return
  if (typeof data.value === 'string') cache.set(data.key, data.value)
  else cache.delete(data.key)
  window.dispatchEvent(new CustomEvent(DATA_UPDATED_EVENT, { detail: { key: data.key } }))
}

/**
 * Carrega os dados do IndexedDB para a memória e migra o que ainda estiver
 * no localStorage. Deve terminar antes de o app ler qualquer dado.
 */
export async function initStorage(): Promise<void> {
  try {
    const database = await openDb()
    const stored = await idbReadAll(database)

    for (const key of PERSISTED_KEYS) {
      const legacy = localGet(key)
      if (legacy !== null) {
        const value = stored.has(key) ? mergeRecordLists(stored.get(key), legacy) : legacy
        await idbWrite(database, key, value)
        cache.set(key, value)
        localRemove(key)
      } else if (stored.has(key)) {
        cache.set(key, stored.get(key)!)
      }
    }

    db = database
    useIndexedDb = true

    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(CHANNEL_NAME)
      channel.onmessage = handleChannelMessage
    }
  } catch (error) {
    console.error('[Storage] IndexedDB indisponível, usando localStorage:', error)
    useIndexedDb = false
  }
}

export const storage = {
  getItem(key: string): string | null {
    if (useIndexedDb && PERSISTED_KEYS.has(key)) return cache.get(key) ?? null
    return localStorage.getItem(key)
  },

  setItem(key: string, value: string): void {
    if (useIndexedDb && PERSISTED_KEYS.has(key)) {
      cache.set(key, value)
      persistInBackground(key, value)
      channel?.postMessage({ key, value })
      return
    }
    localStorage.setItem(key, value)
  },

  removeItem(key: string): void {
    if (useIndexedDb && PERSISTED_KEYS.has(key)) {
      cache.delete(key)
      persistInBackground(key, null)
      channel?.postMessage({ key, value: null })
      return
    }
    localStorage.removeItem(key)
  },
}

/** Aguarda as gravações pendentes no IndexedDB (usado em testes). */
export function flushStorage(): Promise<void> {
  return writeChain
}
