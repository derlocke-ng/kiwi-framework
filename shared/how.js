// "How it works", in pieces. Each topic is one short text about one piece of
// the technology (how.<topic> in shared/locales), so an app lists exactly
// what it is built from and adds lines of its own: any i18n key with a dot
// ('loadout.how.boards'). An app never repeats the framework's texts, and
// when the code behind a topic changes, its one text changes with it.
//
// HOW holds a starting list for every kind of app, named like the
// framework's apps. An app's own list wins; a distribution can set the hub's
// (DISTRIBUTION.how).
//
//   settingsView({ …, how: howLines(['loadout.how.boards', 'linkKeys', 'offline']) })   // plain pages
//   <HowItWorks items={HOW.feed} />                                                       // React (ui/widgets)
import { t } from './i18n.js';

/** Every topic. A new one comes with the code it describes, in every language. */
export const HOW_TOPICS = [
  'encrypted', // private data is encrypted on the device (every app)
  'account', // the account event: key under password (account.js)
  'settings', // settings, people and blocks sealed to the own key (settings.js, people.js, moderation.js)
  'relays', // signed events on relays the person chooses; devices heal relays (relays.js, sync.js)
  'offline', // the outbox (store.js, sync.js)
  'media', // photos on Blossom servers (blossom.js)
  'backup', // the backup file (backup.js)
  'linkKeys', // keys in the #fragment of a link (Loadout boards, rooms)
  'direct', // rooms: WebRTC between browsers, relayed when needed (p2p.js)
  'signed', // public signed posts
  'pow', // proof of work on posts (pow.js)
  'expiry', // posts that expire (NIP-40)
  'friends', // mutual friends, gift-wrapped requests and shares (people.js)
  'blocks', // private block list, public reports (moderation.js)
  'privateMessages', // NIP-17 messages (the chat)
  'standing', // whose likes and reports count, on a hub with a rule for it (standing.js)
  'spaces', // a mount serves one space: posts name it, a space's relays carry only its posts (spaces.js)
  'audiences', // posts sealed for friends, a circle or only me; keys handed out and rotated (audiences.js)
  'caldav', // the calendar on a CalDAV server, the login in the account, reminders while a page is open (caldav.js)
  'vault', // secrets sealed with a passphrase of their own, in the account's settings (vault.js)
  'quantum', // the second secret and the hybrid envelope in sealed notes (account.js, pq.js)
];

/** Starting lists for each kind of app. */
export const HOW = {
  hub: ['encrypted', 'account', 'settings', 'quantum', 'relays', 'offline', 'media', 'backup'],
  boards: ['linkKeys', 'offline', 'relays', 'backup'], // shared lists and notes
  notices: ['signed', 'pow', 'expiry', 'blocks', 'spaces', 'standing'], // a public noticeboard
  feed: ['audiences', 'spaces', 'standing', 'media', 'friends', 'blocks', 'offline'],
  market: ['spaces', 'standing', 'audiences', 'media', 'expiry', 'blocks'],
  chat: ['privateMessages', 'quantum', 'friends', 'blocks', 'media', 'offline'],
  blog: ['signed', 'media', 'offline'],
  rooms: ['direct', 'linkKeys'], // live rooms: file drops, games
  calendar: ['caldav', 'settings'], // a calendar on a CalDAV server
  files: ['media', 'linkKeys', 'privateMessages', 'direct'], // a file share: links, to people, direct (Payload)
  authenticator: ['vault', 'settings', 'encrypted'], // two-factor codes from secrets in a vault
  passwords: ['vault', 'encrypted', 'relays', 'offline'], // a password manager on the vault
};

/** The i18n key of an item: a topic ('media') or an app's own key ('db.how.1'). */
export const howKey = (item) => (item.includes('.') ? item : `how.${item}`);

/** The translated lines (they may hold markup) for settingsView({ how }). */
export const howLines = (items) => items.map((item) => t(howKey(item)));
