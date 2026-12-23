// How hard a password is to guess, roughly: the bits its length and kinds of
// characters give, less what patterns take away (a run of the same character,
// a sequence like abc or 321, a keyboard row, a word or a well-known
// password). An estimate, not zxcvbn: enough to point at the weak ones in the
// vault's health report, made on the device, and (0.35) to refuse an account
// password that is guessed offline in reasonable time (shared/account.js).
//
// Letters that read like a word are guessed as one, whatever the language: a
// city, a club, a name, with a year and an exclamation mark behind it, is what
// people choose and what is tried first. Until 0.38.3 only the 2048 words of
// the list counted as words, and "Liverpool2026!" passed for fourteen random
// characters. No dictionary is needed to tell: LETTERS says how likely a letter
// follows another in the eight languages the hub speaks.
import { wordlist } from './wordlist.mjs';

const WORDS = new Set(wordlist);
// the most used passwords (lists of leaked passwords agree on these): any of them, or one with digits added, is guessed at once
const COMMON = new Set(
  'password passw0rd p@ssw0rd 123456 12345678 123456789 1234567890 qwerty qwertz azerty 111111 000000 abc123 letmein welcome monkey dragon iloveyou admin login master sunshine princess football baseball shadow superman trustno1 hello freedom whatever starwars secret passwort motdepasse contraseña changeme default root toor test guest qwerty123 1q2w3e4r zaq12wsx asdfgh asdfghjkl'.split(
    ' ',
  ),
);
/** -log2 of how likely the second letter comes after the first, in thirds of a bit, one digit (base 36) for each pair from aa to zz. */
const LETTERS =
  'hhcbvlfqgikbd9jen9abfflshi9hsr6zpuarz7ssazz9hjdttzgz9zfy9zz7bnfeyv7zyepefzzzpf8tsk4zoz8sulxm8pzhjmgqqzjg' +
  'hlfffkfmemkbe7pju79dhinjmjbssnbbot5nzgwj9oz8peczzzmsaouj5zgiazzesdauzbiibzzzov7wuu5zwz8zzfnlazzdobczpzoy' +
  'clag9feqwiief8dlreaalfupzj8szf4flzhzmxleanzxfqcltzzk8qlk6zrzazkczi7zzfebdzlzsq7mmf6nln8zkbqoaspthedlwzkz' +
  '7evt5uzz9zumgk8bzzllfzzzky9tea9mdmavgjqfarspe8fhyvkmjjhcihiuhmlfc8gdp99cahesnm7vrr9vrhbzodzm8cz9ifcztzmz' +
  'zzzzzzzzzzzozzzzzezz0zzzzz8mid6qjqazjkjjarvidcfglzgecsdt7tugazlhnoccosa7dtjzlh8xly6src9zmltq9mzagfdygzin' +
  'ddghahiudjpfe7hezaabpjmntm9uzz3zzz8zzzzz7uzfzzmwzzvz7zll8tyd7zmtzd8izicqkzzzdy9wdwfwwi8wwwjwj7www5iwwwiw' +
  'fickddjzxjoebf7czm6ctzezzq7rkg5zkz9ztsjdcozqsldzgzai';
// bits a letter at most, on average, for a run of letters to read like a word: random ones take seven, and a run of twelve
// falls under the bound one time in a hundred
const LIKELY = 4.75;
const LIKELY_SHORT = 5.3; // up to eight letters, where a name or a brand is odd more often
const WORD_LETTER = 2; // bits a letter of a word takes: a word of nine letters is one of some 200 000
const LOOKS = { '@': 'a', 4: 'a', 3: 'e', 1: 'i', '!': 'i', 0: 'o', 5: 's', $: 's', 7: 't' }; // what stands for a letter inside a word
const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm', 'qwertzuiop', 'yxcvbnm', 'azertyuiop', 'wxcvbn', '1234567890'];

/** The size of the alphabet the characters come from. */
function alphabet(pw) {
  let n = 0;
  if (/[a-z]/.test(pw)) n += 26;
  if (/[A-Z]/.test(pw)) n += 26;
  if (/[0-9]/.test(pw)) n += 10;
  if (/[^a-zA-Z0-9]/.test(pw)) n += /[^\x20-\x7e]/.test(pw) ? 100 : 33;
  return n || 1;
}

/** The length that counts: runs, sequences and keyboard rows of three or more count as one character each. */
function effectiveLength(pw) {
  const s = pw.toLowerCase();
  let n = 0;
  let i = 0;
  while (i < s.length) {
    let j = i + 1;
    const step = s.charCodeAt(i + 1) - s.charCodeAt(i);
    if (Math.abs(step) <= 1) while (j < s.length && s.charCodeAt(j) - s.charCodeAt(j - 1) === step) j++;
    let k = i + 1;
    for (const row of ROWS) {
      const at = row.indexOf(s[i]);
      if (at < 0) continue;
      let m = i + 1;
      while (m < s.length && row[at + (m - i)] === s[m]) m++;
      k = Math.max(k, m);
    }
    const end = Math.max(j, k);
    n += 1; // a pattern of three or more is guessed as one piece
    i = end - i >= 3 ? end : i + 1;
  }
  return n;
}

/** Does a run of letters read like a word (or several)? */
function readsLikeAWord(letters) {
  if (letters.length < 4) return false;
  let bits = 0;
  for (let i = 1; i < letters.length; i++) bits += Number.parseInt(LETTERS[(letters.charCodeAt(i - 1) - 97) * 26 + letters.charCodeAt(i) - 97], 36) / 3;
  return bits / (letters.length - 1) <= (letters.length > 8 ? LIKELY : LIKELY_SHORT);
}

const isWord = (low) => WORDS.has(low) || COMMON.has(low) || readsLikeAWord(low);

/** Letters, digits, the rest; words written together with capitals (MyPassword) one by one, where that finds any. */
const piecesOf = (pw) =>
  (pw.match(/[a-z]+|\d+|[^a-z\d]+/gi) || []).flatMap((run) => {
    const humps = run.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])/g) || [];
    return humps.length > 1 && humps.join('') === run && humps.some((h) => h.length > 4 && isWord(h.toLowerCase())) ? humps : [run];
  });

/** Bits a password takes when it is guessed piece by piece: words, years and numbers, what is between them; a piece that comes again takes one. */
function byPieces(pw) {
  let bits = 0;
  const had = new Set();
  for (const piece of piecesOf(pw)) {
    const low = piece.toLowerCase();
    const full = effectiveLength(piece) * Math.log2(alphabet(piece));
    if (had.has(low) && (low.length > 2 || /[^a-z\d]/.test(low))) bits += 1;
    else if (/^[a-z]/.test(low)) {
      const plain = piece === low || piece === piece.toUpperCase() || piece === piece[0].toUpperCase() + low.slice(1); // (capitals here and there: no word as people write it)
      if (WORDS.has(low)) bits += Math.min(full, plain ? 11 : 13);
      else if (COMMON.has(low)) bits += Math.min(full, 6);
      else if (plain && readsLikeAWord(low)) bits += Math.min(full, Math.max(10, WORD_LETTER * low.length));
      else bits += full;
    } else if (/^(19|20)\d\d$/.test(piece)) bits += 6;
    else bits += full;
    had.add(low);
  }
  return bits;
}

/** The same with what stands for a letter inside a word read as that letter: it costs whoever guesses a bit each. */
function byLooks(pw) {
  let bits = 0;
  const plain = pw.replace(/(?<=[a-z][^a-z]?)[@4310!5$7](?=[^a-z]?[a-z])/gi, (c) => {
    bits += 1;
    return LOOKS[c];
  });
  return bits ? bits + byPieces(plain) : Number.POSITIVE_INFINITY;
}

/**
 * Bits of guessing a password takes, and a level: 0 very weak, 1 weak, 2 fair, 3 strong, 4 very strong.
 * @param {string} pw
 */
export function strength(pw) {
  const s = String(pw || '').slice(0, 1000);
  if (!s) return { bits: 0, level: 0 };
  if (COMMON.has(s.toLowerCase()) || COMMON.has(s.toLowerCase().replace(/[\d!.]+$/, ''))) return { bits: 4, level: 0 };
  const letters = s.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); // without accents
  const bits = Math.round(Math.min(effectiveLength(s) * Math.log2(alphabet(s)), byPieces(letters), byLooks(letters)));
  const level = bits < 28 ? 0 : bits < 36 ? 1 : bits < 60 ? 2 : bits < 80 ? 3 : 4;
  return { bits, level };
}
