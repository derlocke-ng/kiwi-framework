// The vault's entries for another manager, as Bitwarden's JSON (not encrypted): everything the vault holds, in the
// one format most managers read. The vault's own pages (apps/vault) and the authenticator's (apps/authenticator,
// a view of the same vault) both offer it. Logins carry their two-factor secret as an otpauth:// link, which
// Bitwarden shows as the item's code; an entry that is a two-factor code alone becomes a login with that code;
// notes and cards are Bitwarden's own types. SSH keys, certificate authorities and certificates have no type every
// manager knows, so they go as secure notes that hold the keys and certificates in full (PEM and OpenSSH text) and
// their details as fields; a private key is a hidden field. The file holds every secret in plain text: the pages
// say so before it is saved (ui/vault/VaultSettings.tsx, PlainExport).
import { otpauthOf } from './totp.js';

const uuid = () => (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(''));

/** "MM/YY" or "MM/YYYY" as Bitwarden's month and four-digit year. */
function expiry(exp) {
  const m = String(exp || '').match(/^(\d{1,2})\s*\/\s*(\d{2}|\d{4})$/);
  if (!m) return { expMonth: null, expYear: null };
  return { expMonth: String(Number(m[1])), expYear: m[2].length === 2 ? `20${m[2]}` : m[2] };
}

const field = (name, value, hidden = false) => ({ name, value: String(value ?? ''), type: hidden ? 1 : 0, linkedId: null });

/** The key material of an SSH key or a certificate entry, as the text of a note and its fields. */
function keyNote(i) {
  const parts = [];
  const fields = [];
  if (i.ssh) {
    fields.push(field('kind', i.ssh.ca ? 'SSH certificate authority' : 'SSH key'));
    if (i.ssh.keyType) fields.push(field('key type', i.ssh.keyType));
    if (i.ssh.fingerprint) fields.push(field('fingerprint', i.ssh.fingerprint));
    if (i.ssh.comment) fields.push(field('comment', i.ssh.comment));
    if (i.ssh.publicKey) parts.push(i.ssh.publicKey);
    if (i.ssh.privateKey) fields.push(field('private key', i.ssh.privateKey, true));
  }
  if (i.pki) {
    fields.push(field('kind', i.type === 'ca' ? `${i.pki.kind} certificate authority` : `${i.pki.kind} certificate`));
    if (i.pki.keyType) fields.push(field('key type', i.pki.keyType));
    if (i.pki.subject?.cn) fields.push(field('common name', i.pki.subject.cn));
    if (i.pki.notAfter) fields.push(field('valid until', new Date(i.pki.notAfter * 1000).toISOString().slice(0, 10)));
    for (const pem of [i.pki.certPem, i.pki.chainPem, i.pki.csrPem]) if (pem) parts.push(pem.trim());
    if (i.pki.keyPem) fields.push(field('private key', i.pki.keyPem, true));
  }
  if (i.notes) parts.push(i.notes);
  return { notes: parts.join('\n\n'), fields };
}

/**
 * Bitwarden's JSON export of these entries (`encrypted: false`): folders from each entry's first tag, then one item
 * per entry. Readable by Bitwarden and by most managers that import from it; this vault reads it back as well.
 * @param {any[]} items  the vault's entries (shared/vaultstore.js, cleanItem)
 * @returns {string}
 */
export function toBitwardenJson(items) {
  const folders = [...new Set(items.map((i) => i.tags?.[0]).filter(Boolean))].map((name) => ({ id: uuid(), name }));
  const folderOf = new Map(folders.map((f) => [f.name, f.id]));
  const out = items.map((i) => {
    const base = {
      id: uuid(),
      organizationId: null,
      folderId: folderOf.get(i.tags?.[0]) || null,
      name: i.name || i.username || 'Untitled',
      notes: i.notes || null,
      favorite: Boolean(i.fav),
      fields: (i.fields || []).map((f) => field(f.name, f.value, f.hidden)),
      reprompt: 0,
      collectionIds: null,
    };
    if (i.type === 'login' || i.type === 'totp') {
      return {
        ...base,
        type: 1,
        login: {
          uris: (i.urls || []).map((uri) => ({ match: null, uri })),
          username: i.username || null,
          password: i.password || null,
          totp: i.totp ? otpauthOf({ issuer: i.name, account: i.username, ...i.totp }) : null,
          fido2Credentials: [],
        },
      };
    }
    if (i.type === 'card' && i.card) {
      return {
        ...base,
        type: 3,
        card: { cardholderName: i.card.holder || null, brand: i.card.brand || null, number: i.card.number || null, code: i.card.code || null, ...expiry(i.card.exp) },
      };
    }
    if (i.ssh || i.pki) {
      const { notes, fields } = keyNote(i);
      return { ...base, type: 2, notes: notes || null, fields: [...fields, ...base.fields], secureNote: { type: 0 } };
    }
    return { ...base, type: 2, secureNote: { type: 0 } };
  });
  return `${JSON.stringify({ encrypted: false, folders, items: out }, null, 2)}\n`;
}
