/* Local receipt storage and encrypted, portable backups. No network access.
   Each receipt is stored on its own key, exactly as before this feature
   (birdmap.reportWithdrawal.<id> = "<id>.<secret>"), so tabs never overwrite each
   other, older pages keep working after a rollback, and one damaged value cannot hide
   the rest. Display metadata lives on a separate key per receipt and is optional. */
window.BirdmapMyReports = (() => {
  const legacyPrefix = 'birdmap.reportWithdrawal.';
  const metaPrefix = 'birdmap.myReports.meta.';
  const codePattern = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([0-9a-f]{64})$/;
  const format = 'birdmap-my-reports';
  const iterations = 600000;
  const maxFileBytes = 4 * 1024 * 1024;
  const maxBackupEntries = 20000; // ~16,000 entries already fill the 4 MB file limit.
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const idOf = code => code.slice(0, 36);

  function onlyKeys(value, allowed) {
    return value && typeof value === 'object' && !Array.isArray(value) &&
      Object.keys(value).every(field => allowed.includes(field));
  }

  function validMeta(value) {
    if (!value || typeof value !== 'object') return null;
    const { species, observedOn, siteId = null } = value;
    if (typeof species !== 'string' || !species.trim() || species.length > 200 ||
        typeof observedOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(observedOn) ||
        Number.isNaN(Date.parse(observedOn)) || new Date(observedOn).toISOString().slice(0, 10) !== observedOn ||
        (siteId !== null && (!Number.isSafeInteger(siteId) || siteId < 1))) return null;
    return { species, observedOn, siteId };
  }

  // Strict check for backup contents: an authenticated v1 file holds only these fields.
  function validateEntries(entries) {
    if (!Array.isArray(entries) || entries.length > maxBackupEntries) throw new Error('Invalid receipts');
    const byId = new Map();
    for (const entry of entries) {
      if (!onlyKeys(entry, ['code', 'species', 'observedOn', 'siteId']) ||
          typeof entry.code !== 'string' || !codePattern.test(entry.code)) throw new Error('Invalid receipt');
      let meta = null;
      if (entry.species !== undefined || entry.observedOn !== undefined || entry.siteId !== undefined) {
        if (entry.siteId === undefined || !(meta = validMeta(entry))) throw new Error('Invalid receipt metadata');
      }
      const id = idOf(entry.code);
      const previous = byId.get(id);
      if (previous && previous.code !== entry.code) throw new Error('Conflicting receipts');
      if (!previous || (!previous.species && meta)) byId.set(id, Object.assign({ code: entry.code }, meta));
    }
    return byId;
  }

  function readMeta(id) {
    try { return validMeta(JSON.parse(localStorage.getItem(metaPrefix + id))); } catch { return null; }
  }

  // Lenient read: a bad value is skipped (and counted), never deleted.
  function readAll() {
    const entries = new Map();
    let skipped = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const name = localStorage.key(i);
      if (!name?.startsWith(legacyPrefix)) continue;
      const code = localStorage.getItem(name);
      if (typeof code !== 'string' || !codePattern.test(code) || name !== legacyPrefix + idOf(code)) { skipped++; continue; }
      entries.set(idOf(code), Object.assign({ code }, readMeta(idOf(code))));
    }
    entries.skipped = skipped;
    return entries;
  }

  function write(name, value) {
    localStorage.setItem(name, value);
    if (localStorage.getItem(name) !== value) throw new Error('Storage did not keep the value');
  }

  // Returns true when the code is stored, false when existingOnly and it is not there
  // (e.g. deleted while the submission was in flight). Throws when storage fails.
  function storeOne(entry, existingOnly) {
    const id = idOf(entry.code), name = legacyPrefix + id;
    const current = localStorage.getItem(name);
    if (current !== null && current !== entry.code) throw new Error('Conflicting receipt');
    if (current === null) {
      if (existingOnly) return false;
      write(name, entry.code);
    }
    const meta = validMeta(entry);
    if (meta && !readMeta(id)) {
      try { write(metaPrefix + id, JSON.stringify(meta)); } catch { /* The code is what matters; the row shows without details. */ }
    }
    return true;
  }

  async function saveReceipt(entry, existingOnly) {
    if (!codePattern.test(entry?.code)) throw new Error('Invalid receipt');
    return storeOne(entry, existingOnly);
  }

  async function removeReceipt(code) {
    const id = idOf(code), name = legacyPrefix + id;
    if (localStorage.getItem(name) === code) localStorage.removeItem(name);
    if (localStorage.getItem(name) === code) throw new Error('Storage did not remove the value');
    if (localStorage.getItem(name) === null) localStorage.removeItem(metaPrefix + id);
  }

  // Removes exactly the codes the user confirmed, unreadable values and metadata left
  // without a code. Codes saved by another tab after the confirmation are kept.
  async function removeAll(codes) {
    let removed = 0, failed = 0;
    for (const code of codes) {
      try { await removeReceipt(code); removed++; } catch { failed++; }
    }
    const leftovers = [];
    for (let i = 0; i < localStorage.length; i++) {
      const name = localStorage.key(i);
      if (name?.startsWith(metaPrefix) && localStorage.getItem(legacyPrefix + name.slice(metaPrefix.length)) === null) leftovers.push(name);
      if (name?.startsWith(legacyPrefix)) {
        const code = localStorage.getItem(name);
        if (!codePattern.test(code) || name !== legacyPrefix + idOf(code)) leftovers.push(name);
      }
    }
    leftovers.forEach(name => localStorage.removeItem(name));
    return { removed, failed };
  }

  // Each receipt is written on its own; the result counts what really happened.
  async function importReceipts(imported, isCurrent, temporaryEntries) {
    if (!isCurrent()) return null;
    const incoming = validateEntries(imported);
    let added = 0, enriched = 0, conflicts = 0, failed = 0;
    for (const [id, entry] of incoming) {
      if (!isCurrent()) break;
      const temporary = temporaryEntries.get(id);
      let current;
      try { current = localStorage.getItem(legacyPrefix + id); } catch { failed++; continue; }
      if ((current !== null && current !== entry.code) || (temporary && temporary.code !== entry.code)) { conflicts++; continue; }
      const hadMeta = current !== null && !!readMeta(id);
      try { storeOne(entry, false); } catch { failed++; continue; }
      if (current === null) added++;
      else if (!hadMeta && entry.species && readMeta(id)) enriched++;
    }
    return { added, enriched, conflicts, failed, total: incoming.size };
  }

  const commonWords = ['password', 'qwerty', 'asdf', 'zxcv', 'abc123', '1q2w3e', 'iloveyou', 'birdmap', 'admin', 'letmein'];
  function weakPassword(password) {
    const value = password.normalize('NFC').toLowerCase();
    const chars = [...value];
    if (new Set(chars).size < 6) return true;
    let ascending = 0, descending = 0;
    for (let i = 1; i < chars.length; i++) {
      const step = chars[i].codePointAt(0) - chars[i - 1].codePointAt(0);
      if (step === 1) ascending++;
      if (step === -1) descending++;
    }
    if (Math.max(ascending, descending) >= chars.length / 2) return true;
    // A well-known word does not count towards the length.
    return [...commonWords.reduce((rest, word) => rest.split(word).join(''), value)].length < 6;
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
    // New backups use NFC so the same Korean password opens them on any device.
    const cipherKey = await deriveKey(password.normalize('NFC'), salt, 'encrypt');
    const plaintext = encoder.encode(JSON.stringify(validated));
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, cipherKey, plaintext);
    const file = JSON.stringify({ format, version: 1, salt: toBase64(salt), iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ciphertext)) });
    if (file.length > maxFileBytes) throw new Error('Backup too large');
    return file;
  }

  async function decrypt(file, password) {
    if (!file.size || file.size > maxFileBytes || !password.length || password.length > 256) throw new Error('Invalid backup input');
    // Strict UTF-8, as written by encrypt(); a file re-saved in another encoding is refused.
    const envelope = JSON.parse(decoder.decode(await file.arrayBuffer()));
    if (!onlyKeys(envelope, ['format', 'version', 'salt', 'iv', 'ciphertext']) ||
        envelope.format !== format || envelope.version !== 1) throw new Error('Unsupported backup');
    const salt = fromBase64(envelope.salt), iv = fromBase64(envelope.iv);
    const ciphertext = fromBase64(envelope.ciphertext);
    if (salt.length !== 16 || iv.length !== 12 || ciphertext.length <= 16) throw new Error('Invalid backup');
    // Backups made before NFC normalization used the password bytes as typed.
    const candidates = [...new Set([password.normalize('NFC'), password, password.normalize('NFD')])];
    let plaintext = null;
    for (const candidate of candidates) {
      const cipherKey = await deriveKey(candidate, salt, 'decrypt');
      try { plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, cipherKey, ciphertext); break; }
      catch { /* try the next form of the password */ }
    }
    if (!plaintext) throw new Error('Wrong password or damaged backup');
    const entries = [...validateEntries(JSON.parse(decoder.decode(plaintext))).values()];
    if (!entries.length) throw new Error('Empty backup');
    return entries;
  }

  return { legacyPrefix, metaPrefix, codePattern, idOf, readAll, saveReceipt, removeReceipt, removeAll, importReceipts, weakPassword, encrypt, decrypt };
})();
