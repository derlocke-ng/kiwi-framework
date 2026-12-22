// The authenticator's settings: the vault's own cards (when it locks again on
// this device, its passphrase, backups, removing it; ui/vault/VaultSettings),
// plus what is the authenticator's: bringing in a list of otpauth:// links or a
// Google Authenticator export from a file, and sending its codes out as a list
// of links for another authenticator. Account, relays and the rest are the site's.
import { useState } from 'react';
import { qrSvg } from '../../../shared/qr.js';
import { migrationUris, otpauthOf } from '../../../shared/totp.js';
import { toBitwardenJson } from '../../../shared/vaultexport.js';
import { fromAuthenticator } from '../../../shared/vaultstore.js';
import { AppSettings, useMount } from '../../../ui/AppShell';
import { Icon } from '../../../ui/components';
import { confirmDialog } from '../../../ui/dialogs';
import { useT } from '../../../ui/hooks';
import { BackupCard, LockCard, PassphraseCard, PlainExport, RemoveCard } from '../../../ui/vault/VaultSettings';
import { HOW } from '../../../ui/widgets/HowItWorks';
import { Modal } from '../../../ui/widgets/Modal';
import { entriesFrom } from '../data/scan.js';
import { useEntries } from '../state';

export function AuthSettings() {
  const t = useT();
  const mount = useMount();
  const entries = useEntries();
  const day = new Date().toISOString().slice(0, 10);
  return (
    <AppSettings title={t('app.settings.title', { app: mount.name })} backLabel={t('au.back')} how={['au.how.1', ...HOW.authenticator, 'au.how.2']}>
      <LockCard />
      <PassphraseCard />
      <BackupCard
        importText={t('au.settings.importText')}
        parse={(text) => entriesFrom(text).map(fromAuthenticator)}
        exports={
          <>
            <Transfer entries={entries} />
            <PlainExport
              id="plainExport"
              label={t('au.settings.plain')}
              file={`authenticator-${day}.txt`}
              make={() => `${entries.map(otpauthOf).join('\n')}\n`}
              empty={!entries.length}
            />
            {/* the codes alone, as logins with a code: what Bitwarden and the managers that read its files take */}
            <PlainExport
              id="bitwardenExport"
              label={t('au.settings.bitwarden')}
              file={`authenticator-bitwarden-${day}.json`}
              type="application/json"
              make={() =>
                toBitwardenJson(entries.map((e) => ({ type: 'totp', name: e.issuer, username: e.account, totp: e, urls: [], fields: [], tags: [], notes: '' })))
              }
              empty={!entries.length}
            />
          </>
        }
      />
      <RemoveCard />
    </AppSettings>
  );
}

/**
 * Every account to another authenticator at once: Google Authenticator's transfer codes (shared/totp.js,
 * migrationUris), which Google Authenticator, Aegis, 2FAS, Ente Auth and Bitwarden Authenticator scan, a few
 * accounts per code, one code after another. Accounts the format cannot carry are named, to be moved with their own
 * QR code from the list. Shown only after the same warning as a plain export: the codes hold every secret.
 */
function Transfer({ entries }: { entries: any[] }) {
  const t = useT();
  const [codes, setCodes] = useState<{ uris: string[]; left: any[] } | null>(null);
  const [n, setN] = useState(0);
  const start = async () => {
    if (!(await confirmDialog({ title: t('au.transfer.title'), message: t('au.transfer.warning'), confirm: t('au.transfer.show'), danger: true }))) return;
    setN(0);
    setCodes(migrationUris(entries));
  };
  const uri = codes?.uris[n];
  return (
    <>
      <button type="button" className="btn" id="transferAll" onClick={() => void start()} disabled={!entries.length}>
        <Icon name="qr-code" />
        <span>{t('au.transfer.button')}</span>
      </button>
      {codes ? (
        <Modal open id="transferSheet" title={t('au.transfer.title')} onClose={() => setCodes(null)}>
          <p className="hint">{t('au.transfer.text')}</p>
          {uri ? (
            <>
              <div className="qr-box au-qr" data-code={n} data-codes={codes.uris.length} dangerouslySetInnerHTML={{ __html: qrSvg(uri) }} />
              <p className="muted small" id="transferStep">
                {t('au.transfer.n', { n: n + 1, count: codes.uris.length })}
              </p>
              {codes.uris.length > 1 ? (
                <div className="modal-actions">
                  <button type="button" className="btn btn-sm" data-act="transfer-prev" disabled={n === 0} onClick={() => setN(n - 1)}>
                    {t('au.transfer.prev')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    data-act="transfer-next"
                    disabled={n >= codes.uris.length - 1}
                    onClick={() => setN(n + 1)}
                  >
                    {t('au.transfer.next')}
                  </button>
                </div>
              ) : null}
            </>
          ) : null}
          {codes.left.length ? (
            <p className="small" id="transferLeft">
              {t('au.transfer.left', { names: codes.left.map((e) => e.issuer || e.account).join(', ') })}
            </p>
          ) : null}
        </Modal>
      ) : null}
    </>
  );
}
