// src/lib/persist.ts
/**
 * Armazenamento local dos dados do PDV.
 *
 * As listas grandes (vendas, produtos, clientes...) ficavam no localStorage,
 * que tem limite de ~5 MB por site. Lojas com muitas vendas estouravam esse
 * limite e a venda não era gravada ("memória do navegador cheia").
 *
 * Agora esses dados ficam no IndexedDB (limite de centenas de MB), com um
 * cache em memória para que a leitura continue síncrona, como antes.
 * Configurações do aparelho continuam no localStorage.
 *
 * Os dados são separados por conta: cada usuário tem seu próprio espaço no
 * IndexedDB, e outra conta logada no mesmo computador não vê nem mistura os
 * dados da anterior. Dados de versões antigas (sem dono) passam a pertencer
 * à primeira conta que entrar.
 *
 * Se o IndexedDB não estiver disponível, tudo continua no localStorage.
 */

const DB_NAME = 'easypdv'
const DB_VERSION = 1
const STORE_NAME = 'kv'
const CHANNEL_NAME = 'easypdv-storage'
const DATA_UPDATED_EVENT = 'pdv:data-updated'
const OWNER_KEY = 'pdv_data_owner'

/** Dados da loja: vão para o IndexedDB, separados por conta. */
export const PERSISTED_KEYS: ReadonlySet<string> = new Set([
  'pdv_sales',
  'pdv_sale_adjustments',
  'pdv_products',
  'pdv_customers',
  'pdv_debt_payments',
  'pdv_stock_entries',
  'pdv_cash_registers',
  'pdv_expiry_entries',
  'pdv_purchased_items',
  'pdv_sales_pending_deletions',
  'pdv_product_active_map',
  'pdv_outbox',
  'pdv_outbox_done',
  'pdv_sync_state',
  'pdv_customer_debts',
])

const cache = new Map<string, string>()
let db: IDBDatabase | null = null
let useIndexedDb = false
let owner: string | null = null
let writeChain: Promise<void> = Promise.resolve()
let ownerChain: Promise<void> = Promise.resolve()
let channel: BroadcastChannel | null = null

/** Chave no IndexedDB: `u:<usuário>:<chave>`, ou só `<chave>` para dados ainda sem dono. */
export function namespacedKey(ownerId: string | null, key: string): string {
  return ownerId ? `u:${ownerId}:${key}` : key
}

function localGet(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function localSet(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // ignore
  }
}

function localRemove(key: string) {
  try {
    localStorage.removeItem(key)
  } catch {
    // ignore
  }
}

function notifyDataUpdated(key: string) {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(DATA_UPDATED_EVENT, { detail: { key } }))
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
    request.onsuccess = () => {
      const database = request.result
      // Libera o banco se outra aba (versão nova do app) precisar atualizá-lo.
      database.onversionchange = () => database.close()
      resolve(database)
    }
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

/** Grava (ou apaga, com `null`) várias chaves numa única transação. */
function idbWriteMany(database: IDBDatabase, entries: Array<[string, string | null]>): Promise<void> {
  return new Promise((resolve, reject) => {
    if (entries.length === 0) {
      resolve()
      return
    }
    const tx = database.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    for (const [key, value] of entries) {
      if (value === null) store.delete(key)
      else store.put(value, key)
    }
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

/** Grava no IndexedDB em ordem, sem bloquear a tela. */
function persistInBackground(key: string, value: string | null) {
  const database = db
  if (!database) return
  const idbKey = namespacedKey(owner, key)
  writeChain = writeChain
    .then(() => idbWriteMany(database, [[idbKey, value]]))
    .catch((error) => {
      console.error(`[Storage] Falha ao gravar "${key}" no IndexedDB:`, error)
    })
}

/**
 * Junta duas listas JSON de registros com `id`. Registros de `preferred`
 * substituem os de mesmo id em `base`; os demais são mantidos.
 * Usado quando o mesmo dado existe em dois lugares (por exemplo, uma aba com
 * a versão antiga do app continuou gravando no localStorage).
 * Valores que não são listas: vale `preferred`.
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
  const seenPlain = new Set<string>()
  for (const list of [base, preferred]) {
    for (const item of list) {
      const id = item && typeof item === 'object' ? (item as { id?: unknown }).id : undefined
      if (typeof id === 'string' && id) {
        merged.set(id, item)
      } else {
        const fingerprint = JSON.stringify(item)
        if (seenPlain.has(fingerprint)) continue
        seenPlain.add(fingerprint)
        withoutId.push(item)
      }
    }
  }
  return JSON.stringify([...merged.values(), ...withoutId])
}

function handleChannelMessage(event: MessageEvent) {
  const data = event.data as { owner?: unknown; key?: unknown; value?: unknown } | null
  if (!data || typeof data.key !== 'string' || !PERSISTED_KEYS.has(data.key)) return
  if ((data.owner ?? null) !== owner) return
  if (typeof data.value === 'string') cache.set(data.key, data.value)
  else cache.delete(data.key)
  notifyDataUpdated(data.key)
}

/**
 * Carrega os dados do IndexedDB para a memória e migra o que ainda estiver
 * no localStorage. Deve terminar antes de o app ler qualquer dado.
 */
export async function initStorage(): Promise<void> {
  try {
    const database = await openDb()
    const stored = await idbReadAll(database)
    owner = localGet(OWNER_KEY)

    const writes: Array<[string, string | null]> = []
    for (const key of PERSISTED_KEYS) {
      const idbKey = namespacedKey(owner, key)
      const legacy = localGet(key)
      if (legacy !== null) {
        const value = stored.has(idbKey) ? mergeRecordLists(stored.get(idbKey), legacy) : legacy
        writes.push([idbKey, value])
        cache.set(key, value)
      } else if (stored.has(idbKey)) {
        cache.set(key, stored.get(idbKey)!)
      }
    }
    await idbWriteMany(database, writes)
    for (const key of PERSISTED_KEYS) localRemove(key)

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

async function switchOwner(userId: string): Promise<boolean> {
  if (!useIndexedDb || !db || userId === owner) return false
  const database = db

  await writeChain
  const stored = await idbReadAll(database)

  if (owner === null) {
    // Dados sem dono (versões antigas) passam a ser desta conta.
    const writes: Array<[string, string | null]> = []
    for (const key of PERSISTED_KEYS) {
      const current = cache.get(key)
      const ownedKey = namespacedKey(userId, key)
      if (current !== undefined) {
        const value = stored.has(ownedKey) ? mergeRecordLists(stored.get(ownedKey), current) : current
        writes.push([ownedKey, value])
        cache.set(key, value)
      } else if (stored.has(ownedKey)) {
        cache.set(key, stored.get(ownedKey)!)
      }
      if (stored.has(key)) writes.push([key, null])
    }
    await idbWriteMany(database, writes)
  } else {
    // Outra conta neste computador: carrega só os dados dela.
    cache.clear()
    for (const key of PERSISTED_KEYS) {
      const value = stored.get(namespacedKey(userId, key))
      if (value !== undefined) cache.set(key, value)
    }
  }

  owner = userId
  localSet(OWNER_KEY, userId)
  for (const key of PERSISTED_KEYS) notifyDataUpdated(key)
  return true
}

/**
 * Define de qual conta são os dados em uso. Chamar assim que o usuário logado
 * for conhecido, antes de ler ou gravar dados da loja.
 * Retorna `true` quando trocou de conta (ou assumiu dados sem dono).
 */
export function setStorageOwner(userId: string): Promise<boolean> {
  const result = ownerChain.then(() => switchOwner(userId))
  ownerChain = result.then(() => undefined, () => undefined)
  return result
}

export function getStorageOwner(): string | null {
  return owner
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
      channel?.postMessage({ owner, key, value })
      return
    }
    localStorage.setItem(key, value)
  },

  removeItem(key: string): void {
    if (useIndexedDb && PERSISTED_KEYS.has(key)) {
      cache.delete(key)
      persistInBackground(key, null)
      channel?.postMessage({ owner, key, value: null })
      return
    }
    localStorage.removeItem(key)
  },
}

/** Aguarda as gravações pendentes no IndexedDB. */
export function flushStorage(): Promise<void> {
  return writeChain
}
