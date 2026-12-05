// Ideas library in IndexedDB. Metadata and audio live in separate stores so the
// library list loads instantly without pulling every recording into memory.
const DB_NAME = 'freestyle';
const DB_VERSION = 1;
let dbPromise = null;

function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('ideas')) d.createObjectStore('ideas', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('audio')) d.createObjectStore('audio');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveIdea(meta, session) {
  const d = await db();
  const tx = d.transaction(['ideas', 'audio'], 'readwrite');
  tx.objectStore('ideas').put(meta);
  tx.objectStore('audio').put(session, meta.id);
  await done(tx);
}

export async function listIdeas() {
  const d = await db();
  const all = await request(d.transaction('ideas').objectStore('ideas').getAll());
  return all.sort((a, b) => b.updated - a.updated);
}

export async function getIdea(id) {
  const d = await db();
  const tx = d.transaction(['ideas', 'audio']);
  const [meta, session] = await Promise.all([
    request(tx.objectStore('ideas').get(id)),
    request(tx.objectStore('audio').get(id)),
  ]);
  return meta ? { meta, session } : null;
}

export async function deleteIdea(id) {
  const d = await db();
  const tx = d.transaction(['ideas', 'audio'], 'readwrite');
  tx.objectStore('ideas').delete(id);
  tx.objectStore('audio').delete(id);
  await done(tx);
}

export async function askToPersist() {
  try {
    if (navigator.storage && navigator.storage.persist && !(await navigator.storage.persisted())) {
      return await navigator.storage.persist();
    }
  } catch { /* not supported */ }
  return false;
}
