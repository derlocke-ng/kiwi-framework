// A photo from a media (Blossom) server: fetched from its URL or any of the
// person's servers, checked against its hash, decrypted when it is
// encrypted, and shown from memory. Servers never see who looks at it in
// clear: an encrypted photo is random bytes to them. A photo on a server the
// person does not use (nor the hub) waits for a tap, since asking that server
// tells it the person's address and when they looked (0.35).
//
//   <MediaImage media={item.photo} small alt={item.t} />
import { type ImgHTMLAttributes, useEffect, useState } from 'react';
import { normalizeServer, openMedia } from '../../shared/blossom.js';
import { DISTRIBUTION } from '../../shared/distribution.js';
import { Icon } from '../components';
import { useKiwi, useT } from '../hooks';

/** One file on a server: where it is and the hash that proves it. */
export interface MediaFile {
  url: string;
  sha256: string;
  width?: number;
  height?: number;
}

/** What uploadMedia() returns and an app keeps in its (encrypted) event. `key` only when encrypted. */
export interface Media extends MediaFile {
  size: number;
  mime: string;
  key?: string;
  thumb?: MediaFile;
}

// What a photo's address may say it is. The sender names the type, and the address belongs to this site: opened in a
// tab of its own, an SVG or a page would run its script here with everything the person has.
const PHOTO = /^image\/(jpe?g|png|gif|webp|avif|bmp)$/i;
const KEEP = 60;
const KEEP_BYTES = 64 * 1024 * 1024;
const cache = new Map<string, Promise<Blob>>();
const sizes = new Map<string, number>();

/** The servers a photo loads from by itself: the person's own, and the hub's. */
export function trustedServers(own: string[]): string[] {
  return [...new Set([...own, ...(DISTRIBUTION.media || []).map((s: string) => normalizeServer(s)).filter((s: string | null): s is string => Boolean(s))])];
}

/**
 * The file as a Blob, fetched and decrypted once per page; the last few dozen stay in memory, 64 MB at most.
 * `foreign`: also from a server the person does not use (they tapped).
 */
export function loadMedia(media: Media, servers: string[], small = false, foreign = false): Promise<Blob> {
  const which = small && media.thumb ? media.thumb : media;
  const id = `${which.sha256}:${media.key || ''}`;
  const known = cache.get(id);
  if (known) {
    cache.delete(id);
    cache.set(id, known);
    return known;
  }
  const loading = openMedia(media, { servers, small, foreign }).then(
    (bytes: Uint8Array) => new Blob([bytes as BlobPart], { type: PHOTO.test(media.mime) ? media.mime : 'application/octet-stream' }),
  );
  loading.then(
    (blob) => {
      sizes.set(id, blob.size);
      let total = [...sizes.values()].reduce((a, b) => a + b, 0);
      for (const key of [...cache.keys()]) {
        if (total <= KEEP_BYTES) break;
        if (key === id) continue;
        total -= sizes.get(key) || 0;
        cache.delete(key);
        sizes.delete(key);
      }
    },
    () => {
      cache.delete(id);
      sizes.delete(id);
    },
  );
  cache.set(id, loading);
  while (cache.size > KEEP) {
    const oldest = cache.keys().next().value as string;
    cache.delete(oldest);
    sizes.delete(oldest);
  }
  return loading;
}

/** Photos the person tapped to load from a server they do not use: every view of the same photo on this page loads. */
const allowedMedia = new Set<string>();
const allowListeners = new Set<() => void>();

/** The person asked for this photo (a tap on it, in a grid or on its placeholder). */
export function allowMedia(media: Media): void {
  if (allowedMedia.has(media.sha256)) return;
  allowedMedia.add(media.sha256);
  for (const fn of allowListeners) fn();
}

export interface MediaImageProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, 'src' | 'width' | 'height'> {
  media: Media;
  /** the thumbnail, when there is one (lists, grids) */
  small?: boolean;
  /** from a friend, or from this person: the writer's servers are asked by themselves */
  trusted?: boolean;
  /** inside a button or a link already (a grid's item, a row): the placeholder is no button of its own, the tap is the parent's */
  nested?: boolean;
  alt: string;
}

export function MediaImage({ media, small = false, alt, className = '', trusted = false, nested = false, ...img }: MediaImageProps) {
  const kiwi = useKiwi();
  const t = useT();
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | false>(false);
  const [foreign, setForeign] = useState<string | null>(null); // the host of a server the person does not use
  const [tapped, setTapped] = useState(() => allowedMedia.has(media.sha256)); // they asked for it, here or in another view of it
  useEffect(() => {
    const look = () => allowedMedia.has(media.sha256) && setTapped(true);
    allowListeners.add(look);
    look();
    return () => {
      allowListeners.delete(look);
    };
  }, [media.sha256]);
  const allowed = trusted || tapped;
  const which = small && media.thumb ? media.thumb : media;
  const aspect = which.width && which.height ? { aspectRatio: `${which.width} / ${which.height}` } : undefined;

  // biome-ignore lint/correctness/useExhaustiveDependencies: the hash and key are the file; the object around them may be new on every render
  useEffect(() => {
    let live = true;
    let url: string | null = null;
    setSrc(null);
    setFailed(false);
    setForeign(null);
    loadMedia(media, trustedServers(kiwi.mediaServers()), small, allowed).then(
      (blob) => {
        if (!live) return;
        url = URL.createObjectURL(blob);
        setSrc(url);
      },
      (err: any) => {
        if (!live) return;
        if (err?.code === 'media.error.foreign') setForeign(String(err.params?.host || ''));
        else setFailed(err?.code === 'media.error.tooBig' ? 'media.error.tooBig' : 'media.error.notFound');
      },
    );
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [which.sha256, media.key, small, allowed]);

  if (foreign !== null && nested) {
    // the parent is the control (a grid's item opens the photo, and asks for it): a label, not a button in a button
    return (
      <span
        className={`wjs-media foreign small ${className}`.trim()}
        data-act="load-media"
        role="img"
        aria-label={`${alt}: ${t('media.foreign', { host: foreign })}`}
        title={t('media.foreign', { host: foreign })}
        style={aspect}
      >
        <Icon name="image" />
        <span className="wjs-media-load">{t('media.loadForeign')}</span>
      </span>
    );
  }
  if (foreign !== null) {
    return (
      <button
        type="button"
        className={`wjs-media foreign${small ? ' small' : ''} ${className}`.trim()}
        data-act="load-media"
        style={aspect}
        title={t('media.foreign', { host: foreign })}
        aria-label={`${alt}: ${t('media.loadForeign')}. ${t('media.foreign', { host: foreign })}`}
        onClick={(e) => {
          e.stopPropagation();
          allowMedia(media);
        }}
      >
        <Icon name="image" />
        {/* a thumbnail has room for the button's word only; the sentence is its title and its name */}
        {small ? null : <span>{t('media.foreign', { host: foreign })}</span>}
        <span className="wjs-media-load">{t('media.loadForeign')}</span>
      </button>
    );
  }
  if (failed) {
    return (
      <span className={`wjs-media failed ${className}`.trim()} role="img" aria-label={alt} style={aspect}>
        <Icon name="image" />
        <span>{t(failed)}</span>
      </span>
    );
  }
  if (!src) return <span className={`wjs-media loading ${className}`.trim()} role="img" aria-label={alt} aria-busy="true" style={aspect} />;
  return <img {...img} className={`wjs-media ${className}`.trim()} src={src} alt={alt} width={which.width} height={which.height} data-sha256={which.sha256} />;
}
