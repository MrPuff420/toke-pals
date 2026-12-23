import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MASTERY_MAX } from '../shared/mastery.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_FILE = path.join(ROOT, 'collection', 'collection.json');

export const ART_DIR = path.join(ROOT, 'docs', 'a');
export const TOTAL_SUPPLY = 420;
export const ASSET_URL_MAX_BYTES = 96;
export const NOTE_MAX_BYTES = 1024;

export function loadCollection() {
  const collection = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  if (collection.total !== TOTAL_SUPPLY || collection.tokens?.length !== TOTAL_SUPPLY) {
    throw new Error(`Collection data must contain ${TOTAL_SUPPLY} tokens. Run: npm run generate`);
  }
  return collection;
}

export class Collection {
  constructor(data = loadCollection()) {
    this.data = data;
    this.byId = new Map(data.tokens.map((token) => [token.id, token]));
    this.artDir = ART_DIR;
  }

  get total() {
    return this.data.total;
  }

  getToken(id) {
    return this.byId.get(Number(id)) || null;
  }

  /** Legacy ARC-3 metadata URL, kept for the old immutable collection. */
  metadataUrl(id, baseUrl) {
    return `${normalizeBase(baseUrl)}/m/${id}.json#arc3`;
  }

  imageUrl(id, baseUrl) {
    return `${normalizeBase(baseUrl)}/a/${id}.png`;
  }

  /** ARC-69 asset URL points straight at the image, with an image fragment. */
  arc69AssetUrl(id, baseUrl) {
    return `${this.imageUrl(id, baseUrl)}#i`;
  }

  assertUrlFits(url) {
    const bytes = Buffer.byteLength(url, 'utf8');
    if (bytes > ASSET_URL_MAX_BYTES) {
      throw new Error(
        `The metadata URL is ${bytes} bytes, but Algorand allows at most ${ASSET_URL_MAX_BYTES}. ` +
          'Set PUBLIC_BASE_URL to a shorter public origin.'
      );
    }
    return url;
  }

  /** Deterministic ARC-3 metadata for one token. The exact JSON bytes are hashed on chain. */
  buildMetadata(id, baseUrl) {
    const token = this.getToken(id);
    if (!token) throw new Error(`Unknown token #${id}`);
    const base = normalizeBase(baseUrl);
    return {
      name: token.name,
      description:
        `${token.description} One of ${this.total} one-of-one Toke Pals, ` +
        'minted one at a time on Algorand.',
      image: `${base}/a/${token.id}.png`,
      image_integrity: token.imageIntegrity,
      image_mimetype: 'image/png',
      background_color: token.backgroundArc3,
      external_url: `${base}/?nug=${token.id}#nug-${token.id}`,
      decimals: 0,
      unitName: this.data.unitName,
      properties: {
        collection: this.data.name,
        edition: token.id,
        supply: this.total,
        stats: token.stats,
        move: token.move,
        attributes: token.attributes,
      },
    };
  }

  /** Legacy ARC-3 metadata, kept for the old immutable collection. */
  metadataForMint(id, baseUrl) {
    const metadata = this.buildMetadata(id, baseUrl);
    const bytes = Buffer.from(JSON.stringify(metadata), 'utf8');
    const hash = crypto.createHash('sha256').update(bytes).digest();
    const url = this.assertUrlFits(this.metadataUrl(id, baseUrl));
    return { metadata, bytes, hash, url };
  }

  /**
   * Compact ARC-69 metadata stored in the asset config note (1,024 byte max).
   * Progress fields start at level 1, 0 XP and no battles. The treasury keeps
   * the manager key so later Sticker Fling or battle results can update them.
   */
  buildArc69Metadata(id, baseUrl, progress = {}) {
    const token = this.getToken(id);
    if (!token) throw new Error(`Unknown token #${id}`);
    const base = normalizeBase(baseUrl);
    const whole = (value, fallback = 0) => {
      const number = Math.floor(Number(value));
      return Number.isFinite(number) && number >= 0 ? number : fallback;
    };
    return {
      standard: 'arc69',
      description: `${token.description} One of ${this.total} one-of-one Toke Pals.`,
      external_url: `${base}/?nug=${token.id}#nug-${token.id}`,
      mime_type: 'image/png',
      properties: {
        collection: this.data.name,
        edition: token.id,
        supply: this.total,
        pal: token.pal,
        strain: token.strain,
        hangout: token.hangout,
        vibe: token.vibe,
        finish: token.finish,
        move: token.move,
        chill: token.stats.chill,
        munchies: token.stats.munchies,
        giggles: token.stats.giggles,
        zoomies: token.stats.zoomies,
        level: Math.min(MASTERY_MAX, Math.max(1, whole(progress.level, 1))),
        xp: whole(progress.xp),
        wins: whole(progress.wins),
        losses: whole(progress.losses),
        streak: whole(progress.streak),
        bestStreak: Math.max(whole(progress.streak), whole(progress.bestStreak)),
      },
    };
  }

  /** ARC-69 pieces for one mint: note bytes, image URL and image SHA-256. */
  arc69ForMint(id, baseUrl, progress = {}) {
    const token = this.getToken(id);
    if (!token) throw new Error(`Unknown token #${id}`);
    const metadata = this.buildArc69Metadata(id, baseUrl, progress);
    const bytes = Buffer.from(JSON.stringify(metadata), 'utf8');
    if (bytes.length > NOTE_MAX_BYTES) {
      throw new Error(
        `ARC-69 metadata for token #${id} is ${bytes.length} bytes, but the note limit is ${NOTE_MAX_BYTES}.`
      );
    }
    const url = this.assertUrlFits(this.arc69AssetUrl(id, baseUrl));
    const imageHash = Buffer.from(token.imageSha256 || '', 'hex');
    if (imageHash.length !== 32) throw new Error(`Token #${id} is missing a valid imageSha256.`);
    return { metadata, bytes, url, imageHash };
  }

  summary() {
    const { tokens, ...rest } = this.data;
    return { ...rest, tokenCount: tokens.length };
  }

  publicTokens() {
    return this.data.tokens.map((token) => {
      // Art URLs carry a short content hash so rebuilt card art is never
      // hidden by a browser cache that still holds the old picture.
      const version = String(token.imageSha256 || '').slice(0, 10);
      const query = version ? `?v=${version}` : '';
      const thumb = `${String(token.id).padStart(3, '0')}.jpg`;
      return {
        id: token.id,
        name: token.name,
        pal: token.pal,
        palSlug: token.palSlug,
        strain: token.strain,
        strainHex: token.strainHex,
        hangout: token.hangout,
        hangoutSlug: token.hangoutSlug,
        hangoutHex: token.hangoutHex,
        vibe: token.vibe,
        vibeSlug: token.vibeSlug,
        holo: token.holo,
        finish: token.finish,
        move: token.move,
        stats: token.stats,
        description: token.description,
        image: `${token.image}${query}`,
        thumb: `/thumbs/${thumb}${query}`,
        attributes: token.attributes,
      };
    });
  }
}

export function normalizeBase(value) {
  if (!value) throw new Error('A public base URL is required to build NFT metadata.');
  return String(value).trim().replace(/\/+$/, '');
}
