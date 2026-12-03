/* Local receipt storage and encrypted, portable backups. No network access. */
window.BirdmapMyReports = (() => {
  const key = 'birdmap.myReports.v1';
  const legacyPrefix = 'birdmap.reportWithdrawal.';
  const codePattern = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([0-9a-f]{64})$/;
  const format = 'birdmap-my-reports';
  const iterations = 600000;
  const maxEntries = 5000;
  const maxFileBytes = 4 * 1024 * 1024;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const idOf = code => code.slice(0, 36);

  function onlyKeys(value, allowed) {
    return value && typeof value === 'object' && !Array.isArray(value) &&
      Object.keys(value).every(field => allowed.includes(field));
  }

  function validateEntries(entries) {
    if (!Array.isArray(entries) || entries.length > maxEntries) throw new Error('Invalid receipts');
    const byId = new Map();
    for (const entry of entries) {
      if (!onlyKeys(entry, ['code', 'species', 'observedOn', 'siteId']) ||
          typeof entry.code !== 'string' || !codePattern.test(entry.code)) throw new Error('Invalid receipt');
      if (entry.species !== undefined || entry.observedOn !== undefined || entry.siteId !== undefined) {
        const { species, observedOn, siteId } = entry;
        if (typeof species !== 'string' || !species.trim() || species.length > 200 ||
            typeof observedOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(observedOn) ||
            new Date(observedOn).toISOString().slice(0, 10) !== observedOn ||
            (siteId !== null && (!Number.isSafeInteger(siteId) || siteId < 1))) throw new Error('Invalid receipt metadata');
      }
      const id = idOf(entry.code);
      const previous = byId.get(id);
      if (previous && previous.code !== entry.code) throw new Error('Conflicting receipts');
      if (!previous || (!previous.species && entry.species)) byId.set(id, entry);
    }
    return byId;
  }

  function readStore() {
    const raw = localStorage.getItem(key);
    return raw === null ? new Map() : validateEntries(JSON.parse(raw));
  }

  function readAll() {
    const entries = readStore();
    for (let i = 0; i < localStorage.length; i++) {
      const legacyKey = localStorage.key(i);
      if (!legacyKey?.startsWith(legacyPrefix)) continue;
      const code = localStorage.getItem(legacyKey);
      if (codePattern.test(code) && legacyKey === legacyPrefix + idOf(code) && !entries.has(idOf(code))) {
        entries.set(idOf(code), { code });
      }
    }
    return entries;
  }

  function save(entries) {
    const list = Array.from(entries.values());
    validateEntries(list);
    localStorage.setItem(key, JSON.stringify(list));
  }

  function locked(update) {
    if (navigator.locks) return navigator.locks.request(key, update);
    // The fallback runs the whole read/modify/write in a single synchronous callback.
    return Promise.resolve().then(update);
  }

  function saveReceipt(entry, existingOnly) {
    return locked(() => {
      const id = idOf(entry.code);
      const previous = readAll().get(id);
      if (previous && previous.code !== entry.code) throw new Error('Conflicting receipt');
      if (!previous && existingOnly) return false;
      if (previous && (!entry.species || previous.species)) return true;
      const entries = readStore();
      entries.set(id, entry);
      save(entries);
      return true;
    });
  }

  function removeReceipt(code) {
    return locked(() => {
      const id = idOf(code);
      const entries = readStore();
      const legacyKey = legacyPrefix + id;
      if (localStorage.getItem(legacyKey) === code) localStorage.removeItem(legacyKey);
      if (entries.get(id)?.code === code) {
        entries.delete(id);
        save(entries);
      }
    });
  }

  function importReceipts(imported, isCurrent, temporaryEntries) {
    return locked(() => {
      if (!isCurrent()) return null;
      const incoming = validateEntries(imported);
      const existing = readAll();
      const stored = readStore();
      let added = 0, enriched = 0, conflicts = 0;
      for (const [id, entry] of incoming) {
        const previous = existing.get(id);
        const temporary = temporaryEntries.get(id);
        if ((previous && previous.code !== entry.code) || (temporary && temporary.code !== entry.code)) {
          conflicts++;
          continue;
        }
        if (!previous) {
          stored.set(id, entry);
          added++;
        } else if (!previous.species && entry.species) {
          stored.set(id, entry);
          enriched++;
        }
      }
      if (added || enriched) save(stored);
      return { added, enriched, conflicts };
    });
  }

  function toBase64(bytes) {
    let binary = '';
    for (let start = 0; start < bytes.length; start += 8192) {
      binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
    }
    return btoa(binary);
  }

  function fromBase64(value) {
    if (typeof value !== 'string' || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
      throw new Error('Invalid base64');
    }
    return Uint8Array.from(atob(value), c => c.charCodeAt(0));
  }

  async function deriveKey(password, salt, usage) {
    const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', hash: 'SHA-256', iterations, salt },
      material, { name: 'AES-GCM', length: 256 }, false, [usage]
    );
  }

  const additionalData = encoder.encode(format + ':1');
  async function encrypt(entries, password) {
    const validated = [...validateEntries(entries).values()];
    if (!validated.length || password.length < 12 || password.length > 256) throw new Error('Invalid backup input');
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipherKey = await deriveKey(password, salt, 'encrypt');
    const plaintext = encoder.encode(JSON.stringify(validated));
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, cipherKey, plaintext);
    const file = JSON.stringify({ format, version: 1, salt: toBase64(salt), iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ciphertext)) });
    if (file.length > maxFileBytes) throw new Error('Backup too large');
    return file;
  }

  async function decrypt(file, password) {
    if (!file.size || file.size > maxFileBytes || !password.length || password.length > 256) throw new Error('Invalid backup input');
    const envelope = JSON.parse(await file.text());
    if (!onlyKeys(envelope, ['format', 'version', 'salt', 'iv', 'ciphertext']) ||
        envelope.format !== format || envelope.version !== 1) throw new Error('Unsupported backup');
    const salt = fromBase64(envelope.salt), iv = fromBase64(envelope.iv);
    const ciphertext = fromBase64(envelope.ciphertext);
    if (salt.length !== 16 || iv.length !== 12 || ciphertext.length <= 16) throw new Error('Invalid backup');
    const cipherKey = await deriveKey(password, salt, 'decrypt');
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, cipherKey, ciphertext);
    const entries = [...validateEntries(JSON.parse(decoder.decode(plaintext))).values()];
    if (!entries.length) throw new Error('Empty backup');
    return entries;
  }

  return { key, legacyPrefix, codePattern, idOf, readAll, saveReceipt, removeReceipt, importReceipts, encrypt, decrypt };
})();
