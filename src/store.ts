// Minimal IndexedDB key-value store: books are too large for localStorage's ~5 MB quota.

function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('remember-characters', 1)
    req.onupgradeneeded = () => req.result.createObjectStore('kv')
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function tx<T>(mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const d = await db()
  return new Promise((resolve, reject) => {
    const req = op(d.transaction('kv', mode).objectStore('kv'))
    req.onsuccess = () => { resolve(req.result as T); d.close() }
    req.onerror = () => { reject(req.error); d.close() }
  })
}

export const idbGet = <T>(key: string) => tx<T | undefined>('readonly', (s) => s.get(key))
export const idbSet = (key: string, value: unknown) => tx<void>('readwrite', (s) => s.put(value, key))
