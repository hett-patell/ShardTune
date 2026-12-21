// Runtime state survives MV3 service-worker eviction without becoming
// permanent browser state. Fall back to local storage where session storage is
// unavailable.
const store = chrome.storage.session || chrome.storage.local;
const prefix = chrome.storage.session ? '' : 'session:';

export async function getSession(key) {
  const result = await store.get(prefix + key);
  return result[prefix + key] ?? null;
}

export async function setSession(key, value) {
  await store.set({ [prefix + key]: value });
}

export async function removeSession(key) {
  await store.remove(prefix + key);
}
