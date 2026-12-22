// Bans, on the pages of a mount that serves a space (shared/standing.js): a
// moderator bans someone from a post's menu or the person's page, sees who is
// banned in the app's settings and lifts it there; someone banned is told
// at the top of the app, with a way to write to a moderator. The shell draws
// the note and the list (ui/AppShell.tsx), so an app only offers the menu item.
//
//   const bans = useBans();
//   openMenu(el, [ …, ...bans.items(entry.pubkey, name) ]);
import { npub } from '../../shared/account.js';
import { fingerprint } from '../../shared/events.js';
import { fmtDate, fmtList, tErr } from '../../shared/i18n.js';
import { isModerator } from '../../shared/spaces.js';
import { Icon } from '../components';
import { confirmDialog, type MenuItem } from '../dialogs';
import { useIdentity, useKiwi, usePeople, useSpace, useStanding, useT } from '../hooks';
import { chatMount } from '../notify';
import { toast } from '../toast';

export interface Bans {
  /** may I ban this person here? */
  can: (pk: string) => boolean;
  banned: (pk: string) => boolean;
  ban: (pk: string, name: string) => Promise<void>;
  lift: (pk: string) => Promise<void>;
  /** the item of a post's menu: ban, or lift the ban; nothing for someone who is no moderator */
  items: (pk: string, name: string) => MenuItem[];
}

const fail = (err: unknown) => toast(tErr(err), 'error');

/** The names of the hub's spaces I moderate: a ban holds in all of them. */
const useModerated = () => {
  const id = useIdentity();
  const standing = useStanding();
  return (): string => fmtList((standing?.moderated(id.pk) || []).map((s: { name: string }) => s.name));
};

export function useBans(): Bans {
  const t = useT();
  const id = useIdentity();
  const space = useSpace();
  const standing = useStanding();
  const spaces = useModerated();
  const can = (pk: string) => Boolean(space && standing && pk !== id.pk && isModerator(space, id.pk) && !isModerator(space, pk));
  const banned = (pk: string) => Boolean(standing?.banned(pk, space));
  const ban = async (pk: string, name: string) => {
    if (!(await confirmDialog({ title: t('ban.title', { name }), message: t('ban.text', { name, spaces: spaces() }), confirm: t('ban.do'), danger: true })))
      return;
    await standing.ban(pk).then(() => toast(t('ban.done'), 'success'), fail);
  };
  const lift = (pk: string) => standing.ban(pk, false).then(() => toast(t('ban.lifted'), 'success'), fail);
  const items = (pk: string, name: string): MenuItem[] =>
    !can(pk)
      ? []
      : banned(pk)
        ? [{ label: t('ban.lift'), icon: 'check', act: 'lift-ban', run: () => lift(pk) }]
        : [{ label: t('ban.ban'), icon: 'shield-alert', act: 'ban', danger: true, run: () => ban(pk, name) }];
  return { can, banned, ban, lift, items };
}

/** On a person's page: that they are banned here, and for a moderator the button to ban them or lift it. */
export function BanStatus({ pk, name }: { pk: string; name: string }) {
  const t = useT();
  const space = useSpace();
  const bans = useBans();
  const banned = bans.banned(pk);
  if (!banned && !bans.can(pk)) return null;
  return (
    <>
      {banned ? (
        <p className="small ban-status" id="banStatus">
          <Icon name="shield-alert" /> {t('ban.status', { space: space?.name || '' })}
        </p>
      ) : null}
      {bans.can(pk) ? (
        <div className="form-actions">
          <button
            type="button"
            className={`btn btn-sm${banned ? '' : ' btn-ghost'}`}
            data-act={banned ? 'lift-ban' : 'ban'}
            onClick={() => (banned ? bans.lift(pk) : bans.ban(pk, name))}
          >
            <Icon name={banned ? 'check' : 'shield-alert'} />
            <span>{t(banned ? 'ban.lift' : 'ban.ban')}</span>
          </button>
        </div>
      ) : null}
    </>
  );
}

/** What someone banned is told at the top of the app. */
export function BanNotice() {
  const t = useT();
  const kiwi = useKiwi();
  const id = useIdentity();
  const space = useSpace();
  const standing = useStanding();
  if (!space || !standing?.banned(id.pk, space)) return null;
  const by = standing.decision(id.pk, space)?.by;
  const chat = chatMount();
  return (
    <div className="banner" id="banNotice">
      <Icon name="shield-alert" />
      <p>
        {t('ban.you', { space: space.name })}
        {chat && by ? (
          <>
            {' '}
            <a href={`${kiwi.base}${chat.id}/#/dm/${by}?text=${encodeURIComponent(t('ban.askText', { space: space.name }))}`}>{t('ban.ask')}</a>
          </>
        ) : null}
      </p>
    </div>
  );
}

/** Who is banned from the space this app serves, for its moderators: a card of the app's settings. */
export function BannedList() {
  const t = useT();
  const id = useIdentity();
  const people = usePeople();
  const space = useSpace();
  const standing = useStanding();
  const bans = useBans();
  const spaces = useModerated();
  if (!space || !standing || !isModerator(space, id.pk)) return null;
  const list: { pk: string; at: number; by: string }[] = standing.bannedFrom(space);
  const nameOf = (pk: string) => (pk === id.pk ? t('ban.me') : people?.nameOf(pk) || fingerprint(pk));
  return (
    <div className="card" id="bannedPeople">
      <h2>
        <Icon name="shield-alert" />
        {t('ban.list')}
      </h2>
      <p className="muted small">{list.length ? t('ban.listText', { spaces: spaces() }) : t('ban.none')}</p>
      {list.length ? (
        <ul className="ban-list">
          {list.map((b) => (
            <li key={b.pk} data-banned={b.pk}>
              <span className="ban-who">
                <span title={npub(b.pk)}>{nameOf(b.pk)}</span>
                <span className="muted small">{t('ban.since', { date: fmtDate(b.at * 1000), name: nameOf(b.by) })}</span>
              </span>
              <button type="button" className="btn btn-sm" data-act="lift-ban" onClick={() => bans.lift(b.pk)}>
                {t('ban.lift')}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
