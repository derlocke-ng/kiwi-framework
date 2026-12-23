// What every page shows for People and the chat: a toast for a new friend
// request, for someone asking to join a group you host and for being let into
// one you asked to join, for something shared with you that no open app has
// taken (once per device), for a message that arrives while you are
// elsewhere, and for a call ringing (with the way to answer it in the chat);
// the same as browser notifications when the device asked for them. An account
// from before the second secret is told once, on each device, that it gets it
// with its password (shared/account.js).
import { useEffect } from 'react';
import { appById, mountsOf } from '../shared/apps.js';
import { fingerprint } from '../shared/events.js';
import { t } from '../shared/i18n.js';
import { shownName } from '../shared/names.js';
import { store } from '../shared/util.js';
import { useGroups, useKiwi, useMessages, usePeople } from './hooks';
import { chatMount, notifyBrowser } from './notify';
import { dismiss, toast } from './toast';

const NOTIFIED = 'wjs.people.notified';

export function usePeopleNotices(): void {
  const kiwi = useKiwi();
  const { base, current } = kiwi;
  const people = usePeople();
  const messages = useMessages();
  const groups = useGroups();
  const icon = `${base}icon-192.png`;
  // a group's message while this page is open, unless that group is on screen; and a group that was closed
  useEffect(() => {
    const chat = chatMount();
    if (!groups || !chat) return;
    const offMessage = groups.onMessage((m: any) => {
      if (current === chat.id && messages?.active === m.conv) return;
      const g = groups.entry(m.conv);
      // the group's own link (a member's: no token), at the message
      const href = g
        ? `${base}${chat.id}/#/group/${m.conv}/${g.host}/${g.invite || '-'}/${encodeURIComponent(m.groupName || g.name || '')}?m=${m.id}`
        : `${base}${chat.id}/#/groups`;
      const title = t('notify.groupMessage', { name: shownName(m.from, m.name, people, kiwi.identity().alias), group: m.groupName || g?.name || '' });
      toast(title, 'info', 8000, { label: t('people.open'), href });
      notifyBrowser({ title, body: (m.file ? t('files.preview', { name: m.file.name }) : m.text).slice(0, 120), url: href, tag: `group-${m.conv}`, icon });
    });
    // the host let me in: the group is in my list now, wherever I am
    const offJoined = groups.onJoined((g: any) => {
      const href = `${base}${chat.id}/#/group/${g.pub}/${g.host}/${g.invite || '-'}/${encodeURIComponent(g.name || '')}`;
      const title = t('notify.groupJoined', { group: g.name || t('notify.aGroup') });
      toast(title, 'success', 10000, { label: t('people.open'), href });
      notifyBrowser({ title, url: href, tag: `joined-${g.pub}`, icon });
    });
    const offGone = groups.onGone(({ name, why }: any) => {
      if (why === 'closed') toast(t('notify.groupClosed', { group: name }), 'info', 8000);
    });
    const offInvite = groups.onInvite((i: any) => {
      const href = `${base}${chat.id}/#/groups`;
      const title = t(i.type === 'room' ? 'notify.roomInvite' : 'notify.groupInvite', {
        name: people?.nameOf?.(i.from) || fingerprint(i.from),
        group: i.name || '',
      });
      toast(title, 'info', 12000, { label: t('people.open'), href });
      notifyBrowser({ title, url: href, tag: `invite-${i.id}`, icon });
    });
    return () => {
      offMessage();
      offJoined();
      offGone();
      offInvite();
    };
  }, [groups, messages, people, base, current, icon, kiwi]);
  // a call while this page is open, on any page but the chat's own (it rings there itself): a friend's, or in a group
  useEffect(() => {
    const chat = chatMount();
    if (!messages || !chat || current === chat.id) return;
    const shown = new Map<string, number>();
    return messages.onCall((line: any) => {
      const id = line.call.id;
      const ringing = line.call.state === 'ringing' && line.from !== kiwi.identity().pk && Date.now() / 1000 - line.at < 45 && Boolean(line.call.secret);
      if (!ringing) {
        if (shown.has(id)) dismiss(shown.get(id) as number);
        shown.delete(id);
        return;
      }
      if (shown.has(id) || (line.group ? !groups?.entry(line.conv) : !people?.isFriend(line.from))) return;
      const name = people?.friends?.().find((f: any) => f.pk === line.from)?.name || people?.nameOf?.(line.from) || fingerprint(line.from);
      const title = line.group ? t('notify.callGroup', { name, group: groups?.entry(line.conv)?.name || '' }) : t('notify.call', { name });
      const href = `${base}${chat.id}/#/call/${id}`;
      shown.set(id, toast(title, 'info', 45_000, { label: t('notify.answer'), href }));
      notifyBrowser({ title, url: href, tag: `call-${id}`, icon });
    });
  }, [messages, people, groups, base, current, icon, kiwi]);
  // a message while this page is open, unless it is the conversation on screen
  useEffect(() => {
    const chat = chatMount();
    if (!messages || !chat) return;
    return messages.onMessage((m: any) => {
      if (current === chat.id && messages.active === m.conv) return;
      // the friend's name as we know them, else the name they signed the message with (a friend who asked before names travelled, or no friend yet)
      const name = shownName(m.from, m.name, people, kiwi.identity().alias);
      const href = `${base}${chat.id}/#/dm/${m.conv}`;
      toast(t('notify.message', { name }), 'info', 8000, { label: t('people.open'), href });
      notifyBrowser({
        title: t('notify.message', { name }),
        body: (m.file ? t('files.preview', { name: m.file.name }) : m.text).slice(0, 120),
        url: href,
        tag: `msg-${m.conv}`,
        icon,
      });
    });
  }, [messages, people, base, current, icon, kiwi]);
  useEffect(() => {
    if (!people) return;
    // A tick later: an app takes its own shares (people.onShare) in effects of the same render.
    const timer = setTimeout(() => run(people));
    return () => clearTimeout(timer);
  });
  function run(people: any) {
    const done = new Set<string>(store.get(NOTIFIED, []));
    const fresh: string[] = [];
    // an account without the second secret: said once per device, with the way to the account page
    const me = kiwi.identity();
    if (current !== 'settings' && kiwi.rootState() === 'offer' && !done.has(`second:${me.pk}`)) {
      fresh.push(`second:${me.pk}`);
      toast(t('notify.secondSecret'), 'info', 15000, { label: t('hub.settings'), href: `${base}settings.html#account` });
    }
    if (current !== 'settings') {
      for (const r of people.incoming()) {
        const key = `req:${r.pk}:${r.at}`;
        if (done.has(key)) continue;
        fresh.push(key);
        const name = shownName(r.pk, r.name, people, kiwi.identity().alias);
        toast(t('people.requestNotice', { name }), 'info', 10000, {
          label: t('hub.settings'),
          href: `${base}settings.html#people`,
        });
        notifyBrowser({ title: t('people.requestNotice', { name }), url: `${base}settings.html#people`, tag: `req-${r.pk}`, icon });
      }
    }
    for (const s of people.shares()) {
      if (people.handles(s.app)) continue; // this page's app takes it itself
      const key = `share:${s.id}`;
      if (done.has(key)) continue;
      fresh.push(key);
      const app = appById(s.app);
      const href = typeof s.payload?.url === 'string' ? s.payload.url : `${base}${mountsOf(s.app)[0]?.id || s.app}/`;
      toast(t('people.shareNotice', { name: s.name, app: app?.name || s.app }), 'info', 12000, {
        label: t('people.open'),
        href,
        onClick: () => people.consume(s.id),
      });
      notifyBrowser({ title: t('people.shareNotice', { name: s.name, app: app?.name || s.app }), url: href, tag: `share-${s.id}`, icon });
    }
    // someone at the door of a group I host, once per knock and device; not while that group is on screen (it shows them)
    const chat = chatMount();
    for (const r of groups?.allRequests?.() || []) {
      const key = `knock:${r.pub}:${r.pk}:${r.at}`;
      if (done.has(key) || !chat) continue;
      if (current === chat.id && messages?.active === r.pub) continue;
      fresh.push(key);
      const g = groups.entry(r.pub);
      const href = `${base}${chat.id}/#/group/${r.pub}/${g?.host || ''}/${g?.invite || '-'}/${encodeURIComponent(r.group || '')}`;
      const title = t('notify.groupKnock', { name: shownName(r.pk, r.name, people, kiwi.identity().alias), group: r.group || t('notify.aGroup') });
      toast(title, 'info', 15000, { label: t('people.open'), href });
      notifyBrowser({ title, url: href, tag: `knock-${r.pub}-${r.pk}`, icon });
    }
    if (fresh.length) store.set(NOTIFIED, [...done, ...fresh].slice(-300));
  }
}
