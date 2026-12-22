// The site's settings. Each card is its own component; they share nothing
// but the runtime, so a fork can drop or reorder cards without touching the rest.
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { adoptIdentity, decodeKey, forgetIdentity, npub, pubkeyOf } from '../../shared/account.js';
import { hasPublicArea, MOUNTS, mountById } from '../../shared/apps.js';
import { decryptBackup, encryptBackup } from '../../shared/backup.js';
import { normalizeServer, probe } from '../../shared/blossom.js';
import { DISTRIBUTION } from '../../shared/distribution.js';
import { fingerprint, isHex64 } from '../../shared/events.js';
import { currentLanguage, fmtDateTime, LANGUAGES, relTime, tErr } from '../../shared/i18n.js';
import { CORES_KEY, cores, hardwareCores } from '../../shared/pow.js';
import { readableKey } from '../../shared/pq.js';
import { defaultRelays, normalizeRelayUrl, relaysLocked, savedRelays, saveRelays } from '../../shared/relays.js';
import { SPACES } from '../../shared/spaces.js';
import { ACCENTS, accent, theme } from '../../shared/theme.js';
import { store } from '../../shared/util.js';
import { Icon, RelayList, StatusPill, Toasts, TopBar } from '../../ui/components';
import { confirmDialog } from '../../ui/dialogs';
import { useBlocks, useIdentity, useKiwi, useKiwiTick, usePeople, useRelayInfos, useT } from '../../ui/hooks';
import { usePeopleNotices } from '../../ui/notices';
import { chatMount, notificationsSupported, notifyEnabled, setNotify } from '../../ui/notify';
import { copyText, toast } from '../../ui/toast';
import { HOW, HowItWorks } from '../../ui/widgets/HowItWorks';
import { useSortable } from '../../ui/widgets/useSortable';
import '../../shared/widgets.css';
import { Account } from './Account';

const LAST_BACKUP = 'wjs.lastBackup';
const fail = (err: unknown) => toast(tErr(err), 'error');

function Card({ id, icon, title, children, className = '' }: { id: string; icon: string; title: string; children: React.ReactNode; className?: string }) {
  return (
    <section className={`card ${className}`.trim()} id={id} aria-labelledby={`${id}Title`}>
      <h2 id={`${id}Title`}>
        <Icon name={icon} />
        <span>{title}</span>
      </h2>
      {children}
    </section>
  );
}

function AccountCard() {
  const t = useT();
  return (
    <Card id="account" icon="key-round" title={t('hub.account')}>
      <div id="accountBody">
        <Account full />
      </div>
    </Card>
  );
}

function DeviceCard() {
  const kiwi = useKiwi();
  const t = useT();
  useKiwiTick();
  const th = theme();
  const ac = accent();
  return (
    <Card id="device" icon="languages" title={t('settings.deviceSettings')}>
      <p className="muted">{t('settings.deviceText')}</p>
      <div className="device-settings">
        <label className="lang-foot">
          <Icon name="languages" />
          <select id="langSelect" aria-label={t('lang.title')} value={currentLanguage()} onChange={(e) => kiwi.chooseLanguage(e.target.value)}>
            {Object.entries(LANGUAGES).map(([code, name]) => (
              <option key={code} value={code}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <div className="seg" id="themeSeg" role="radiogroup" aria-label={t('account.appearance')}>
          {['system', 'light', 'dark'].map((v) => (
            <label key={v}>
              <input type="radio" name="theme" value={v} checked={th === v} onChange={() => kiwi.chooseTheme(v)} />
              <span>{t(`account.theme.${v}`)}</span>
            </label>
          ))}
        </div>
        <div className="accents" id="accentSeg" role="radiogroup" aria-label={t('account.accent')}>
          {ACCENTS.map((a) => (
            <label key={a} className="swatch" data-accent={a} title={t(`account.accent.${a}`)}>
              <input type="radio" name="accent" value={a} checked={ac === a} onChange={() => kiwi.chooseAccent(a)} aria-label={t(`account.accent.${a}`)} />
              <span />
            </label>
          ))}
        </div>
      </div>
    </Card>
  );
}

/** Proof of work is a device matter: how many cores the shared miner may use. */
function NotifyCard() {
  const t = useT();
  const [on, setOn] = useState(notifyEnabled());
  const supported = notificationsSupported();
  const denied = supported && Notification.permission === 'denied';
  return (
    <Card id="notify" icon={on ? 'bell' : 'bell-off'} title={t('settings.notify')}>
      <p className="muted">{t('settings.notifyText')}</p>
      <label className="check-row">
        <input type="checkbox" id="notifyToggle" checked={on} disabled={!supported || denied} onChange={(e) => setNotify(e.target.checked).then(setOn)} />
        <span>{t('settings.notifyToggle')}</span>
      </label>
      {denied ? <p className="muted small">{t('settings.notifyDenied')}</p> : null}
      {supported ? null : <p className="muted small">{t('settings.notifyUnsupported')}</p>}
    </Card>
  );
}

function PowCard() {
  const t = useT();
  const [n, setN] = useState(cores());
  const max = Math.max(hardwareCores(), n);
  return (
    <Card id="pow" icon="shield" title={t('settings.pow')}>
      <p className="muted" id="powText">
        {t('settings.powText', { n: hardwareCores() })}
      </p>
      <label className="field cores">
        <span>{t('settings.cores')}</span>
        <select
          id="coresSelect"
          value={n}
          onChange={(e) => {
            const v = Number(e.target.value);
            store.set(CORES_KEY, v);
            setN(v);
          }}
        >
          {Array.from({ length: max }, (_, i) => i + 1).map((v) => (
            <option key={v} value={v}>
              {v}
            </option>
          ))}
        </select>
      </label>
    </Card>
  );
}

/** The apps, in this person's order: drag (or Alt+↑/↓) to move one, untick to hide it. */
function AppsCard() {
  const kiwi = useKiwi();
  const t = useT();
  useKiwiTick();
  const hidden = kiwi.hiddenApps();
  const ordered = kiwi.orderedApps();
  const sort = useSortable({ ids: ordered.map((a) => a.id), onMove: (_id, order) => kiwi.setAppOrder(order).catch(fail) });
  return (
    <Card id="apps" icon="list-checks" title={t('settings.apps')}>
      <p className="muted">{t('settings.appsText')}</p>
      <ul className="app-toggles" id="appToggles" {...sort.listProps}>
        {sort.order.map((id) => {
          const app = mountById(id);
          if (!app) return null;
          return (
            <li key={id} data-id={id} ref={sort.rowRef(id)} style={sort.rowStyle(id)} className={`app-row${sort.draggingId === id ? ' dragging' : ''}`}>
              <button type="button" className="grip" aria-label={t('list.drag')} tabIndex={-1} {...sort.gripProps(id)}>
                <Icon name="grip-vertical" />
              </button>
              <span className="app-row-icon">
                <Icon name={app.icon} />
              </span>
              <label className="check-row">
                <input type="checkbox" data-app={id} checked={!hidden.includes(id)} onChange={(e) => kiwi.setAppHidden(id, !e.target.checked).catch(fail)} />
                <span>{app.name}</span>
              </label>
            </li>
          );
        })}
      </ul>
      {kiwi.hasCustomOrder() ? (
        <button type="button" className="link-btn" data-act="apps-reset" onClick={() => kiwi.setAppOrder([]).catch(fail)}>
          {t('settings.appsReset')}
        </button>
      ) : null}
    </Card>
  );
}

const Fp = ({ pk }: { pk: string }) => <code title={npub(pk)}>{fingerprint(pk)}</code>;
const Who = ({ name, pk }: { name?: string; pk: string }) => (
  <span className="who">
    {name ? (
      <>
        <b>{name}</b>{' '}
      </>
    ) : null}
    <Fp pk={pk} />
  </span>
);

/** A form with one text field that resets itself after `onSubmit` succeeds. */
function OneField({
  id,
  name,
  label,
  button,
  placeholder,
  maxLength,
  onSubmit,
}: {
  id: string;
  name: string;
  label: string;
  button: string;
  placeholder?: string;
  maxLength?: number;
  onSubmit: (value: string) => Promise<boolean | undefined> | boolean | undefined;
}) {
  const [value, setValue] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if ((await onSubmit(value.trim())) !== false) setValue('');
  };
  return (
    <form className="form" id={id} onSubmit={submit}>
      <label className="field">
        <span>{label}</span>
        <input
          name={name}
          placeholder={placeholder}
          maxLength={maxLength}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          required
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      </label>
      <div className="form-actions">
        <button type="submit" className="btn btn-sm">
          {button}
        </button>
      </div>
    </form>
  );
}

function PeopleCard() {
  const t = useT();
  const kiwi = useKiwi();
  const id = useIdentity();
  const people = usePeople();
  if (!people) return null;
  const act = (p: Promise<unknown>) => p.catch(fail);
  const incoming = people.incoming();
  const outgoing = people.outgoing();
  const friends = people.friends();
  const request = async (who: string) => {
    let pk: string;
    try {
      pk = decodeKey(who);
    } catch {
      toast(t('settings.blockInvalid'), 'error');
      return false;
    }
    if (pk === id.pk) {
      toast(t('settings.selfKey'), 'error');
      return false;
    }
    try {
      const result = await people.request(pk);
      toast(t(result === 'friends' ? 'settings.nowFriends' : 'settings.requestSent'), 'success');
      return true;
    } catch (err) {
      fail(err);
      return false;
    }
  };
  return (
    <Card id="people" icon="users" title={t('settings.people')}>
      <p className="muted">{t('settings.peopleText')}</p>
      <p className="small my-key">
        <span>{t('settings.yourKey')}</span> <code id="myNpub">{npub(id.pk)}</code>{' '}
        <button type="button" className="link-btn" data-act="copy-npub" onClick={() => copyText(npub(id.pk), t('account.publicKey'))}>
          {t('account.copyNpub')}
        </button>{' '}
        {/* the same key as 64 hex characters: what a relay's list of keys that may write wants (kiwi-modules' write_pubkeys) */}
        <button type="button" className="link-btn" data-act="copy-hex" title={t('account.hexWhy')} onClick={() => copyText(id.pk, t('account.publicKeyHex'))}>
          {t('account.copyHex')}
        </button>
      </p>
      <ul className="people-list" id="requestList" hidden={!incoming.length && !outgoing.length}>
        {incoming.map((r: any) => (
          <li key={`in-${r.pk}`} data-pk={r.pk}>
            <Who name={r.name} pk={r.pk} />
            <span className="muted small">{t('settings.requestIncoming')}</span>
            <span className="actions">
              <button type="button" className="btn btn-sm btn-primary" data-accept={r.pk} onClick={() => act(people.accept(r.pk))}>
                {t('settings.accept')}
              </button>
              <button type="button" className="btn btn-sm btn-ghost" data-ignore={r.pk} onClick={() => act(people.ignore(r.pk))}>
                {t('settings.ignore')}
              </button>
            </span>
          </li>
        ))}
        {outgoing.map((r: any) => (
          <li key={`out-${r.pk}`} data-pk={r.pk}>
            <Who pk={r.pk} />
            <span className="muted small">{t('settings.requestOutgoing')}</span>
            <span className="actions">
              <button type="button" className="btn btn-sm btn-ghost" data-cancel={r.pk} onClick={() => act(people.cancel(r.pk))}>
                {t('settings.cancelRequest')}
              </button>
            </span>
          </li>
        ))}
      </ul>
      <ul className="people-list" id="friendList">
        {friends.length ? (
          friends.map((f: any) => (
            <li key={f.pk} data-pk={f.pk}>
              <Who name={f.name} pk={f.pk} />
              {/* their post-quantum signing key (shared/pq.js): pinned in the account, or changed without the pinned key's word */}
              {kiwi.pq?.state?.(f.pk) === 'changed' ? (
                <span className="key-changed small" data-key-changed={f.pk} title={t('pq.keyChanged', { name: f.name || fingerprint(f.pk) })}>
                  <Icon name="shield-alert" /> {t('pq.keyChangedShort')}
                </span>
              ) : kiwi.pq?.pinned?.(f.pk) ? (
                <span className="key-pinned" data-key-pinned={f.pk} role="img" aria-label={t('pq.keyPinned')} title={t('pq.keyPinned')}>
                  <Icon name="shield-check" />
                </span>
              ) : null}
              <span className="actions">
                {kiwi.pq?.state?.(f.pk) === 'changed' ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-accept-key={f.pk}
                    onClick={async () => {
                      const name = f.name || fingerprint(f.pk);
                      if (await confirmDialog({ title: t('pq.keyAccept'), message: t('pq.keyAcceptText', { name }), confirm: t('pq.keyAccept') }))
                        act(kiwi.pq.trust(f.pk));
                    }}
                  >
                    {t('pq.keyAccept')}
                  </button>
                ) : null}
                {chatMount() ? (
                  <a className="btn btn-sm" data-message={f.pk} href={`${kiwi.base}${chatMount()?.id}/#/dm/${f.pk}`}>
                    {t('settings.message')}
                  </a>
                ) : null}
                <button type="button" className="btn btn-sm btn-ghost" data-remove={f.pk} onClick={() => act(people.remove(f.pk))}>
                  {t('settings.removeFriend')}
                </button>
              </span>
            </li>
          ))
        ) : (
          <li className="muted small">{t('settings.noFriends')}</li>
        )}
      </ul>
      <OneField id="friendForm" name="who" label={t('settings.friendAdd')} button={t('settings.friendSend')} placeholder="npub1…" onSubmit={request} />
      <PinList friends={friends} />
    </Card>
  );
}

/**
 * Whose post-quantum signing keys are pinned in the account (shared/pq.js, pinList), each with its fingerprint to
 * compare with that person in person or by phone, and this person's own. A friend's pin is what keeps a forged key
 * out, so only someone who is no friend any more can be forgotten here.
 */
function PinList({ friends }: { friends: { pk: string; name?: string }[] }) {
  const t = useT();
  const kiwi = useKiwi();
  const [, redraw] = useState(0);
  const [mine, setMine] = useState<string | null>(null);
  useEffect(() => kiwi.pq?.onChange?.(() => redraw((n) => n + 1)), [kiwi.pq]);
  useEffect(() => {
    let live = true;
    Promise.resolve(kiwi.pq?.mySigner?.())
      .then((s: { sid?: string } | null) => live && setMine(s?.sid || null))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [kiwi.pq, kiwi.pq?.root]);
  if (!kiwi.pq) return null;
  const pins: { pk: string; sid: string; at: number; seals: boolean; changed: boolean }[] = kiwi.pq.pinList?.() || [];
  const nameOf = (pk: string) => friends.find((f) => f.pk === pk)?.name || '';
  const forget = async (pk: string) => {
    const name = nameOf(pk) || fingerprint(pk);
    if (await confirmDialog({ title: t('pq.pins.forget'), message: t('pq.pins.forgetText', { name }), confirm: t('pq.pins.forget') })) {
      kiwi.pq.unpin(pk).catch(fail);
    }
  };
  return (
    <details className="pin-list" id="pinList">
      <summary>{t('pq.pins.title', { n: pins.length })}</summary>
      <p className="muted small">{t('pq.pins.text')}</p>
      {DISTRIBUTION.policy?.requireSigned ? (
        <p className="small" id="strictHub">
          <Icon name="shield-check" /> {t('pq.strict')}
        </p>
      ) : null}
      {/* mine first, in a box of its own: the one people read aloud to their friends */}
      <div className="pin-mine" id="mySigningKey">
        <span className="pin-label">{t('pq.pins.mine')}</span>
        {mine ? <code data-sid={mine}>{readableKey(mine)}</code> : <span className="muted small">{t('pq.pins.mineNone')}</span>}
      </div>
      <h4 className="pin-heading">{t('pq.pins.theirs')}</h4>
      <ul className="pin-rows">
        {pins.length ? (
          pins.map((p) => {
            const friend = friends.some((f) => f.pk === p.pk);
            return (
              <li key={p.pk} data-pin={p.pk} data-sid={p.sid}>
                <div className="pin-who">
                  <b>{nameOf(p.pk) || t('pq.pins.unnamed')}</b> <span className="muted small">{fingerprint(p.pk)}</span>
                </div>
                <div className="pin-key">
                  <span className="pin-label">{t('pq.pins.theirKey')}</span>
                  <code className="pin-sid">{readableKey(p.sid)}</code>
                </div>
                <span className="muted small">
                  {t('pq.pins.since', { when: relTime(p.at * 1000) })} · {t(p.seals ? 'pq.pins.seals' : 'pq.pins.noSeals')}
                  {friend ? '' : ` · ${t('pq.pins.notFriend')}`}
                </span>
                {p.changed ? (
                  <span className="key-changed small">
                    <Icon name="shield-alert" /> {t('pq.keyChangedShort')}
                  </span>
                ) : null}
                {friend ? null : (
                  <span className="actions">
                    <button type="button" className="btn btn-sm btn-ghost" data-act="forget-pin" onClick={() => forget(p.pk)}>
                      {t('pq.pins.forget')}
                    </button>
                  </span>
                )}
              </li>
            );
          })
        ) : (
          <li className="muted small">{t('pq.pins.none')}</li>
        )}
      </ul>
    </details>
  );
}

function CirclesCard() {
  const t = useT();
  const people = usePeople();
  if (!people) return null;
  const friends = people.friends();
  const toggle = (circle: any, pk: string, on: boolean) => {
    const members = on ? [...circle.members, pk] : circle.members.filter((m: string) => m !== pk);
    people.circleSet(circle.id, members).catch(fail);
  };
  return (
    <Card id="circles" icon="users-round" title={t('settings.circles')}>
      <p className="muted">{t('settings.circlesText')}</p>
      <div className="circle-list" id="circleList">
        {people.circles().map((c: any) => (
          <div className="circle" data-circle={c.id} key={c.id}>
            <div className="circle-head">
              <b>{c.name}</b>
              <button type="button" className="btn btn-sm btn-ghost" data-circle-delete={c.id} onClick={() => people.circleRemove(c.id).catch(fail)}>
                {t('settings.circleDelete')}
              </button>
            </div>
            {friends.length ? (
              <ul className="people-list">
                {friends.map((f: any) => (
                  <li key={f.pk}>
                    <label className="check-row">
                      <input
                        type="checkbox"
                        data-circle-member={c.id}
                        value={f.pk}
                        checked={c.members.includes(f.pk)}
                        onChange={(e) => toggle(c, f.pk, e.target.checked)}
                      />
                      <span>
                        {f.name ? `${f.name} ` : ''}
                        <Fp pk={f.pk} />
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted small">{t('settings.circleEmpty')}</p>
            )}
          </div>
        ))}
      </div>
      <OneField
        id="circleForm"
        name="name"
        label={t('settings.circleAdd')}
        button={t('settings.circleCreate')}
        maxLength={40}
        onSubmit={async (name) => {
          if (!name) return false;
          try {
            await people.circleCreate(name);
            return true;
          } catch (err) {
            fail(err);
            return false;
          }
        }}
      />
    </Card>
  );
}

function RelaysCard() {
  const kiwi = useKiwi();
  const { net } = kiwi;
  const t = useT();
  const infos = useRelayInfos();
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState(() => savedRelays().join('\n'));
  const syncNow = async () => {
    setBusy(true);
    try {
      await net.sync.healAll();
      toast(t('account.synced'), 'success');
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };
  const diagnostics = async () => {
    const id = kiwi.identity();
    const box = await net.sync.outbox();
    const kinds: Record<number, number> = {};
    for (const ev of await net.db.byAuthor(id.pk)) kinds[ev.kind] = (kinds[ev.kind] || 0) + 1;
    const report = {
      at: new Date().toISOString(),
      lang: currentLanguage(),
      account: Boolean(id.alias),
      pubkey: id.pk,
      ownEventsByKind: kinds,
      outbox: box,
      relays: net.pool.status().relays.map((r: any) => ({
        url: r.url,
        open: r.open,
        latency: r.latency,
        lastOk: r.lastOkAt ? new Date(r.lastOkAt).toISOString() : null,
        publishError: r.publishError,
        connectError: r.error || null,
        info: infos.get(r.url)?.name || null,
      })),
      userAgent: navigator.userAgent,
    };
    copyText(JSON.stringify(report, null, 2), t('account.diagnostics'));
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    const list = text.split('\n').filter((l) => l.trim());
    if (list.some((l) => !normalizeRelayUrl(l))) return toast(t('account.invalidRelay'), 'error');
    saveRelays(list);
    location.reload();
  };
  const locked = relaysLocked();
  const publicArea = hasPublicArea();
  return (
    <Card id="relays" icon="radio-tower" title={t('account.relays')}>
      <p className="muted">{t('account.relaysText')}</p>
      {locked ? (
        <p className="muted" id="relaysLocked">
          <Icon name="lock" /> {t('account.relaysLocked', { hub: DISTRIBUTION.name })}
        </p>
      ) : null}
      {publicArea ? <h3 className="small">{t('account.hubRelays')}</h3> : null}
      <RelayList detailed network="hub" />
      {publicArea ? (
        <>
          <h3 className="small" id="publicRelays">
            {t('account.publicRelays')}
          </h3>
          <p className="muted small">
            {t('account.publicRelaysText', {
              mounts: MOUNTS.filter((m) => m.network === 'public')
                .map((m) => m.name)
                .join(', '),
            })}
          </p>
          <RelayList detailed network="public" />
        </>
      ) : null}
      <div className="form-actions">
        <button type="button" className="btn btn-sm" data-act="sync-now" disabled={busy} onClick={syncNow}>
          <span>{t('account.syncNow')}</span>
        </button>
        <button type="button" className="btn btn-sm btn-ghost" data-act="diagnostics" onClick={diagnostics}>
          <span>{t('account.diagnostics')}</span>
        </button>
      </div>
      {locked ? null : (
        <details className="relay-edit">
          <summary>{t('account.editRelays')}</summary>
          <form className="form" id="relayForm" onSubmit={save}>
            <label className="field">
              <span>{t('account.oneUrlPerLine')}</span>
              <textarea name="relays" rows={5} spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} />
            </label>
            <div className="form-actions">
              <button type="submit" className="btn btn-sm">
                {t('account.saveReconnect')}
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                data-act="relay-reset"
                onClick={() => {
                  saveRelays(defaultRelays());
                  location.reload();
                }}
              >
                {t('account.resetRelays')}
              </button>
            </div>
          </form>
        </details>
      )}
    </Card>
  );
}

/**
 * The spaces this hub's mounts serve (shared/spaces.js): name, address, relays, moderators, and whether the
 * relays hold a definition. The owner publishes it from here; a space nobody owns gets the hub's.
 */
function SpacesCard() {
  const kiwi = useKiwi();
  const t = useT();
  const id = useIdentity();
  useKiwiTick();
  if (!SPACES.length) return null;
  const publish = async (space: any) => {
    try {
      await kiwi.spaces.publish(space, space.owned ? id.sk : space.sk);
      toast(t('settings.spacePublished'), 'success');
    } catch (err) {
      fail(err);
    }
  };
  return (
    <Card id="spaces" icon="users-round" title={t('settings.spaces')}>
      <p className="muted">{t('settings.spacesText')}</p>
      <ul className="space-list" id="spaceList">
        {SPACES.map((s: any) => {
          const live = kiwi.spaces?.get(s.id) || s;
          const def = kiwi.spaces?.definition(s.id) || null;
          const mounts = MOUNTS.filter((m) => m.space?.id === s.id).map((m) => m.name);
          const owner = s.owned && s.owner === id.pk;
          return (
            <li key={s.id} data-space={s.id} data-defined={def ? 'yes' : 'no'}>
              <div className="space-row-head">
                <b className="space-name">{live.name}</b>
                {live.adult ? <span className="badge">{t('settings.spaceAdult')}</span> : null}
                <code>{s.id}</code>
              </div>
              {live.description ? <p className="small">{live.description}</p> : null}
              <p className="muted small">
                {t('settings.spaceMounts', { mounts: mounts.join(', ') })} ·{' '}
                {s.relays.length
                  ? t('settings.spaceRelaysOwn', { relays: s.relays.map((r: string) => r.replace(/^wss?:\/\//, '')).join(', ') })
                  : t('settings.spaceRelaysHub')}{' '}
                · {t('settings.spaceModerators', { n: live.moderators.length })}
              </p>
              <p className="muted small space-address">
                {t('settings.spaceAddress')}: <code>{s.address}</code>
              </p>
              <p className="muted small" data-defined={def ? 'yes' : 'no'}>
                {s.owned ? (owner ? t('settings.spaceOwned') : t('settings.spaceOwnedBy', { owner: fingerprint(s.owner) })) : t('settings.spaceUnowned')} ·{' '}
                {def ? t('settings.spaceDefined', { when: fmtDateTime(def.created_at * 1000) }) : t('settings.spaceUndefined')}
              </p>
              {owner || !s.owned ? (
                <button type="button" className="btn btn-sm" data-act="space-publish" onClick={() => publish(s)}>
                  {t('settings.spacePublish')}
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

type Check = 'checking' | { result: string; reason?: string };
const hostOf = (server: string) => server.replace(/^https?:\/\//, '');

/** Where photos and files go. A check uploads a tiny file with the person's key and deletes it again. */
function MediaCard() {
  const kiwi = useKiwi();
  const t = useT();
  useKiwiTick();
  const servers = kiwi.mediaServers();
  const [checks, setChecks] = useState<Record<string, Check>>({});
  const [text, setText] = useState<string | null>(null);
  const check = async (server: string) => {
    setChecks((c) => ({ ...c, [server]: 'checking' }));
    const r = await probe(server, { sk: kiwi.identity().sk });
    setChecks((c) => ({ ...c, [server]: r }));
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    const lines = (text ?? servers.join('\n'))
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.some((l) => !normalizeServer(l))) return toast(t('settings.mediaInvalid'), 'error');
    kiwi.setMediaServers(lines).then(() => {
      setText(null);
      toast(t('settings.mediaSaved'), 'success');
    }, fail);
  };
  const label = (c: Check) => (c === 'checking' ? t('media.result.checking') : t(`media.result.${c.result}`, { reason: c.reason || '' }));
  return (
    <Card id="media" icon="image" title={t('settings.media')}>
      <p className="muted">{t('settings.mediaText')}</p>
      {servers.length ? (
        <ul className="media-servers" id="mediaList">
          {servers.map((server) => {
            const c = checks[server];
            return (
              <li key={server} data-server={server}>
                <Icon name="server" />
                <span className="media-host">{hostOf(server)}</span>
                <span
                  className="media-result"
                  data-result={c ? (c === 'checking' ? 'checking' : c.result) : ''}
                  title={c && c !== 'checking' ? c.reason : undefined}
                >
                  {c ? label(c) : ''}
                </span>
                <button type="button" className="btn btn-sm btn-ghost" data-act="media-check" disabled={c === 'checking'} onClick={() => check(server)}>
                  {t('settings.mediaCheck')}
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="muted small" id="mediaNone">
          {t('media.none')}
        </p>
      )}
      <div className="form-actions">
        {servers.length > 1 && (
          <button type="button" className="btn btn-sm" data-act="media-check-all" onClick={() => servers.forEach(check)}>
            {t('settings.mediaCheckAll')}
          </button>
        )}
      </div>
      <details className="relay-edit" open={servers.length === 0 || undefined}>
        <summary>{t('settings.mediaEdit')}</summary>
        <form className="form" id="mediaForm" onSubmit={save}>
          <label className="field">
            <span>{t('settings.mediaOnePerLine')}</span>
            <textarea
              name="media"
              rows={5}
              spellCheck={false}
              placeholder="https://blossom.example"
              value={text ?? servers.join('\n')}
              onChange={(e) => setText(e.target.value)}
            />
          </label>
          <div className="form-actions">
            <button type="submit" className="btn btn-sm">
              {t('common.save')}
            </button>
            {kiwi.hasOwnMediaServers() && (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                data-act="media-reset"
                onClick={() =>
                  kiwi.setMediaServers(null).then(() => {
                    setText(null);
                    toast(t('settings.mediaSaved'), 'success');
                  }, fail)
                }
              >
                {t('settings.mediaReset')}
              </button>
            )}
          </div>
        </form>
      </details>
    </Card>
  );
}

function BackupCard() {
  const kiwi = useKiwi();
  const t = useT();
  const id = useIdentity();
  const [panel, setPanel] = useState<'none' | 'backup' | 'restore'>('none');
  const [last, setLast] = useState<number | null>(() => store.get(LAST_BACKUP, null));
  const [progress, setProgress] = useState('');
  const [restoreError, setRestoreError] = useState('');
  const [busy, setBusy] = useState(false);
  const file = useRef<File | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);

  const backup = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const pass = String(f.get('pass') || '');
    if (pass.length < 10) return toast(t('account.export.min10'), 'error');
    if (pass !== String(f.get('pass2') || '')) return toast(t('account.backupDialog.mismatch'), 'error');
    setProgress(t('account.backupDialog.encrypting'));
    try {
      const events = await kiwi.net.db.all();
      const payload = { app: 'kiwi', v: 3, created: new Date().toISOString(), identity: kiwi.identity(), events };
      const out = await encryptBackup(payload, pass);
      const url = URL.createObjectURL(new Blob([JSON.stringify(out)], { type: 'application/json' }));
      const a = Object.assign(document.createElement('a'), {
        href: url,
        download: `${DISTRIBUTION.id}-backup-${id.alias || 'device'}-${new Date().toISOString().slice(0, 10)}.json`,
      });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      const now = Date.now();
      store.set(LAST_BACKUP, now);
      setLast(now);
      setPanel('none');
      toast(t('settings.backedUp', { n: events.length }), 'success');
    } catch (err) {
      fail(err);
    } finally {
      setProgress('');
    }
  };

  const restore = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!file.current) return;
    const pass = String(new FormData(e.currentTarget).get('pass') || '');
    setRestoreError('');
    setBusy(true);
    try {
      setProgress(t('account.restoreDialog.decrypting'));
      const payload = await decryptBackup(JSON.parse(await file.current.text()), pass);
      const rid = payload.identity;
      if (!isHex64(rid?.sk) || pubkeyOf(rid.sk) !== rid.pk) throw new Error(t('account.restoreDialog.noKey'));
      const events = Array.isArray(payload.events) ? payload.events : [];
      setProgress(t('session.restoring', { n: events.length }));
      for (const ev of events) await kiwi.net.db.put(ev);
      // with its second secret, when the backup has it: what it sealed to itself since 0.33 opens only with that
      adoptIdentity({
        sk: rid.sk,
        pk: rid.pk,
        alias: rid.alias || null,
        accountPk: rid.accountPk || null,
        created: Date.now(),
        ...(isHex64(rid.root) ? { root: rid.root } : {}),
      });
      for (const ev of events) kiwi.net.sync.publish(ev).catch(() => {});
      setProgress(t('session.syncing'));
      await new Promise((r) => setTimeout(r, 1500));
      location.reload();
    } catch (err) {
      setRestoreError(err instanceof SyntaxError ? t('account.restoreDialog.notJson') : tErr(err));
      setBusy(false);
      setProgress('');
    }
  };

  return (
    <Card id="backup" icon="shield" title={t('account.backup')}>
      <p className="muted">{t('settings.backupText')}</p>
      <div className="form-actions">
        <button type="button" className="btn" data-act="backup" onClick={() => setPanel('backup')}>
          <span>{t('account.downloadBackup')}</span>
        </button>
        <label className="btn btn-ghost file-btn">
          <span>{t('account.restoreBackup')}</span>
          <input
            type="file"
            accept=".json,application/json"
            id="restoreFile"
            hidden
            ref={fileInput}
            onChange={(e) => {
              file.current = e.target.files?.[0] || null;
              setRestoreError('');
              setPanel(file.current ? 'restore' : 'none');
            }}
          />
        </label>
      </div>
      <p className="muted small" id="lastBackup">
        {last ? t('account.lastBackup', { when: fmtDateTime(last) }) : ''}
      </p>
      <form className="form passphrase" id="backupForm" hidden={panel !== 'backup'} onSubmit={backup}>
        <p className="small">{t('account.backupDialog.text')}</p>
        <label className="field">
          <span>{t('account.backupDialog.passphrase')}</span>
          <input name="pass" type="password" autoComplete="new-password" required minLength={10} />
        </label>
        <label className="field">
          <span>{t('account.backupDialog.repeat')}</span>
          <input name="pass2" type="password" autoComplete="new-password" required />
        </label>
        <div className="form-actions">
          <button type="submit" className="btn btn-primary btn-sm">
            {t('account.backupDialog.download')}
          </button>
          <button type="button" className="btn btn-sm btn-ghost" data-act="cancel-backup" onClick={() => setPanel('none')}>
            {t('common.cancel')}
          </button>
          <span className="progress-text" id="bkProgress">
            {panel === 'backup' ? progress : ''}
          </span>
        </div>
      </form>
      <form className="form passphrase" id="restoreForm" hidden={panel !== 'restore'} onSubmit={restore}>
        <p className="small">{t('account.restoreDialog.text')}</p>
        <label className="field">
          <span>{t('account.backupDialog.passphrase')}</span>
          <input name="pass" type="password" autoComplete="off" required />
        </label>
        <div className="form-actions">
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
            {t('account.restoreDialog.restore')}
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            data-act="cancel-restore"
            onClick={() => {
              setPanel('none');
              file.current = null;
              if (fileInput.current) fileInput.current.value = '';
            }}
          >
            {t('common.cancel')}
          </button>
          <span className="progress-text" id="rsProgress">
            {panel === 'restore' ? progress : ''}
          </span>
        </div>
        <p className="form-error" id="rsError" hidden={!restoreError}>
          {restoreError}
        </p>
      </form>
    </Card>
  );
}

function BlockedCard() {
  const t = useT();
  const id = useIdentity();
  const blocks = useBlocks();
  const entries = blocks?.list() || [];
  const block = async (who: string) => {
    let pk: string;
    try {
      pk = decodeKey(who);
    } catch {
      toast(t('settings.blockInvalid'), 'error');
      return false;
    }
    if (pk === id.pk) {
      toast(t('settings.blockInvalid'), 'error');
      return false;
    }
    try {
      await blocks.block(pk);
      return true;
    } catch (err) {
      fail(err);
      return false;
    }
  };
  return (
    <Card id="blocked" icon="shield" title={t('settings.blocked')}>
      <p className="muted">{t('settings.blockedText')}</p>
      <ul className="blocked-list" id="blockedList">
        {entries.length ? (
          entries.map((e: any) => (
            <li key={e.pubkey}>
              <Fp pk={e.pubkey} />
              {e.reason ? <span className="muted small">{e.reason}</span> : null}
              <button type="button" className="btn btn-sm btn-ghost" data-unblock={e.pubkey} onClick={() => blocks.unblock(e.pubkey).catch(fail)}>
                {t('settings.unblock')}
              </button>
            </li>
          ))
        ) : (
          <li className="muted small">{t('settings.blockedEmpty')}</li>
        )}
      </ul>
      <OneField id="blockForm" name="who" label={t('settings.blockAdd')} button={t('settings.block')} placeholder="npub1…" onSubmit={block} />
    </Card>
  );
}

function DeviceWipeCard() {
  const { net } = useKiwi();
  const t = useT();
  const wipe = () => {
    if (!confirm(t('settings.wipeConfirm'))) return;
    forgetIdentity();
    for (const key of Object.keys(localStorage)) if (/^(wjs\.(identity|carried|settings)|loadout\.)/.test(key)) localStorage.removeItem(key);
    net.db.clear().finally(() => location.replace('./'));
  };
  return (
    <Card id="thisDevice" icon="log-out" title={t('account.device')} className="card-danger">
      <p className="muted">{t('settings.deviceCardText')}</p>
      <button type="button" className="btn btn-danger" data-act="wipe" onClick={wipe}>
        {t('settings.wipe')}
      </button>
    </Card>
  );
}

/** What every app shares; each app explains its own parts in its own settings. */
function HowCard() {
  return <HowItWorks items={DISTRIBUTION.how || HOW.hub} />;
}

/** Four tabs, so the page stays short; every card keeps its id, and a link to a card opens its tab. */
const TABS = {
  account: ['account', 'people', 'circles', 'blocked'],
  general: ['device', 'notify', 'apps', 'pow'],
  network: ['relays', 'spaces', 'media'],
  data: ['backup', 'thisDevice', 'how'],
} as const;
type Tab = keyof typeof TABS;
const tabFor = (hash: string): Tab => {
  const id = hash.replace(/^#/, '');
  if (id in TABS) return id as Tab;
  return (Object.keys(TABS) as Tab[]).find((tab) => (TABS[tab] as readonly string[]).includes(id)) ?? 'account';
};

export function Settings() {
  const t = useT();
  usePeopleNotices();
  const [tab, setTab] = useState<Tab>(() => tabFor(location.hash));
  // A link to a tab or a card (#people, #relays, #backup …) opens its tab; a card is scrolled to once drawn.
  useEffect(() => {
    const follow = () => {
      setTab(tabFor(location.hash));
      const id = location.hash.slice(1);
      if (id && !(id in TABS)) requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView());
    };
    follow();
    addEventListener('hashchange', follow);
    return () => removeEventListener('hashchange', follow);
  }, []);
  const choose = (next: Tab) => {
    history.replaceState(null, '', `#${next}`);
    setTab(next);
  };
  const cards: Record<Tab, React.ReactNode> = {
    account: (
      <>
        <AccountCard />
        <PeopleCard />
        <CirclesCard />
        <BlockedCard />
      </>
    ),
    general: (
      <>
        <DeviceCard />
        <NotifyCard />
        <AppsCard />
        <PowCard />
      </>
    ),
    network: (
      <>
        <RelaysCard />
        <SpacesCard />
        <MediaCard />
      </>
    ),
    data: (
      <>
        <BackupCard />
        <DeviceWipeCard />
        <HowCard />
      </>
    ),
  };
  return (
    <>
      <TopBar
        brand={{ href: './', html: DISTRIBUTION.brandHtml, label: DISTRIBUTION.name }}
        right={
          <>
            <StatusPill href="#relays" />
            <a className="wjs-pill" href="./">
              <Icon name="chevron-left" />
              <span>{t('settings.back')}</span>
            </a>
          </>
        }
      />
      <main className="settings">
        <h1>{t('settings.title')}</h1>
        <div className="settings-tabs" role="tablist" aria-label={t('settings.title')}>
          {(Object.keys(TABS) as Tab[]).map((id) => (
            <button key={id} type="button" role="tab" data-tab={id} aria-selected={tab === id} onClick={() => choose(id)}>
              {t(`settings.tab.${id}`)}
            </button>
          ))}
        </div>
        <div role="tabpanel" data-panel={tab}>
          {cards[tab]}
        </div>
      </main>
      <footer className="foot">
        <p dangerouslySetInnerHTML={{ __html: t('hub.footer') }} />
      </footer>
      <Toasts />
    </>
  );
}
