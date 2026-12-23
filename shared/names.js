// The name someone goes by on screen. A friend is called what I know them as.
// Anyone else is called what they wrote themselves, and may write anything: a
// friend's name, mine, a name with another alphabet's letters in it that looks
// like one of those, or signs that turn the text around. So what a stranger
// wrote is cleaned, and where it reads like the name of someone I know, the
// start of their key stands beside it (0.38.2): two people with one name are
// told apart, and nobody passes for a friend by typing their name.
import { fingerprint } from './events.js';

const MAX = 60;
// letters of other alphabets, and digits, that look like a Latin letter (the common ones; accents go with NFKD)
const LOOKS = Object.fromEntries(
  Object.entries({
    a: 'аαɑ4@',
    b: 'вьβ8',
    c: 'сϲ',
    d: 'ԁ',
    e: 'еεєё3',
    g: 'ɡ9',
    h: 'һн',
    i: 'іιїıӏ1l|!',
    j: 'јϳ',
    k: 'кκ',
    m: 'мμ',
    n: 'пηո',
    o: 'оοσօø0',
    p: 'рρ',
    q: 'ԛ',
    r: 'гř',
    s: 'ѕ5$',
    t: 'тτ7',
    u: 'υսц',
    v: 'νѵ',
    w: 'ωԝш',
    x: 'хχ',
    y: 'уγү',
    z: '2',
  }).flatMap(([letter, like]) => [...like].map((c) => [c, letter])),
);

/** A name as it is shown: one line, without signs that hide or turn text, 60 characters at most. */
export const cleanName = (name) =>
  [...(typeof name === 'string' ? name : '').slice(0, 500).replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\u115f\u1160\u2800\u3164\uffa0]/gu, ' ').replace(/\p{M}{3,}/gu, '').replace(/\s+/g, ' ').trim()]
    .slice(0, MAX)
    .join('');

/** What a name looks like at a glance: letters and digits only, look-alikes as one. */
export const looksOf = (name) =>
  [...cleanName(name).normalize('NFKD').toLowerCase()]
    .map((c) => LOOKS[c] || c)
    .join('')
    .replace(/rn/g, 'm')
    .replace(/vv/g, 'w')
    .replace(/[^\p{L}\p{N}]/gu, '');

/** Does what they wrote read like this name (or begin with it: "Ann (you)", "Ann Smith" for Ann)? */
export const readsLike = (written, name) => {
  const known = looksOf(name);
  const theirs = looksOf(written);
  return Boolean(known) && (theirs === known || (known.length >= 3 && theirs.startsWith(known)));
};

/**
 * The name to show for a key that is not mine.
 * @param {string} pk
 * @param {string} written  the name they gave themselves, if any
 * @param {{ friends?: () => { pk: string, name?: string }[] } | null} [people]
 * @param {string | null} [mine]  my own name
 */
export function shownName(pk, written, people = null, mine = null) {
  const friends = people?.friends?.() || [];
  const friend = friends.find((f) => f.pk === pk);
  if (friend) return friend.name || cleanName(written) || fingerprint(pk);
  const name = cleanName(written);
  if (!name) return fingerprint(pk);
  const taken = [...(mine ? [mine] : []), ...friends.map((f) => f.name)].some((n) => n && readsLike(name, n));
  return taken ? `${name} · ${fingerprint(pk)}` : name;
}
