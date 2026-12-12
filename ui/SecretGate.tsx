// A device that lacks the key's second secret (0.33, shared/account.js). The
// person's settings and what others send them are sealed with it once any of
// their devices has it, so a device without it would show old settings, lose
// what it changes and leave new messages unread. The page says so instead and
// asks for the one thing that brings the secret here: the account's password
// (the secret is in the account's entry, under it), or, for a key used
// without an account, the secret itself, copied on the device that has it.
// The same gate shows when this device's secret is not the one the key's
// settings are sealed with (two devices each made one): the account's wins.
// The device that gives its own up seals what it wrote again by itself; when
// the right secret is here and some settings still do not open, the other
// device has to do that first, or, if it is gone, the person takes this
// device's copy (kiwi.reclaimSettings).
import { type FormEvent, useState } from 'react';
import { forgetIdentity } from '../shared/account.js';
import { has, tErr } from '../shared/i18n.js';
import { Icon } from './components';
import { useIdentity, useKiwi, useKiwiTick, useT } from './hooks';
import { toast } from './toast';

export function SecretGate() {
  const kiwi = useKiwi();
  const t = useT();
  const id = useIdentity();
  useKiwiTick();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState('');
  const [confirmed, setConfirmed] = useState(false); // the secret was given here, and something is still sealed with another
  const state = kiwi.rootState();
  if (state !== 'needed' && state !== 'conflict') return null;
  const account = Boolean(id.accountPk && id.alias);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setError('');
    setBusy(true);
    try {
      if (account) await kiwi.secureAccount(String(f.get('pass') || ''), (msg, params) => setProgress(has(msg) ? t(msg, params) : msg));
      else kiwi.adoptSecret(String(f.get('secret') || ''));
      setConfirmed(true);
      toast(t('gate.secret.done'), 'success');
    } catch (err) {
      setError(tErr(err));
    } finally {
      setBusy(false);
      setProgress('');
    }
  };
  const signOut = async () => {
    forgetIdentity();
    await kiwi.restart();
  };
  const takeOver = async () => {
    setBusy(true);
    try {
      await kiwi.reclaimSettings();
    } catch (err) {
      setError(tErr(err));
    } finally {
      setBusy(false);
    }
  };
  if (confirmed && state === 'conflict') {
    return (
      <div className="wjs-gate" id="secretGate" data-state="stuck" role="alertdialog" aria-labelledby="secretTitle" aria-describedby="secretText">
        <div className="wjs-gate-card">
          <Icon name="shield-check" />
          <h2 id="secretTitle">{t('gate.secret.stuckTitle')}</h2>
          <p id="secretText">{t('gate.secret.stuck')}</p>
          <div className="form-actions">
            <button type="button" className="btn" id="secretTakeOver" disabled={busy} onClick={takeOver}>
              {t('gate.secret.takeOver')}
            </button>
          </div>
          <p className="form-error" id="secretError" role="alert" hidden={!error}>
            {error}
          </p>
        </div>
      </div>
    );
  }
  return (
    <div className="wjs-gate" id="secretGate" data-state={state} role="alertdialog" aria-labelledby="secretTitle" aria-describedby="secretText">
      <form className="wjs-gate-card form" id="secretForm" autoComplete="on" onSubmit={submit}>
        <Icon name="shield-check" />
        <h2 id="secretTitle">{t(account ? 'gate.secret.title' : 'gate.secret.titleKey')}</h2>
        <p id="secretText">
          {t(state === 'conflict' ? (account ? 'gate.secret.conflict' : 'gate.secret.conflictKey') : account ? 'gate.secret.account' : 'gate.secret.key')}
        </p>
        {account ? (
          <>
            <input name="username" autoComplete="username" value={id.alias || ''} readOnly hidden />
            <label className="field">
              {t('account.password')}
              <input name="pass" type="password" autoComplete="current-password" required data-autofocus />
            </label>
          </>
        ) : (
          <label className="field">
            {t('account.second.title')}
            <input name="secret" type="password" autoComplete="off" spellCheck={false} required minLength={64} maxLength={64} data-autofocus />
          </label>
        )}
        <div className="form-actions">
          <button type="button" className="btn btn-ghost" id="secretSignOut" onClick={signOut}>
            {t(account ? 'account.signOut' : 'gate.secret.ownKey')}
          </button>
          <button type="submit" className="btn btn-primary" id="secretGo" disabled={busy}>
            {t('gate.secret.go')}
          </button>
        </div>
        <p className="progress-text">{progress}</p>
        <p className="form-error" id="secretError" role="alert" hidden={!error}>
          {error}
        </p>
      </form>
    </div>
  );
}
