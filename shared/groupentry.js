// One group's entry in the account's settings, and two copies of it put
// together. The settings are one event and the newest counts, so a device
// that was away, or two at once, write over each other's list of groups. What
// must not get lost that way (somebody put out, somebody let in again, the
// link's new token) carries when it was said, and two copies of an entry are
// put together from what each of them knows, never by which was written last.
// Whatever the order and on whichever device, the outcome is the same, so two
// devices do not take turns writing it. shared/groups.js keeps the entries.

export const MAX_BARRED = 100; // people the host put out whom only the host lets in again, each by when
const MAX_LET = 50; // people let in whose joining has not been seen yet
const LET_BEFORE = 3600; // seconds before a move in which somebody let in on another device may have been missed by it

/** A person as the entries name them where a whole key would be too long. */
export const idOf = (pk) => pk.slice(0, 16);
/** Where a group's events are now: its id is its first address, and it has another since someone went. */
export const addrOf = (g) => g.at || g.pub;

const num = (x) => Number(x) || 0;
/** Which of two copies of a group's entry is further on: by the host's count of keys; of two keys made at once, one and the same for everybody. */
export const ahead = (a, b) => num(a.kn) > num(b.kn) || (num(a.kn) === num(b.kn) && a.k !== b.k && addrOf(a) < addrOf(b));

/** Dates by person, the newest `MAX_BARRED` of them. */
const newest = (dates) => Object.fromEntries(Object.entries(dates).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, MAX_BARRED));
/** Two lists of dates by person: the later date of each. */
function latest(a, b) {
  const out = {};
  for (const [id, when] of [...Object.entries(a || {}), ...Object.entries(b || {})]) out[id] = Math.max(num(out[id]), num(when));
  return out;
}

/** Who has gone from the group, and when (`went`): those of earlier moves with these, each by the newest date, the last fifty. */
export function withWent(before, gone) {
  const all = { ...(before || {}) };
  for (const [pk, when] of gone) all[idOf(pk)] = Math.max(num(all[idOf(pk)]), when);
  return Object.fromEntries(Object.entries(newest(all)).slice(0, MAX_LET));
}

/** The entry's part that says who is put out, with one person more; `now_`: seconds. */
export const withBarred = (g, pk, now_) => ({ barred: newest({ ...(g.barred || {}), [idOf(pk)]: Math.max(now_, num(g.back?.[idOf(pk)]) + 1) }) });
/** And with one person let in again: said with its own date, else a copy that does not know of it would put them out anew. */
export function withBack(g, pk, now_) {
  const { [idOf(pk)]: was, ...barred } = g.barred || {};
  return { barred, back: newest({ ...(g.back || {}), [idOf(pk)]: Math.max(now_, num(was)) }), putOut: (g.putOut || []).filter((x) => x !== pk) };
}

/** Of the people the entry says are in: those the host let in themselves, the first of them. */
const ownIn = (g) => (Array.isArray(g.who?.in) ? g.who.in.slice(0, num(g.who.h)) : []);

/** What two copies are compared by: only what putTogether() decides, so nothing else makes a device write. */
const known = (g) => {
  const dates = (map) => Object.entries(map || {}).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const people = (list) => [...(list || [])].sort();
  return JSON.stringify([addrOf(g), g.k, g.host, g.r || '', num(g.joined), num(g.info?.at), g.info?.a || '', Boolean(g.bound), dates(g.barred), dates(g.back), people(g.putOut), g.invite || '', num(g.inviteAt), people(g.let), people(ownIn(g))]);
};

/**
 * Two copies of a group's entry as one. `theirs` is what the settings say now, `mine` what this device knew; the
 * answer is `theirs` itself when this device knows nothing that it lacks.
 * @param {any} theirs
 * @param {any} mine
 * @param {{ isIn?: (pk: string, address: string) => boolean }} [options]  isIn: is this person seen to be in the group at this address (nobody waits for them any more)?
 */
export function putTogether(theirs, mine, { isIn = () => false } = {}) {
  if (!mine || mine === theirs) return theirs;
  const further = ahead(mine, theirs);
  const [front, behind] = further ? [mine, theirs] : [theirs, mine];
  const out = further ? { ...theirs, ...mine } : { ...theirs };
  if (num(behind.joined) > num(front.joined)) out.joined = behind.joined;
  if (!front.r && behind.r) Object.assign(out, { r: behind.r, host: behind.host }); // who the host is, with the proof
  if (behind.bound) out.bound = true;
  // the host's last info at the address the group is at
  const infoAt = (g) => (g.info && (g.info.a || g.pub) === addrOf(front) ? num(g.info.at) : 0);
  if (infoAt(behind) > infoAt(front)) Object.assign(out, { info: behind.info, name: behind.name });
  // a version before 0.38.2 lets somebody in again without saying when. A removal that is done came before the key both
  // copies have: whoever one of them waits for, and the other has put out, was let in after it
  const again = {};
  const redo = [];
  if (front.k === behind.k)
    for (const [x, y] of [[front, behind], [behind, front]])
      for (const pk of x.let || []) {
        if (!y.barred?.[idOf(pk)] || x.barred?.[idOf(pk)] || (y.putOut || []).includes(pk)) continue;
        if (!num(x.letAt?.[idOf(pk)])) again[idOf(pk)] = num(y.barred[idOf(pk)]);
        // since 0.38.2 it says when, and lifts a removal it knows of itself (`back`). This one it did not know: both
        // devices moved the group in the same moment, to the same keys, and it hands them to somebody put out: once more
        else redo.push(pk);
      }
  if (front.barred || behind.barred || front.back || behind.back || front.putOut || behind.putOut) {
    const back = newest(latest(latest(front.back, behind.back), again));
    const barred = newest(Object.fromEntries(Object.entries(latest(front.barred, behind.barred)).filter(([id, when]) => when > num(back[id]))));
    // a removal asked for on one device and not done yet. The copy further on may have done it: it knows of it then
    const open = (behind.putOut || []).filter((pk) => front.k === behind.k || num(front.barred?.[idOf(pk)]) < num(behind.barred?.[idOf(pk)]));
    Object.assign(out, { back, barred, putOut: [...new Set([...(front.putOut || []), ...open, ...redo])].filter((pk) => barred[idOf(pk)]) });
  }
  // the link's token: the one made last (a removal and "reset the link" make a new one)
  if (num(behind.inviteAt) > num(front.inviteAt)) Object.assign(out, { invite: behind.invite, inviteAt: behind.inviteAt });
  // people let in on another device a moment ago. From a copy of before the last key only those let in just before the
  // group moved: the device that moved it had not been told of them, and they hold keys nobody uses any more
  const missed = (pk) => front.k === behind.k || (num(front.movedAt) > 0 && num(behind.letAt?.[idOf(pk)]) > num(front.movedAt) - LET_BEFORE);
  // and those who had come already, at the address the group has just left: let in by the host, and not on the word of
  // the device that moved it
  const come = front.who?.at === addrOf(front) && behind.who?.at === (front.past || [])[0] ? ownIn(behind).filter((pk) => !(front.who.in || []).includes(pk)) : [];
  // (gone by the time the group moved, and not let in again after that)
  const hasGone = (pk) => num(front.went?.[idOf(pk)]) > 0 && !(num(behind.letAt?.[idOf(pk)]) > num(front.went[idOf(pk)]));
  const more = [...new Set([...(behind.let || []).filter(missed), ...come])].filter((pk) => !(front.let || []).includes(pk) && !(front.who?.at === addrOf(front) && (front.who.in || []).includes(pk)) && pk !== front.host && !out.barred?.[idOf(pk)] && !hasGone(pk) && !isIn(pk, addrOf(front)));
  if (more.length) {
    const all = [...(front.let || []), ...more].slice(0, MAX_LET);
    const theirs_ = (a, b) => Object.fromEntries(Object.entries({ ...(b || {}), ...(a || {}) }).filter(([id]) => all.some((pk) => idOf(pk) === id)));
    Object.assign(out, { let: all, letAs: theirs_(front.letAs, behind.letAs), letAt: theirs_(front.letAt, { ...Object.fromEntries(come.map((pk) => [idOf(pk), num(front.movedAt)])), ...(behind.letAt || {}) }) });
    // the keys they were given open an address the group has left: the present ones are still to be handed to them. At
    // one key they are when the device that let them in had not come to it yet
    const isDue = (g, pk) => (g.due || []).some((x) => idOf(x) === idOf(pk));
    const owed = all.filter((pk) => more.includes(pk) && !isDue(front, pk) && (front.k !== behind.k || isDue(behind, pk)));
    if (owed.length) out.due = [...(front.due || []), ...owed];
    if (owed.length && front.k !== behind.k) out.owe = { ...Object.fromEntries(owed.map((pk) => [idOf(pk), 1])), ...(front.owe || {}) };
  }
  // nobody is waited for whose removal stands (it was asked for on the other device, before or after)
  if ((out.let || []).some((pk) => out.barred?.[idOf(pk)])) out.let = out.let.filter((pk) => !out.barred[idOf(pk)]);
  // whom the host let in themselves, as either copy knows it: their places come first (whoFor in shared/groups.js)
  if (front.who?.at === behind.who?.at && Array.isArray(front.who?.in)) {
    const own = [...ownIn(front), ...ownIn(behind).filter((pk) => front.who.in.includes(pk) && !ownIn(front).includes(pk))];
    if (own.length > ownIn(front).length) out.who = { ...front.who, in: [...own, ...front.who.in.filter((pk) => !own.includes(pk))], h: own.length };
  }
  return known(out) === known(theirs) ? theirs : out;
}
