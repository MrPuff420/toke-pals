import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BOWL_R, COMBO_CAP, GOLDEN_R, HOLES, LATE_STAGE, LOGICAL_W, MAX_PULL, PAL_R, PAL_SLUGS, PORTAL_R, SEED_R, TRICK,
  arenaFor, fieldScaleFor, flickBudget, flickVelocity, layoutHole, powerForZoomies, seedPointsForMunchies, signatureMoveFor, starsFor,
  stepPal, twistForStrain,
} from './flickPhysics.js';
import { COOLDOWN_HOURS, LEVEL_COOLDOWN_MS, LEVELS_PER_COOLDOWN, STICKER_FLING_LIVES, bonusPctForLevel, holoCooldownMs, levelForXp, restLabel, xpForStage } from './mastery.js';
import { playSound, unlockSound } from './sound.js';

/**
 * Sticker Flick: twelve stages, two in each hangout (Couch Fort, Arcade
 * Alley, Beach Bonfire, Secret Garden, Star Van, Cloud Nine).
 *
 * Stages 1-6 give par + 2 flicks; stages 7-12 give par + 1. Run out and you
 * retry that stage. Restart stage (or a new pick) replays only the current
 * stage and keeps earlier progress.
 * Fun rules:
 *   - Combo: seeds grabbed in one flick are worth more each time (up to x6).
 *   - Tricks: wall banks, bumpers, spinners and warp rings add points.
 *   - Gadgets: boost pads, sticky syrup puddles, spinners, warp rings and a
 *     golden seed (3x) show up in the second stage of each hangout.
 *
 * Pick a card you own. Each card brings:
 *   - its own Zoomies and Munchies stats (flick power, seed points)
 *   - its strain twist (one rule change for each of the 7 strains)
 *   - Home Turf: a bonus when the card's hangout matches the stage
 *   - Gold sticker bonus when you own all 7 strains of that pal in that hangout
 *   - Spotlight x2 score when the card is today's spotlight card
 *   - Signature Move: one active move per stage, tied to the card's pal
 *   - Mastery: cleared stages earn XP; each level adds +5% score (max Lv 20)
 *
 * Clearing all twelve stages ends the run and rests that pal for 12 hours,
 * the same as losing all three lives. Hologram cards rest half as long.
 *
 * Art: /game/pals/<slug>.png (sticker cutouts), /game/hangouts/<slug>.jpg
 * (scenes), /game/seed.png and /game/golden-seed.png (seeds) and
 * /thumbs/<id>.jpg (card thumbnails).
 */

const PAL_H = 100;
const BEST_KEY = 'toke-sticker-flick-best';
const SOUND_KEY = 'toke-sticker-flick-sound';
const REST_KEY = 'toke-sticker-flick-rest';
const RUN_KEY = 'toke-sticker-flick-run';
const SPARK_COLOURS = ['#c6f25a', '#ffd35c', '#ff9ec4', '#fff6e3'];

/** Home Turf: a card played in its own hangout. */
const HOME_POWER = 1.1;
const HOME_SEEDS = 3;
/** Gold sticker: own all 7 strains of one pal in one hangout. */
const GOLD_SEEDS = 2;

/** Signature-move tuning. */
const MOVE_GRAB = 56; // Tail Chase: extra seed grab radius on the next flick
const MOVE_BOWL_PLUS = 26; // Glass Glint: wider bowl for the stage
const MOVE_BOWL_PULL = 130; // Cheese Pull: bowl pull range on the next flick
const MOVE_SCORE = 1.5; // Cocoa Splash: stage score multiplier
const MOVE_COMBO = 8; // Soft Rain: combo cap for the stage
const MOVE_POWER = 1.5; // Flame Flick: next flick power
const MOVE_SUGAR = 2; // Glow Nap: next flick seed multiplier

function freshMoveMods() {
  return {
    nextPower: 1,
    nextSugar: false,
    nextShield: false,
    nextGrip: false,
    nextMagnet: false,
    bowlPlus: 0,
    bowlPull: 0,
    comboCap: COMBO_CAP,
    scoreMul: 1,
    nextLabel: null,
  };
}

function hasNextMove(mm) {
  return (
    mm.nextPower !== 1 || mm.nextSugar || mm.nextShield || mm.nextGrip || mm.nextMagnet || mm.bowlPull > 0
  );
}

function clearNextMove(mm) {
  mm.nextPower = 1;
  mm.nextSugar = false;
  mm.nextShield = false;
  mm.nextGrip = false;
  mm.nextMagnet = false;
  mm.bowlPull = 0;
  mm.nextLabel = null;
}

function readBest() {
  try {
    return Number(localStorage.getItem(BEST_KEY)) || 0;
  } catch {
    return 0;
  }
}

function writeBest(value) {
  try {
    localStorage.setItem(BEST_KEY, String(value));
  } catch {
    /* storage may be unavailable */
  }
}

function readSoundOn() {
  try {
    return localStorage.getItem(SOUND_KEY) !== 'off';
  } catch {
    return true;
  }
}

function writeSoundOn(on) {
  try {
    localStorage.setItem(SOUND_KEY, on ? 'on' : 'off');
  } catch {
    /* storage may be unavailable */
  }
}

function readRest() {
  try {
    const data = JSON.parse(localStorage.getItem(REST_KEY) || '{}');
    if (!data || typeof data !== 'object') return {};
    const now = Date.now();
    const clean = {};
    for (const [key, until] of Object.entries(data)) {
      const ms = Number(until);
      if (Number.isFinite(ms) && ms > now) clean[key] = ms;
    }
    return clean;
  } catch {
    return {};
  }
}

function writeRest(map) {
  try {
    localStorage.setItem(REST_KEY, JSON.stringify(map));
  } catch {
    /* storage may be unavailable */
  }
}

/** Local cache of the active run. The server copy is the source of truth. */
function readSavedRun(scope) {
  try {
    const raw = JSON.parse(localStorage.getItem(`${RUN_KEY}:${scope}`) || 'null');
    if (!raw || raw.version !== 1 || raw.scope !== scope || !raw.state) return null;
    return raw;
  } catch {
    return null;
  }
}

function writeSavedRun(scope, cardId, state) {
  try {
    localStorage.setItem(
      `${RUN_KEY}:${scope}`,
      JSON.stringify({ version: 1, scope, cardId, savedAt: Date.now(), state })
    );
  } catch {
    /* storage may be unavailable */
  }
}

function clearSavedRun(scope, cardId = null) {
  try {
    const key = `${RUN_KEY}:${scope}`;
    if (cardId !== null) {
      const raw = JSON.parse(localStorage.getItem(key) || 'null');
      if (raw && raw.cardId !== cardId) return;
    }
    localStorage.removeItem(key);
  } catch {
    /* storage may be unavailable */
  }
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Could not load ${src}`));
    img.src = src;
  });
}

const rnd = (a, b) => a + Math.random() * (b - a);
const pad = (n) => String(n).padStart(3, '0');

function lerpColour(a, b, t) {
  const u = Math.max(0, Math.min(1, t));
  return `rgb(${Math.round(a[0] + (b[0] - a[0]) * u)}, ${Math.round(a[1] + (b[1] - a[1]) * u)}, ${Math.round(a[2] + (b[2] - a[2]) * u)})`;
}

function powerColour(power) {
  const lime = [198, 242, 90];
  const gold = [255, 211, 92];
  const pink = [255, 95, 162];
  return power < 0.5 ? lerpColour(lime, gold, power * 2) : lerpColour(gold, pink, (power - 0.5) * 2);
}

function drawScene(ctx, img, vw, vh) {
  const scale = Math.max(vw / img.width, vh / img.height);
  const dw = img.width * scale;
  const dh = img.height * scale;
  ctx.drawImage(img, (vw - dw) / 2, (vh - dh) / 2, dw, dh);
}

/** Draw one seed sprite centred at x, y. Uses a drawn seed until the art loads. */
function drawSeed(ctx, img, x, y, r, spin) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(spin);
  if (img) {
    const h = r * 2.9;
    const w = h * (img.width / img.height);
    ctx.drawImage(img, -w / 2, -h / 2, w, h);
  } else {
    ctx.beginPath();
    ctx.ellipse(0, 0, r * 0.8, r * 1.1, 0, 0, Math.PI * 2);
    ctx.fillStyle = '#8a6a4e';
    ctx.fill();
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#180c2e';
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, -r * 0.8);
    ctx.quadraticCurveTo(r * 0.22, 0, 0, r * 0.8);
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = 'rgba(60, 38, 24, 0.75)';
    ctx.stroke();
  }
  ctx.restore();
}

/** Golden seed: worth 3x. Gently bobs and glows. */
function drawGoldenSeed(ctx, img, x, y, t) {
  ctx.save();
  ctx.translate(x, y + Math.sin(t * 3.4) * 3);
  ctx.beginPath();
  ctx.arc(0, 0, GOLDEN_R + 12 + Math.sin(t * 5) * 2, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255, 211, 92, 0.28)';
  ctx.fill();
  ctx.rotate(Math.sin(t * 2) * 0.22);
  if (img) {
    const h = GOLDEN_R * 3.1;
    const w = h * (img.width / img.height);
    ctx.drawImage(img, -w / 2, -h / 2, w, h);
  } else {
    ctx.beginPath();
    ctx.ellipse(0, 0, GOLDEN_R * 0.8, GOLDEN_R * 1.1, 0, 0, Math.PI * 2);
    ctx.fillStyle = '#ffd35c';
    ctx.fill();
    ctx.lineWidth = 5;
    ctx.strokeStyle = '#7a4a00';
    ctx.stroke();
  }
  ctx.restore();
}

function drawBowl(ctx, x, y, r, pulse, inside, seedImgs) {
  ctx.save();
  ctx.translate(x, y);
  ctx.beginPath();
  ctx.arc(0, 0, r + 9 + pulse * 4, 0, Math.PI * 2);
  ctx.setLineDash([10, 10]);
  ctx.lineWidth = 4;
  ctx.strokeStyle = 'rgba(198, 242, 90, 0.75)';
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, Math.PI * 2);
  ctx.fillStyle = '#fff6e3';
  ctx.fill();
  ctx.lineWidth = 7;
  ctx.strokeStyle = '#180c2e';
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(0, 0, r * 0.72, 0, Math.PI * 2);
  ctx.fillStyle = inside || '#4a2f7a';
  ctx.fill();
  ctx.lineWidth = 5;
  ctx.stroke();
  drawSeed(ctx, seedImgs?.seed, -r * 0.3, -r * 0.16, r * 0.19, 0.55);
  drawSeed(ctx, seedImgs?.seed, r * 0.3, -r * 0.1, r * 0.19, -0.6);
  drawSeed(ctx, seedImgs?.seed, 0, r * 0.32, r * 0.19, 0.15);
  ctx.restore();
}

function drawBumper(ctx, x, y, r, fill, stripeColour, spin = 0) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(spin);
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, Math.PI * 2);
  ctx.fillStyle = fill || '#ff7fb2';
  ctx.fill();
  ctx.save();
  ctx.clip();
  ctx.fillStyle = stripeColour || '#ffd35c';
  ctx.fillRect(-r, -r * 0.55, 2 * r, r * 0.28);
  ctx.fillRect(-r, r * 0.27, 2 * r, r * 0.28);
  ctx.restore();
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, Math.PI * 2);
  ctx.lineWidth = 7;
  ctx.strokeStyle = '#180c2e';
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(0, 0, r * 0.26, 0, Math.PI * 2);
  ctx.fillStyle = '#fff6e3';
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(0, 0, r * 0.72, Math.PI * 1.05, Math.PI * 1.45);
  ctx.lineWidth = 5;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.5)';
  ctx.stroke();
  ctx.restore();
}

/** Spinner bumper: rotating stripes and four knobs so it reads as "spin". */
function drawSpinner(ctx, x, y, r, fill, stripeColour, spin) {
  drawBumper(ctx, x, y, r, fill, stripeColour, spin);
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(-spin * 1.6);
  ctx.fillStyle = '#fff6e3';
  ctx.strokeStyle = '#180c2e';
  ctx.lineWidth = 4;
  for (let i = 0; i < 4; i += 1) {
    const a = (Math.PI * i) / 2;
    ctx.beginPath();
    ctx.arc(Math.cos(a) * r * 0.56, Math.sin(a) * r * 0.56, r * 0.13, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}

/** Boost pad: a rectangle of moving chevrons pointing in its push direction. */
function drawBoost(ctx, b, t) {
  ctx.save();
  ctx.translate(b.x, b.y);
  ctx.rotate(b.angle);
  const L = b.halfLen + 12;
  const W = b.w / 2;
  ctx.beginPath();
  ctx.roundRect(-L, -W, L * 2, W * 2, 14);
  ctx.fillStyle = b.used ? 'rgba(94, 234, 255, 0.08)' : 'rgba(94, 234, 255, 0.24)';
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = b.used ? 'rgba(94, 234, 255, 0.35)' : 'rgba(94, 234, 255, 0.95)';
  ctx.setLineDash(b.used ? [] : [12, 9]);
  ctx.lineDashOffset = -t * 46;
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.strokeStyle = b.used ? 'rgba(255, 246, 227, 0.25)' : '#fff6e3';
  ctx.lineWidth = 6;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const slide = b.used ? 0 : (t * 64) % 30;
  for (let i = 0; i < 4; i += 1) {
    const cx = -b.halfLen + 22 + i * 30 + slide * 0.6;
    ctx.beginPath();
    ctx.moveTo(cx - 9, -13);
    ctx.lineTo(cx + 5, 0);
    ctx.lineTo(cx - 9, 13);
    ctx.stroke();
  }
  ctx.restore();
}

/** Sticky syrup puddle: slows and stops the pal. */
function drawSticky(ctx, s, t) {
  ctx.save();
  ctx.translate(s.x, s.y);
  ctx.beginPath();
  ctx.arc(0, 0, s.r, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255, 179, 71, 0.32)';
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.setLineDash([14, 10]);
  ctx.lineDashOffset = t * 12;
  ctx.strokeStyle = 'rgba(255, 211, 92, 0.9)';
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = 'rgba(255, 226, 140, 0.55)';
  for (let i = 0; i < 4; i += 1) {
    const a = i * 1.7 + 0.4;
    const rr = s.r * (0.22 + 0.05 * Math.sin(t * 1.5 + i));
    ctx.beginPath();
    ctx.arc(Math.cos(a) * s.r * 0.45, Math.sin(a) * s.r * 0.45, rr, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/** Warp ring: the two rings of a pair are drawn in different colours. */
function drawPortal(ctx, x, y, colour, t, flip) {
  ctx.save();
  ctx.translate(x, y);
  ctx.beginPath();
  ctx.arc(0, 0, PORTAL_R + 8, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(10, 6, 30, 0.6)';
  ctx.fill();
  ctx.lineWidth = 6;
  ctx.strokeStyle = colour;
  ctx.setLineDash([18, 10]);
  ctx.lineDashOffset = (flip ? 1 : -1) * t * 60;
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.beginPath();
  for (let i = 0; i <= 26; i += 1) {
    const a = (i / 26) * Math.PI * 4 * (flip ? -1 : 1) + t * 3;
    const rr = (i / 26) * (PORTAL_R - 4);
    const px = Math.cos(a) * rr;
    const py = Math.sin(a) * rr;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.lineWidth = 4;
  ctx.strokeStyle = 'rgba(255, 246, 227, 0.9)';
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(0, 0, 5, 0, Math.PI * 2);
  ctx.fillStyle = colour;
  ctx.fill();
  ctx.restore();
}

function drawStar(ctx, r, colour) {
  ctx.beginPath();
  for (let i = 0; i < 8; i += 1) {
    const a = (Math.PI * i) / 4 - Math.PI / 2;
    const rr = i % 2 === 0 ? r : r * 0.38;
    if (i === 0) ctx.moveTo(Math.cos(a) * rr, Math.sin(a) * rr);
    else ctx.lineTo(Math.cos(a) * rr, Math.sin(a) * rr);
  }
  ctx.closePath();
  ctx.fillStyle = colour;
  ctx.fill();
}

/** Floor texture for the current stage, clipped by the caller to the arena. */
function drawFloorPattern(ctx, a, stage, t) {
  const { pattern, patternColour } = stage.theme;
  ctx.save();
  ctx.fillStyle = patternColour;
  ctx.strokeStyle = patternColour;
  if (pattern === 'grid') {
    // Arcade Alley: neon floor tiles.
    ctx.lineWidth = 2;
    for (let xx = a.x + 46; xx < a.x + a.w - 8; xx += 58) {
      ctx.beginPath();
      ctx.moveTo(xx, a.y);
      ctx.lineTo(xx, a.y + a.h);
      ctx.stroke();
    }
    for (let yy = a.y + 46; yy < a.y + a.h - 8; yy += 58) {
      ctx.beginPath();
      ctx.moveTo(a.x, yy);
      ctx.lineTo(a.x + a.w, yy);
      ctx.stroke();
    }
  } else if (pattern === 'waves') {
    // Beach Bonfire: rows of sand ripples.
    ctx.lineWidth = 5;
    ctx.lineCap = 'round';
    let row = 0;
    for (let yy = a.y + 34; yy < a.y + a.h - 6; yy += 52, row += 1) {
      const off = row % 2 === 0 ? 0 : 46;
      for (let xx = a.x + 14 + off; xx < a.x + a.w - 92; xx += 92) {
        ctx.beginPath();
        ctx.moveTo(xx, yy);
        ctx.quadraticCurveTo(xx + 23, yy - 13, xx + 46, yy);
        ctx.quadraticCurveTo(xx + 69, yy + 13, xx + 92, yy);
        ctx.stroke();
      }
    }
  } else if (pattern === 'fireflies') {
    // Secret Garden: soft pulsing glows on the grass.
    let row = 0;
    for (let yy = a.y + 38; yy < a.y + a.h - 10; yy += 58, row += 1) {
      let col = 0;
      for (let xx = a.x + 34; xx < a.x + a.w - 10; xx += 68, col += 1) {
        const jx = xx + Math.sin(col * 12.9 + row * 4.7) * 16;
        const jy = yy + Math.cos(col * 7.3 + row * 9.1) * 14;
        const pulse = 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(t * 1.8 + col * 1.7 + row * 2.3));
        ctx.globalAlpha = 0.22 * pulse;
        ctx.beginPath();
        ctx.arc(jx, jy, 9, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 0.8 * pulse;
        ctx.beginPath();
        ctx.arc(jx, jy, 2.8, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  } else if (pattern === 'stars') {
    // Star Van: twinkling night-sky stars.
    let row = 0;
    for (let yy = a.y + 40; yy < a.y + a.h - 10; yy += 62, row += 1) {
      let col = 0;
      for (let xx = a.x + 36; xx < a.x + a.w - 10; xx += 74, col += 1) {
        const jx = xx + Math.sin(col * 9.7 + row * 3.1) * 20;
        const jy = yy + Math.cos(col * 5.9 + row * 8.3) * 16;
        const r = 3 + 2.5 * (0.5 + 0.5 * Math.sin(col * 3.3 + row * 1.9));
        ctx.globalAlpha = 0.55 + 0.45 * Math.sin(t * 2.1 + col * 1.3 + row * 2.1);
        ctx.beginPath();
        ctx.moveTo(jx, jy - r * 2.4);
        ctx.lineTo(jx + r * 0.6, jy - r * 0.6);
        ctx.lineTo(jx + r * 2.4, jy);
        ctx.lineTo(jx + r * 0.6, jy + r * 0.6);
        ctx.lineTo(jx, jy + r * 2.4);
        ctx.lineTo(jx - r * 0.6, jy + r * 0.6);
        ctx.lineTo(jx - r * 2.4, jy);
        ctx.lineTo(jx - r * 0.6, jy - r * 0.6);
        ctx.closePath();
        ctx.fill();
      }
    }
  } else if (pattern === 'clouds') {
    // Cloud Nine: puffs drifting across the sky.
    let row = 0;
    for (let yy = a.y + 46; yy < a.y + a.h - 12; yy += 74, row += 1) {
      let col = 0;
      for (let xx = a.x + 50 + (row % 2 ? 42 : 0); xx < a.x + a.w - 24; xx += 112, col += 1) {
        const jx = xx + Math.sin(col * 4.1 + row * 7.3) * 12 + Math.sin(t * 0.5 + col) * 6;
        const jy = yy + Math.cos(col * 6.7 + row * 2.9) * 8;
        ctx.beginPath();
        ctx.arc(jx - 16, jy + 4, 12, 0, Math.PI * 2);
        ctx.arc(jx + 16, jy + 4, 12, 0, Math.PI * 2);
        ctx.arc(jx, jy - 6, 16, 0, Math.PI * 2);
        ctx.arc(jx, jy + 6, 12, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  } else {
    // Couch Fort: soft polka dots.
    for (let yy = a.y + 26; yy < a.y + a.h - 8; yy += 46) {
      for (let xx = a.x + 26; xx < a.x + a.w - 8; xx += 46) {
        ctx.beginPath();
        ctx.arc(xx, yy, 3.2, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
  ctx.restore();
}

function drawParticle(ctx, q, t) {
  const a = Math.max(0, q.life / q.max);
  ctx.save();
  if (q.kind === 'text') {
    ctx.globalAlpha = Math.min(1, a * 1.5);
    ctx.font = `700 ${q.size || 24}px Silkscreen, "Courier New", monospace`;
    ctx.textAlign = 'center';
    ctx.lineWidth = 6;
    ctx.strokeStyle = '#180c2e';
    ctx.strokeText(q.text, q.x, q.y);
    ctx.fillStyle = q.colour || '#fff6e3';
    ctx.fillText(q.text, q.x, q.y);
  } else if (q.kind === 'ring') {
    ctx.globalAlpha = a;
    ctx.beginPath();
    ctx.arc(q.x, q.y, q.r0 + (q.r1 - q.r0) * (1 - a), 0, Math.PI * 2);
    ctx.lineWidth = 5;
    ctx.strokeStyle = q.colour;
    ctx.stroke();
  } else if (q.kind === 'star') {
    ctx.globalAlpha = Math.min(1, a * 1.5);
    ctx.translate(q.x, q.y);
    ctx.rotate(t * 2 + (q.spin || 0));
    drawStar(ctx, q.r, q.colour);
  } else {
    ctx.globalAlpha = Math.min(1, a * 1.5);
    ctx.fillStyle = q.colour;
    ctx.beginPath();
    ctx.arc(q.x, q.y, q.r * (0.5 + a * 0.5), 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/** Gadget labels for the current stage, shown as chips above the board. */
function stageGadgets(stage) {
  const chips = [];
  if (stage.boosts?.length) chips.push({ label: 'Boost pad', cls: 'is-boost' });
  if (stage.sticky?.length) chips.push({ label: 'Sticky syrup', cls: 'is-syrup' });
  if (stage.portals?.length) chips.push({ label: 'Warp rings', cls: 'is-warp' });
  if (stage.bumpers.some((b) => b[3] === 'spin')) chips.push({ label: 'Spinners', cls: 'is-spin' });
  if (stage.bumpers.some((b) => b[3] !== 'spin')) chips.push({ label: 'Bumpers', cls: 'is-bump' });
  if (stage.golden) chips.push({ label: 'Golden seed ×3', cls: 'is-gold' });
  return chips;
}

/**
 * Cards in the player's box. A card is "gold" when all 7 strains of that
 * pal in that hangout are owned (the 7-card gold sticker set).
 */
function buildOwned(tokens, ownedIds, mastery) {
  const wanted = new Set(ownedIds || []);
  const list = (tokens || []).filter((t) => wanted.has(t.id));
  const counts = new Map();
  for (const t of list) {
    const key = `${t.palSlug}|${t.hangoutSlug}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return list.map((token) => ({
    id: token.id,
    token,
    gold: (counts.get(`${token.palSlug}|${token.hangoutSlug}`) || 0) >= 7,
    move: signatureMoveFor(token.palSlug),
    mastery: levelForXp(mastery?.[token.id] || 0),
  }));
}

export default function StickerFlick({
  tokens,
  ownedIds = [],
  spotlightId = null,
  mastery = {},
  progress = {},
  onCardXp = null,
  onRunSave = null,
  onRunLost = null,
  onSeedsEarned = null,
  playRequest = null,
  onAdopt = null,
  active = true,
  runScope = 'local',
}) {
  const boardRef = useRef(null);
  const canvasRef = useRef(null);
  const gameRef = useRef(null);
  const runScopeRef = useRef(runScope);
  runScopeRef.current = runScope;
  const onXpRef = useRef(onCardXp);
  onXpRef.current = onCardXp;
  const onRunSaveRef = useRef(onRunSave);
  onRunSaveRef.current = onRunSave;
  const progressRef = useRef(progress);
  progressRef.current = progress;
  const onSeedsRef = useRef(onSeedsEarned);
  onSeedsRef.current = onSeedsEarned;
  const [localRest, setLocalRest] = useState(readRest);
  const [saveWarning, setSaveWarning] = useState(null);
  const retrySaveRef = useRef(null);
  const onRunLostRef = useRef(onRunLost);
  onRunLostRef.current = (info) => {
    if (!info || info.kind !== 'card' || !info.id) return null;
    const key = `card-${info.id}`;
    const now = Date.now();
    const endedAt = Number(info.endedAt);
    const finish = Number.isFinite(endedAt) && endedAt > 0 ? endedAt : now;
    const until = finish + holoCooldownMs(LEVEL_COOLDOWN_MS, info.holo);
    setLocalRest((prev) => {
      const next = { ...prev };
      for (const [name, value] of Object.entries(next)) {
        if (!Number.isFinite(Number(value)) || Number(value) <= now) delete next[name];
      }
      if ((Number(next[key]) || 0) >= until) return next;
      next[key] = until;
      writeRest(next);
      return next;
    });
    setClock(now);
    return onRunLost?.(info.id);
  };
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    const isCooling = (at) =>
      Object.values(progress || {}).some(
        (entry) =>
          (entry?.cooldownUntil && Date.parse(entry.cooldownUntil) > at) ||
          (entry?.runCooldownUntil && Date.parse(entry.runCooldownUntil) > at)
      ) || Object.values(localRest || {}).some((until) => Number(until) > at);
    if (!isCooling(Date.now())) return undefined;
    setClock(Date.now());
    const timer = setInterval(() => {
      const at = Date.now();
      setClock(at);
      if (!isCooling(at)) clearInterval(timer);
    }, 10000);
    return () => clearInterval(timer);
  }, [progress, localRest]);
  const ownedBase = useMemo(() => buildOwned(tokens, ownedIds, mastery), [tokens, ownedIds, mastery]);
  const owned = useMemo(() => ownedBase.map((card) => {
    const entry = progress?.[card.id];
    const candidates = [];
    const levelUntil = entry?.cooldownUntil ? Date.parse(entry.cooldownUntil) : NaN;
    if (Number.isFinite(levelUntil) && levelUntil > clock) candidates.push({ until: levelUntil, reason: 'levels' });
    const serverRunUntil = entry?.runCooldownUntil ? Date.parse(entry.runCooldownUntil) : NaN;
    if (Number.isFinite(serverRunUntil) && serverRunUntil > clock) candidates.push({ until: serverRunUntil, reason: 'run' });
    const localUntil = Number(localRest?.[`card-${card.id}`]) || 0;
    if (localUntil > clock) candidates.push({ until: localUntil, reason: 'run' });
    if (!candidates.length) return { ...card, cooldown: null };
    const active = candidates.reduce((best, item) => (item.until > best.until ? item : best));
    return {
      ...card,
      cooldown: {
        until: active.until,
        remainingMs: active.until - clock,
        reason: active.reason,
        levelsGained: Math.max(0, Math.floor(Number(entry?.levelsGained) || 0)),
        levelsPerCooldown: Math.max(1, Math.floor(Number(entry?.levelsPerCooldown) || LEVELS_PER_COOLDOWN)),
      },
    };
  }), [ownedBase, progress, clock, localRest]);
  const [pickId, setPickId] = useState(null);
  useEffect(() => {
    if (!owned.length) {
      if (pickId !== null) setPickId(null);
      return;
    }
    if (!pickId || !owned.some((card) => card.id === pickId)) {
      const saved = readSavedRun(runScope);
      const savedCard = saved && owned.find((card) => card.id === saved.cardId && !card.cooldown);
      const runCard = owned.find((card) => !card.cooldown && progress?.[card.id]?.run?.runId);
      setPickId(savedCard ? savedCard.id : runCard ? runCard.id : owned[0].id);
    }
  }, [owned, pickId, progress, runScope]);
  const ownedSel = owned.find((c) => c.id === pickId) || null;
  const isCard = Boolean(ownedSel);
  const sel = ownedSel?.token || null;
  const selName = sel?.pal || 'your pal';
  const twist = ownedSel ? twistForStrain(sel.strain) : null;
  const move = ownedSel?.move || null;
  const spotlightCard = spotlightId ? (tokens || [])[spotlightId - 1] || null : null;
  const spotlightActive = Boolean(isCard && spotlightCard && sel.id === spotlightCard.id);
  const ownedSet = useMemo(() => new Set(ownedIds || []), [ownedIds]);
  const spotlightOwned = Boolean(spotlightCard && ownedSet.has(spotlightCard.id));
  const spotlightCooldown = spotlightCard ? owned.find((card) => card.id === spotlightCard.id)?.cooldown || null : null;

  const activeInfo = useMemo(() => {
    if (!sel || !ownedSel) return null;
    return {
      kind: 'card',
      id: sel.id,
      name: sel.pal,
      slug: sel.palSlug || sel.slug,
      tokenId: sel.id,
      strain: sel.strain || null,
      hangoutSlug: sel.hangoutSlug || null,
      zoomies: sel.stats?.zoomies ?? 5,
      munchies: sel.stats?.munchies ?? 5,
      twist,
      gold: ownedSel.gold,
      spotlight: Boolean(spotlightCard && sel.id === spotlightCard.id),
      move: ownedSel.move,
      masteryXp: ownedSel.mastery.xp,
      masteryLevel: ownedSel.mastery.level,
      masteryMult: ownedSel.mastery.mult,
      cooling: Boolean(ownedSel.cooldown),
      holo: Boolean(sel.holo),
    };
  }, [sel, ownedSel, twist, spotlightCard]);

  const [hud, setHud] = useState(() => ({
          status: 'idle', hole: 0, flicks: 0, score: 0, seeds: 0, stars: 0, totalStars: 0,
      best: readBest(),
      bonus: 0, mult: 1, combo: 0, comboCap: COMBO_CAP,
    lives: STICKER_FLING_LIVES,
    moveUsed: false, moveNext: null, extraFlicks: 0, lastXp: 0, levelUp: 0,
  }));
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [soundOn, setSoundOn] = useState(readSoundOn);
  const [full, setFull] = useState(false);
  const [cardsOpen, setCardsOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const wasActive = useRef(active);

  // Every fresh visit to the Game tab starts in the normal screen view.
  useEffect(() => {
    if (active && !wasActive.current) setFull(false);
    if (!active) {
      setCardsOpen(false);
      setRulesOpen(false);
    }
    wasActive.current = active;
  }, [active]);

  // Stop the page behind the game from scrolling while it fills the screen
  // or while a sheet is open.
  const screenLocked = active && (full || cardsOpen || rulesOpen);
  useEffect(() => {
    if (!screenLocked) return undefined;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [screenLocked]);

  // Escape closes the open sheet.
  useEffect(() => {
    if (!cardsOpen && !rulesOpen) return undefined;
    const onKey = (event) => {
      if (event.key === 'Escape') {
        setCardsOpen(false);
        setRulesOpen(false);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [cardsOpen, rulesOpen]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const board = boardRef.current;
    if (!canvas || !board) return undefined;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      setFailed(true);
      return undefined;
    }

    const viewH0 = 630;
    const g = {
      status: 'idle', hole: 0, flicks: 0, score: 0, seeds: 0, stars: 0, totalStars: 0, best: readBest(),
      lives: STICKER_FLING_LIVES,
      resting: false,
      bonus: 0,
      mult: 1,
      combo: 0,
      comboPop: 0,
      soundOn: readSoundOn(),
      moveUsed: false,
      extraFlicks: 0,
      moveMods: freshMoveMods(),
      stageSeeds: 0,
      lastXp: 0,
      levelUp: 0,
      banner: null,
      holeStart: { score: 0, seeds: 0 },
      trail: [],
      shake: 0,
      viewH: viewH0,
      arena: arenaFor(viewH0),
      layout: layoutHole(0, arenaFor(viewH0)),
      pal: { x: 0, y: 0, vx: 0, vy: 0, tilt: 0, pop: 0 },
      palSlug: 'doobie-dog',
      card: null,
      runId: null,
      dragging: false,
      pointer: null,
      particles: [],
      t: 0,
      fxCooldown: 0,
      dirty: false,
      pals: null,
      scenes: null,
      seedImgs: null,
      ready: false,
      sized: false,
    };
    gameRef.current = g;

    let raf = 0;
    let last = 0;
    let physAcc = 0;
    let inView = true;
    let disposed = false;

    const publish = () => setHud({
      status: g.status, hole: g.hole, flicks: g.flicks, score: g.score,
      seeds: g.seeds, stars: g.stars, totalStars: g.totalStars, best: g.best,
      bonus: g.bonus, mult: g.mult, combo: g.combo, comboCap: g.moveMods.comboCap,
      lives: g.lives,
      moveUsed: g.moveUsed, moveNext: g.moveMods.nextLabel, extraFlicks: g.extraFlicks,
      lastXp: g.lastXp, levelUp: g.levelUp,
    });

    const sfx = (name, arg) => {
      if (g.soundOn) playSound(name, arg);
    };

    function newRunId() {
      try {
        if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
      } catch {
        /* fall through */
      }
      return `run-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }

    function collectRunState() {
      return {
        runId: g.runId || null,
        hole: g.hole, lives: g.lives, status: g.status, flicks: g.flicks,
        score: g.score, seeds: g.seeds, totalStars: g.totalStars,
        stars: g.stars, bonus: g.bonus, mult: g.mult, combo: g.combo,
        moveUsed: g.moveUsed, extraFlicks: g.extraFlicks,
        moveMods: { ...g.moveMods },
        stageSeeds: g.stageSeeds, lastXp: g.lastXp, levelUp: g.levelUp,
        holeStart: { ...g.holeStart },
        pal: { x: g.pal.x, y: g.pal.y, vx: g.pal.vx, vy: g.pal.vy, tilt: g.pal.tilt || 0, pop: g.pal.pop || 0 },
        layout: {
          seeds: g.layout.seeds.map((c) => Boolean(c.taken)),
          golden: Boolean(g.layout.golden?.taken),
          boosts: (g.layout.boosts || []).map((b) => Boolean(b.used)),
          portalCool: g.layout.portalCool || 0,
        },
        viewH: g.viewH,
      };
    }

    const retryJobs = new Map();

    function updateSaveWarning() {
      if (disposed) return;
      if (!retryJobs.size) {
        setSaveWarning(null);
        return;
      }
      const hasEnd = [...retryJobs.values()].some((job) => job.kind === 'end');
      setSaveWarning({
        message: hasEnd
          ? 'Run end not saved to the server. Retrying…'
          : 'Run not saved to the server. Retrying…',
      });
    }

    function clearRetry(key) {
      const job = retryJobs.get(key);
      if (!job) return;
      if (job.timer) clearTimeout(job.timer);
      retryJobs.delete(key);
      updateSaveWarning();
    }

    function startRetryJob(key, kind, payload, delay = 2000) {
      const previous = retryJobs.get(key);
      if (previous?.timer) clearTimeout(previous.timer);
      const job = { kind, payload, delay, timer: 0 };
      job.timer = setTimeout(() => {
        job.timer = 0;
        if (disposed) return;
        const nextDelay = Math.min(15000, Math.round(job.delay * 1.6));
        if (job.kind === 'end') attemptRunEnd(job.payload, key, nextDelay);
        else attemptRunSave(job.payload.cardId, job.payload.state, key, nextDelay);
      }, delay);
      retryJobs.set(key, job);
      updateSaveWarning();
    }

    function retryAllNow() {
      if (disposed) return;
      for (const [key, job] of [...retryJobs.entries()]) {
        if (job.timer) clearTimeout(job.timer);
        job.timer = 0;
        if (job.kind === 'end') attemptRunEnd(job.payload, key, 2000);
        else attemptRunSave(job.payload.cardId, job.payload.state, key, 2000);
      }
    }
    retrySaveRef.current = retryAllNow;

    function attemptRunSave(cardId, state, retryKey = null, retryDelay = 2000) {
      const key = retryKey || `save:${cardId}`;
      if (!retryKey) clearRetry(key);
      const request = onRunSaveRef.current?.(cardId, state);
      if (!request || typeof request.then !== 'function') {
        clearRetry(key);
        return;
      }
      request.then((result) => {
        if (result?.rejected) {
          clearRetry(key);
          if (!result.run) dropRun();
          return;
        }
        if (result?.stale && result.run) {
          if (gameRef.current === g && g.card && g.card.id === cardId && ['playing', 'fail', 'hole'].includes(g.status)) {
            adoptServerRun(result.run, cardId);
          }
        }
        clearRetry(key);
      }).catch(() => {
        if (disposed) return;
        if (!retryKey) {
          if (gameRef.current !== g || !g.card || g.card.id !== cardId) return;
          if (!['playing', 'fail', 'hole'].includes(g.status)) return;
        }
        startRetryJob(key, 'save', { cardId, state }, retryDelay);
      });
    }

    function attemptRunEnd(info, retryKey = null, retryDelay = 2000) {
      const key = retryKey || `end:${info.id}`;
      const request = onRunLostRef.current?.(info);
      if (!request || typeof request.then !== 'function') {
        clearRetry(key);
        return;
      }
      request.then((result) => {
        if (result?.rejected) {
          clearRetry(key);
          return;
        }
        clearRetry(key);
      }).catch(() => {
        if (disposed) return;
        startRetryJob(key, 'end', info, retryDelay);
      });
    }

    function queueRunSave(cardId, state) {
      attemptRunSave(cardId, state);
    }

    /** Save the active run locally and on the server. */
    function saveRun() {
      if (!g.card || g.card.kind !== 'card' || !g.card.id) return;
      if (!['playing', 'fail', 'hole'].includes(g.status)) return;
      if (!g.runId) g.runId = newRunId();
      const cardId = g.card.id;
      const state = collectRunState();
      writeSavedRun(runScopeRef.current, cardId, state);
      queueRunSave(cardId, state);
    }

    function clearRun() {
      g.runId = null;
      if (!g.card || g.card.kind !== 'card' || !g.card.id) return;
      clearRetry(`save:${g.card.id}`);
      clearSavedRun(runScopeRef.current, g.card.id);
    }

    /** Drop an unsaved local run when the server refuses it or says the card rests. */
    function dropRun() {
      g.runId = null;
      if (g.card?.kind === 'card' && g.card.id) clearSavedRun(runScopeRef.current, g.card.id);
      if (!['playing', 'fail', 'hole'].includes(g.status)) return;
      g.status = 'idle';
      g.hole = 0;
      g.lives = STICKER_FLING_LIVES;
      g.flicks = 0;
      g.score = 0;
      g.seeds = 0;
      g.combo = 0;
      g.pal.vx = 0;
      g.pal.vy = 0;
      g.dragging = false;
      g.pointer = null;
      publish();
    }

    /** Adopt the server's live run when it is stricter or from another session. */
    function adoptServerRun(rawRun, cardId) {
      if (!rawRun || !g.card || g.card.id !== cardId) return false;
      if (!['playing', 'fail', 'hole', 'idle'].includes(g.status)) return false;
      if (!applyRunSnapshot(rawRun)) return false;
      if (!g.runId) g.runId = newRunId();
      writeSavedRun(runScopeRef.current, cardId, collectRunState());
      return true;
    }

    /** Apply a run snapshot from local storage or the server. */
    function applyRunSnapshot(s) {
      if (!s || typeof s !== 'object') return false;
      const hole = Number(s.hole);
      const lives = Number(s.lives);
      if (
        !Number.isInteger(hole) || hole < 0 || hole >= HOLES.length ||
        !Number.isInteger(lives) || lives < 1 || lives > STICKER_FLING_LIVES ||
        !['playing', 'fail', 'hole'].includes(s.status)
      ) {
        return false;
      }
      g.runId = typeof s.runId === 'string' && s.runId.trim() ? s.runId.trim().slice(0, 80) : null;
      const nums = (value, fallback = 0) =>
        Number.isFinite(Number(value)) ? Math.max(0, Math.round(Number(value))) : fallback;
      g.hole = hole;
      g.lives = lives;
      g.status = s.status;
      g.flicks = nums(s.flicks);
      g.score = nums(s.score);
      g.seeds = nums(s.seeds);
      g.totalStars = nums(s.totalStars);
      g.stars = nums(s.stars);
      g.bonus = nums(s.bonus);
      g.mult = Number(s.mult) > 0 ? Number(s.mult) : 1;
      g.combo = nums(s.combo);
      g.moveUsed = Boolean(s.moveUsed);
      g.extraFlicks = nums(s.extraFlicks);
      g.moveMods = { ...freshMoveMods(), ...(s.moveMods && typeof s.moveMods === 'object' ? s.moveMods : {}) };
      g.stageSeeds = nums(s.stageSeeds);
      g.lastXp = nums(s.lastXp);
      g.levelUp = nums(s.levelUp);
      g.holeStart = { score: nums(s.holeStart?.score), seeds: nums(s.holeStart?.seeds) };
      g.best = readBest();
      g.layout = layoutHole(g.hole, g.arena);
      if (Array.isArray(s.layout?.seeds)) {
        g.layout.seeds.forEach((c, i) => { if (s.layout.seeds[i]) c.taken = true; });
      }
      if (g.layout.golden && s.layout?.golden) g.layout.golden.taken = true;
      if (Array.isArray(s.layout?.boosts)) {
        g.layout.boosts.forEach((b, i) => { if (s.layout.boosts[i]) b.used = true; });
      }
      g.layout.portalCool = Number(s.layout?.portalCool) > 0 ? Number(s.layout.portalCool) : 0;
      const sameView = Number.isFinite(Number(s.viewH)) && Math.abs(Number(s.viewH) - g.viewH) < 1;
      if (sameView && s.pal && Number.isFinite(Number(s.pal.x)) && Number.isFinite(Number(s.pal.y))) {
        g.pal.x = Number(s.pal.x);
        g.pal.y = Number(s.pal.y);
        g.pal.vx = Number(s.pal.vx) || 0;
        g.pal.vy = Number(s.pal.vy) || 0;
        g.pal.tilt = Number(s.pal.tilt) || 0;
        g.pal.pop = Number(s.pal.pop) || 0;
      } else {
        g.pal.x = g.layout.pal.x;
        g.pal.y = g.layout.pal.y;
        g.pal.vx = 0;
        g.pal.vy = 0;
        g.pal.tilt = 0;
        g.pal.pop = 0;
      }
      g.dragging = false;
      g.pointer = null;
      g.particles = [];
      g.trail = [];
      g.comboPop = 0;
      g.shake = 0;
      g.fxCooldown = 0;
      g.banner = null;
      g.dirty = false;
      physAcc = 0;
      publish();
      return true;
    }

    /** Resume a saved run for the picked card. The server run wins when present. */
    function restoreRun() {
      if (!g.card || g.card.kind !== 'card' || !g.card.id || g.resting || g.status !== 'idle') return false;
      const saved = readSavedRun(runScopeRef.current);
      const savedCard = saved && saved.cardId === g.card.id ? saved : null;
      const entryRun = progressRef.current?.[g.card.id]?.run;
      const server = entryRun && typeof entryRun === 'object' && entryRun.runId ? entryRun : null;
      let chosen = null;
      let fromServer = false;
      if (server) {
        if (savedCard?.state && savedCard.state.runId === server.runId) {
          const local = savedCard.state;
          const localHole = Number(local.hole);
          const localLives = Number(local.lives);
          // Keep local detail only when it is not easier than the server state.
          if (
            Number.isInteger(localHole) &&
            Number.isInteger(localLives) &&
            localLives <= Number(server.lives) &&
            localHole >= Number(server.hole)
          ) {
            chosen = local;
          } else {
            chosen = server;
            fromServer = true;
          }
        } else {
          chosen = server;
          fromServer = true;
        }
      } else if (savedCard?.state) {
        chosen = savedCard.state;
      }
      if (!chosen) return false;
      if (!applyRunSnapshot(chosen)) {
        if (!fromServer) clearRun();
        return false;
      }
      if (!g.runId) g.runId = newRunId();
      const state = collectRunState();
      writeSavedRun(runScopeRef.current, g.card.id, state);
      if (!fromServer) queueRunSave(g.card.id, state);
      return true;
    }

    g.syncServerRun = () => {
      if (!g.card || g.card.kind !== 'card' || !g.card.id) return;
      const entryRun = progressRef.current?.[g.card.id]?.run;
      if (!entryRun || !entryRun.runId) return;
      if (g.status === 'idle') {
        if (!g.resting) restoreRun();
        return;
      }
      if (!['playing', 'fail', 'hole'].includes(g.status)) return;
      const serverLives = Number(entryRun.lives);
      const serverHole = Number(entryRun.hole);
      if (
        entryRun.runId !== g.runId ||
        (Number.isInteger(serverLives) && serverLives < g.lives) ||
        (Number.isInteger(serverHole) && serverHole > g.hole)
      ) {
        adoptServerRun(entryRun, g.card.id);
      }
    };

    // Current card + stage rules, read when a flick or a score happens.
    const stageNow = () => HOLES[Math.max(0, Math.min(g.hole, HOLES.length - 1))];
    const budgetNow = () => flickBudget(stageNow()) + g.extraFlicks;
    const isHome = () => Boolean(g.card && g.card.hangoutSlug === stageNow().slug);
    const scoreMul = () =>
      (g.card?.spotlight ? 2 : 1) *
      (g.card?.masteryMult || 1) *
      (g.moveMods.scoreMul || 1);

    /** Add Mastery XP to the selected card and report it up to the app. */
    const awardXp = (amount) => {
      if (!g.card || !g.card.id || g.card.cooling || amount <= 0) return;
      const before = levelForXp(g.card.masteryXp || 0);
      g.card.masteryXp = before.xp + amount;
      const after = levelForXp(g.card.masteryXp);
      g.card.masteryLevel = after.level;
      g.card.masteryMult = after.mult;
      g.lastXp += amount;
      if (after.level > before.level) {
        g.levelUp = after.level;
        sfx('levelup');
      }
      onXpRef.current?.(g.card.id, amount);
    };
    // Full flick power: Zoomies, the strain's power twist (Red Dragon) and Home Turf.
    const powerNow = () =>
      g.card
        ? powerForZoomies(g.card.zoomies) * (g.card.twist?.power ?? 1) * (isHome() ? HOME_POWER : 1)
        : 1;
    const seedPointsNow = () =>
      g.card
        ? seedPointsForMunchies(g.card.munchies) +
          (g.card.twist?.seedBonus ?? 0) +
          (isHome() ? HOME_SEEDS : 0) +
          (g.card.gold ? GOLD_SEEDS : 0)
        : 10;

    const setHole = () => {
      g.layout = layoutHole(g.hole, g.arena);
      g.pal.x = g.layout.pal.x;
      g.pal.y = g.layout.pal.y;
      g.pal.vx = 0;
      g.pal.vy = 0;
      g.pal.tilt = 0;
      g.pal.pop = 0;
      g.dragging = false;
      g.pointer = null;
      g.particles = [];
      g.trail = [];
      g.combo = 0;
      g.comboPop = 0;
      g.shake = 0;
      g.fxCooldown = 0;
      physAcc = 0;
    };

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(rect.width * dpr);
      canvas.height = Math.round(rect.height * dpr);
      const nextH = Math.min(2000, Math.max(600, (LOGICAL_W * rect.height) / rect.width));
      // Returning from a hidden tab keeps the same size; do not reset the hole.
      const changed = !g.sized || Math.abs(nextH - g.viewH) > 0.5;
      g.viewH = nextH;
      g.arena = arenaFor(nextH);
      g.sized = true;
      if (changed) setHole();
    };

    const burst = (x, y, count, kind, speed) => {
      for (let i = 0; i < count; i += 1) {
        const a = rnd(0, Math.PI * 2);
        const s = rnd(speed * 0.4, speed);
        g.particles.push({
          kind, x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s,
          r: rnd(3, 6), colour: SPARK_COLOURS[i % 4], life: rnd(0.3, 0.5), max: 0.5,
        });
      }
    };

    /** Trick points (bank, bumper, spinner, warp), scaled by card bonuses. */
    const addTrick = (label, base, x, y) => {
      const pts = Math.round(base * scoreMul());
      g.score += pts;
      g.dirty = true;
      g.particles.push({
        kind: 'text', text: `+${pts} ${label}`, x, y: Math.max(g.arena.y + 26, y - 16),
        vx: 0, vy: -64, life: 0.75, max: 0.75, size: 19, colour: '#5eeaff',
      });
    };

    /** Add one seed to the current flick's combo and return its multiplier. */
    const gainCombo = () => {
      g.combo += 1;
      g.comboPop = 1;
      return Math.min(g.combo, g.moveMods.comboCap || COMBO_CAP);
    };

    /**
     * Start (or restart) the current stage: clear this stage's flicks and
     * results, and remember the score so the stage can be rolled back.
     */
    const enterHole = () => {
      g.holeStart = { score: g.score, seeds: g.seeds };
      g.flicks = 0;
      g.stars = 0;
      g.bonus = 0;
      g.mult = 1;
      g.moveUsed = false;
      g.extraFlicks = 0;
      g.moveMods = freshMoveMods();
      g.stageSeeds = 0;
      g.lastXp = 0;
      g.levelUp = 0;
      g.status = 'playing';
      const stage = stageNow();
      g.banner = {
        text: `STAGE ${g.hole + 1} · ${stage.name.toUpperCase()}`,
        sub: stage.par === 1 ? 'Par 1 flick' : `Par ${stage.par} flicks`,
        life: 1.9,
        max: 1.9,
      };
      setHole();
      saveRun();
    };

    /** Rest the current card after a lost run or a full 12-stage clear. */
    const reportRunEnd = () => {
      clearRun();
      if (!g.card?.id) return;
      attemptRunEnd({
        kind: 'card',
        id: g.card.id,
        slug: g.card.slug,
        holo: Boolean(g.card.holo),
        endedAt: Date.now(),
      });
    };

    const start = () => {
      if (!g.ready || g.resting || !g.card) return;
      g.runId = newRunId();
      g.hole = 0;
      g.score = 0;
      g.seeds = 0;
      g.totalStars = 0;
      g.lives = STICKER_FLING_LIVES;
      g.best = readBest();
      enterHole();
      publish();
    };

    const clearHole = () => {
      g.stars = starsFor(g.flicks, stageNow().par);
      g.totalStars += g.stars;
      const mul = scoreMul();
      g.bonus = Math.round(g.stars * 50 * mul);
      g.mult = mul;
      g.score += g.bonus;
      g.status = 'hole';
      awardXp(xpForStage(g.stars, g.stageSeeds));
      // Seeds from a cleared stage count toward the wallet's lifetime total.
      if (g.stageSeeds > 0) onSeedsRef.current?.(g.stageSeeds);
      g.pal.vx = 0;
      g.pal.vy = 0;
      g.combo = 0;
      g.shake = 0.5;
      const b = g.layout.bowl;
      g.particles.push({
        kind: 'ring', x: b.x, y: b.y, r0: 30, r1: BOWL_R + 60, life: 0.6, max: 0.6, colour: '#c6f25a',
      });
      for (let i = 0; i < 14; i += 1) {
        const a = (Math.PI * 2 * i) / 14;
        const s = rnd(130, 260);
        g.particles.push({
          kind: 'star', x: b.x, y: b.y, vx: Math.cos(a) * s, vy: Math.sin(a) * s,
          r: rnd(7, 13), colour: SPARK_COLOURS[i % 4], life: 0.9, max: 0.9, spin: rnd(0, 6),
        });
      }
      burst(b.x, b.y, 20, 'spark', 280);
      const parNow = stageNow().par;
      if (g.flicks < parNow) {
        g.particles.push({
          kind: 'text', text: 'UNDER PAR!', x: b.x, y: Math.max(g.arena.y + 30, b.y - 46),
          vx: 0, vy: -44, life: 1.1, max: 1.1, size: 28, colour: '#ffd35c',
        });
      } else if (g.flicks === parNow) {
        g.particles.push({
          kind: 'text', text: 'ON PAR!', x: b.x, y: Math.max(g.arena.y + 30, b.y - 46),
          vx: 0, vy: -44, life: 1.1, max: 1.1, size: 26, colour: '#ffd35c',
        });
      }
      sfx('clear');
      publish();
      saveRun();
    };

    /** The flick limit ran out: roll back this try and offer a retry. */
    const failHole = () => {
      g.lives = Math.max(0, g.lives - 1);
      g.status = g.lives > 0 ? 'fail' : 'lost';
      if (g.lives === 0) reportRunEnd();
      g.combo = 0;
      g.pal.vx = 0;
      g.pal.vy = 0;
      g.score = g.holeStart.score;
      g.seeds = g.holeStart.seeds;
      g.bonus = 0;
      g.mult = 1;
      clearNextMove(g.moveMods);
      sfx('fail');
      publish();
    };

    const retryHole = () => {
      if (g.status !== 'fail' || g.resting) return;
      enterHole();
      publish();
    };

    const nextHole = () => {
      if (g.hole + 1 >= HOLES.length) {
        g.status = 'clear';
        g.combo = 0;
        awardXp(100); // full-run bonus
        reportRunEnd(); // a full clear ends the run and starts the rest
        if (g.score > g.best) {
          g.best = g.score;
          writeBest(g.best);
        }
        publish();
        return;
      }
      if (g.resting) {
        g.status = 'rest';
        g.combo = 0;
        publish();
        return;
      }
      g.hole += 1;
      enterHole();
      publish();
    };

    g.action = () => {
      if (g.resting && (g.status === 'idle' || g.status === 'rest' || g.status === 'lost' || g.status === 'clear')) return;
      if (g.status === 'idle' || g.status === 'clear' || g.status === 'lost') start();
      else if (g.status === 'hole') nextHole();
      else if (g.status === 'fail') retryHole();
      else if (g.status === 'rest') {
        g.status = 'idle';
        publish();
      }
    };

    /**
     * Replay the current stage only. Earlier stages stay cleared and keep
     * their score, seeds and stars. Points and stars from this stage are
     * rolled back. Does nothing on the start screen.
     */
    const restartStage = () => {
      if (!g.ready || g.resting || g.status === 'idle' || g.status === 'rest' || g.status === 'lost') return;
      if (g.status === 'hole' || g.status === 'clear') g.totalStars = Math.max(0, g.totalStars - g.stars);
      g.score = g.holeStart.score;
      g.seeds = g.holeStart.seeds;
      g.lives = Math.max(0, g.lives - 1);
      if (g.lives === 0) {
        g.status = 'lost';
        reportRunEnd();
        g.combo = 0;
        g.stars = 0;
        g.bonus = 0;
        g.mult = 1;
        g.moveUsed = false;
        g.pal.vx = 0;
        g.pal.vy = 0;
        g.dragging = false;
        g.pointer = null;
        sfx('fail');
        publish();
        return;
      }
      enterHole();
      publish();
    };

    g.restartStage = restartStage;

    /** Spend the owned card's Signature Move once per stage. */
    g.useMove = () => {
      if (!g.ready || g.status !== 'playing' || g.moveUsed) return false;
      if (g.card?.kind !== 'card' || !g.card.move) return false;
      if (g.dragging || g.pal.vx !== 0 || g.pal.vy !== 0) return false;
      g.moveUsed = true;
      const mm = g.moveMods;
      switch (g.card.slug) {
        case 'budling':
          g.extraFlicks = 1;
          break;
        case 'doobie-dog':
          mm.nextMagnet = true;
          mm.nextLabel = 'next flick grabs more seeds';
          break;
        case 'bong-buddy':
          mm.bowlPlus = MOVE_BOWL_PLUS;
          break;
        case 'gummy-bear':
          mm.nextShield = true;
          mm.nextLabel = 'next flick ignores syrup';
          break;
        case 'pizza-pal':
          mm.bowlPull = MOVE_BOWL_PULL;
          mm.nextLabel = 'bowl pulls on the next flick';
          break;
        case 'shroomie':
          mm.nextSugar = true;
          mm.nextLabel = 'next flick seeds ×2';
          break;
        case 'blunt-buddy':
          mm.nextGrip = true;
          mm.nextLabel = 'next flick keeps speed off walls';
          break;
        case 'munchies-mug':
          mm.scoreMul = MOVE_SCORE;
          break;
        case 'puff-cloud':
          mm.comboCap = MOVE_COMBO;
          break;
        case 'lil-lighter':
          mm.nextPower = MOVE_POWER;
          mm.nextLabel = 'next flick +50% power';
          break;
        default:
          break;
      }
      const p = g.pal;
      g.particles.push({
        kind: 'text', text: `${g.card.move.name}!`, x: p.x, y: Math.max(g.arena.y + 44, p.y - 62),
        vx: 0, vy: -46, life: 1.05, max: 1.05, size: 27, colour: '#ffd35c',
      });
      g.particles.push({ kind: 'ring', x: p.x, y: p.y, r0: 18, r1: 100, life: 0.5, max: 0.5, colour: '#ffd35c' });
      burst(p.x, p.y, 12, 'star', 190);
      g.shake = Math.max(g.shake, 0.3);
      sfx('move');
      publish();
      saveRun();
      return true;
    };

    /** Apply an owned card pick; changing the pick replays the current stage. */
    g.setCard = (info) => {
      if (!info) return;
      const prev = g.card;
      const wasResting = g.resting;
      g.card = info;
      g.palSlug = info.slug;
      g.resting = Boolean(info.cooling);
      const changed = !prev || prev.kind !== info.kind || prev.id !== info.id || prev.slug !== info.slug;
      if (changed) {
        if (g.status === 'idle') {
          // Resume a saved run for this card, or stay on the start screen.
          if (!restoreRun()) clearSavedRun(runScopeRef.current);
        } else if (wasResting || g.status === 'rest' || g.status === 'lost') {
          start();
        } else {
          restartStage();
        }
        publish();
      } else if (g.resting !== wasResting) {
        publish();
      }
    };

    // Pointer API: aim and release are fed logical board coordinates.
    g.pointerDown = (pt) => {
      if (g.status !== 'playing' || g.dragging || g.resting) return false;
      if (g.pal.vx !== 0 || g.pal.vy !== 0) return false;
      g.dragging = true;
      g.pointer = pt;
      return true;
    };
    g.pointerMove = (pt) => {
      if (g.dragging) g.pointer = pt;
    };
    g.pointerUp = (pt) => {
      if (!g.dragging) return;
      if (pt) g.pointer = pt;
      g.dragging = false;
      // powerNow() already includes Zoomies, strain power and Home Turf.
      const power = powerNow() * (g.moveMods.nextPower || 1);
      const vel = g.pointer ? flickVelocity(g.pal, g.pointer, power, null, fieldScaleFor(g.arena)) : null;
      g.pointer = null;
      if (!vel) return;
      // A new flick: combo restarts and boost pads recharge.
      g.combo = 0;
      g.comboPop = 0;
      physAcc = 0;
      for (const b of g.layout.boosts) b.used = false;
      g.pal.vx = vel.vx;
      g.pal.vy = vel.vy;
      g.pal.pop = 1;
      g.flicks += 1;
      g.particles.push({
        kind: 'ring', x: g.pal.x, y: g.pal.y, r0: 20, r1: 62, life: 0.3, max: 0.3, colour: '#fff6e3',
      });
      burst(g.pal.x, g.pal.y, 6, 'spark', 120);
      sfx('flick');
      publish();
      saveRun();
    };
    g.pointerCancel = () => {
      g.dragging = false;
      g.pointer = null;
    };

    /** Physics step size: fixed so every screen plays a shot the same way. */
    const STEP = 1 / 60;

    /** Run one fixed 1/60 s physics step and handle what it reports. */
    const stepPhysics = (h) => {
      const p = g.pal;
      const mm = g.moveMods;
      const events = stepPal(p, g.layout, g.arena, h, g.card.twist, {
        ignoreSticky: mm.nextShield,
        wallBounce: mm.nextGrip ? 1 : null,
        bowlPlus: mm.bowlPlus,
        seedGrab: mm.nextMagnet ? MOVE_GRAB : 0,
        bowlPull: mm.bowlPull,
      });
      for (const c of events.seeds) {
        const mult = gainCombo();
        const pts = Math.round(seedPointsNow() * mult * scoreMul() * (mm.nextSugar ? MOVE_SUGAR : 1));
        g.score += pts;
        g.seeds += 1;
        g.stageSeeds += 1;
        g.dirty = true;
        g.particles.push({
          kind: 'text', text: `+${pts}`, x: c.x + rnd(-8, 8), y: c.y - 14,
          vx: 0, vy: -70, life: 0.7, max: 0.7, size: 24,
        });
        burst(c.x, c.y, 5, 'spark', 130);
        sfx('seed', mult);
      }
      if (events.golden) {
        const mult = gainCombo();
        const pts = Math.round(seedPointsNow() * TRICK.golden * mult * scoreMul() * (mm.nextSugar ? MOVE_SUGAR : 1));
        g.score += pts;
        g.seeds += 1;
        g.stageSeeds += 1;
        g.dirty = true;
        g.shake = Math.max(g.shake, 0.4);
        g.particles.push({
          kind: 'text', text: `+${pts} GOLD!`, x: events.golden.x, y: events.golden.y - 20,
          vx: 0, vy: -62, life: 0.95, max: 0.95, size: 26, colour: '#ffd35c',
        });
        for (let i = 0; i < 10; i += 1) {
          const a = (Math.PI * 2 * i) / 10;
          const s = rnd(120, 220);
          g.particles.push({
            kind: 'star', x: events.golden.x, y: events.golden.y, vx: Math.cos(a) * s, vy: Math.sin(a) * s,
            r: rnd(6, 10), colour: SPARK_COLOURS[i % 4], life: 0.8, max: 0.8, spin: rnd(0, 6),
          });
        }
        sfx('golden');
      }
      for (const b of events.boosts) {
        g.dirty = true;
        g.shake = Math.max(g.shake, 0.25);
        g.particles.push({ kind: 'ring', x: b.x, y: b.y, r0: 18, r1: 86, life: 0.32, max: 0.32, colour: '#5eeaff' });
        g.particles.push({
          kind: 'text', text: 'BOOST!', x: b.x, y: b.y - 28, vx: 0, vy: -70, life: 0.65, max: 0.65, size: 22, colour: '#5eeaff',
        });
        sfx('boost');
      }
      for (const w of events.warps) {
        g.trail = [];
        g.shake = Math.max(g.shake, 0.25);
        addTrick('WARP', TRICK.warp, w.to.x, w.to.y);
        for (const pt of [w.from, w.to]) {
          g.particles.push({ kind: 'ring', x: pt.x, y: pt.y, r0: 12, r1: 74, life: 0.35, max: 0.35, colour: '#ff7fb2' });
        }
        burst(w.to.x, w.to.y, 8, 'star', 180);
        sfx('warp');
      }
      if (events.bounces.length && g.fxCooldown <= 0) {
        const b = events.bounces[0];
        g.fxCooldown = 0.08;
        if (b.kind === 'wall') {
          p.pop = Math.max(p.pop, 0.5);
          addTrick('BANK', TRICK.bank, b.x, b.y);
          g.particles.push({ kind: 'ring', x: b.x, y: b.y, r0: 8, r1: 40, life: 0.3, max: 0.3, colour: '#ffd35c' });
          sfx('wall');
        } else {
          const spin = b.kind === 'spin';
          p.pop = 0.85;
          addTrick(spin ? 'SPIN' : 'BUMP', spin ? TRICK.spinner : TRICK.bumper, b.x, b.y);
          g.particles.push({
            kind: 'ring', x: b.x, y: b.y, r0: 10, r1: spin ? 62 : 46, life: 0.3, max: 0.3,
            colour: spin ? '#ff7fb2' : '#ffd35c',
          });
          g.shake = Math.max(g.shake, spin ? 0.42 : 0.28);
          sfx(spin ? 'spin' : 'bumper');
        }
      }
      if (events.sticky && g.fxCooldown <= 0) {
        g.fxCooldown = 0.3;
        g.particles.push({
          kind: 'text', text: 'SYRUP!', x: p.x, y: p.y - 40, vx: 0, vy: -40, life: 0.55, max: 0.55, size: 18, colour: '#ffd35c',
        });
        sfx('sticky');
      }
      if (events.cleared) {
        g.dirty = false;
        clearNextMove(g.moveMods);
        clearHole();
      } else if (events.stopped) {
        // "Next flick" move effects end when that flick stops.
        if (hasNextMove(g.moveMods)) {
          clearNextMove(g.moveMods);
          g.dirty = true;
        }
        if (g.flicks >= budgetNow()) {
          g.dirty = false;
          failHole();
        } else if (g.dirty) {
          g.dirty = false;
          publish();
        }
        saveRun();
      } else if (g.dirty) {
        g.dirty = false;
        publish();
      }
    };

    const update = (dt) => {
      g.t += dt;
      g.fxCooldown = Math.max(0, g.fxCooldown - dt);
      if (g.banner) {
        g.banner.life -= dt;
        if (g.banner.life <= 0) g.banner = null;
      }
      g.comboPop = Math.max(0, g.comboPop - dt * 3.2);
      g.shake = Math.max(0, g.shake - dt * 2.6);
      const p = g.pal;
      p.pop = Math.max(0, p.pop - dt * 4.5);

      // Fixed steps: collect frame time, then run whole 1/60 s physics steps.
      if (g.status === 'playing' && (p.vx !== 0 || p.vy !== 0)) {
        physAcc = Math.min(0.12, physAcc + dt);
        while (physAcc >= STEP && g.status === 'playing' && (p.vx !== 0 || p.vy !== 0)) {
          physAcc -= STEP;
          stepPhysics(STEP);
        }
      }

      const moving = g.status === 'playing' && (p.vx !== 0 || p.vy !== 0);
      if (moving) {
        g.trail.push({ x: p.x, y: p.y, life: 0.32 });
        if (g.trail.length > 26) g.trail.shift();
      }
      for (const q of g.trail) q.life -= dt;
      if (g.trail.length) g.trail = g.trail.filter((q) => q.life > 0);

      for (const q of g.particles) {
        q.life -= dt;
        if (q.vx !== undefined) {
          q.x += q.vx * dt;
          q.y += q.vy * dt;
          q.vx *= 1 - dt * 2.2;
          q.vy *= 1 - dt * 2.2;
        }
      }
      if (g.particles.length) g.particles = g.particles.filter((q) => q.life > 0);

      const targetTilt = moving ? Math.max(-0.3, Math.min(0.3, p.vx * 0.00033)) : 0;
      p.tilt += (targetTilt - p.tilt) * Math.min(1, dt * 10);
    };

    const draw = () => {
      const vw = LOGICAL_W;
      const vh = g.viewH;
      ctx.setTransform(canvas.width / vw, 0, 0, canvas.height / vh, 0, 0);
      ctx.fillStyle = '#120a2a';
      ctx.fillRect(0, 0, vw, vh);
      if (g.shake > 0) {
        ctx.translate(Math.sin(g.t * 92) * g.shake * 8, Math.cos(g.t * 74) * g.shake * 6);
      }
      ctx.clearRect(-12, -12, vw + 24, vh + 24);

      // The hangout scene behind the floor, with a light wash for contrast.
      const stage = HOLES[Math.max(0, Math.min(g.hole, HOLES.length - 1))];
      const theme = stage.theme;
      const scene = g.scenes ? g.scenes[stage.slug] : null;
      if (scene) drawScene(ctx, scene, vw, vh);
      else {
        ctx.fillStyle = '#1b123c';
        ctx.fillRect(0, 0, vw, vh);
      }
      ctx.fillStyle = 'rgba(12, 6, 30, 0.3)';
      ctx.fillRect(0, 0, vw, vh);

      // Arena floor, styled per stage.
      const a = g.arena;
      ctx.beginPath();
      ctx.roundRect(a.x, a.y, a.w, a.h, 26);
      ctx.fillStyle = theme.floor;
      ctx.fill();
      ctx.save();
      ctx.clip();
      drawFloorPattern(ctx, a, stage, g.t);
      ctx.restore();
      ctx.beginPath();
      ctx.roundRect(a.x, a.y, a.w, a.h, 26);
      ctx.lineWidth = 8;
      ctx.strokeStyle = '#180c2e';
      ctx.stroke();
      ctx.beginPath();
      ctx.roundRect(a.x + 6, a.y + 6, a.w - 12, a.h - 12, 20);
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = theme.accent;
      ctx.stroke();

      drawBowl(ctx, g.layout.bowl.x, g.layout.bowl.y, BOWL_R, Math.sin(g.t * 3.2), theme.bowl, g.seedImgs);

      // Gadgets on the floor.
      for (const s of g.layout.sticky) drawSticky(ctx, s, g.t);
      for (const b of g.layout.boosts) drawBoost(ctx, b, g.t);
      g.layout.portals.forEach((pt, i) => drawPortal(ctx, pt.x, pt.y, i === 0 ? '#5eeaff' : '#ff7fb2', g.t, i === 1));

      for (const c of g.layout.seeds) {
        if (c.taken) continue;
        drawSeed(ctx, g.seedImgs?.seed, c.x, c.y + Math.sin(g.t * 3 + c.x * 0.02) * 2, SEED_R, Math.sin(g.t * 2 + c.x * 0.01) * 0.2);
      }
      if (g.layout.golden && !g.layout.golden.taken) drawGoldenSeed(ctx, g.seedImgs?.golden, g.layout.golden.x, g.layout.golden.y, g.t);
      for (const b of g.layout.bumpers) {
        if (b.kind === 'spin') drawSpinner(ctx, b.x, b.y, b.r, theme.bumper, theme.stripe, g.t * 4.2);
        else drawBumper(ctx, b.x, b.y, b.r, theme.bumper, theme.stripe);
      }

      // Speed trail behind the pal.
      for (const q of g.trail) {
        ctx.globalAlpha = (q.life / 0.32) * 0.28;
        ctx.beginPath();
        ctx.arc(q.x, q.y, PAL_R * 0.82, 0, Math.PI * 2);
        ctx.fillStyle = theme.accent;
        ctx.fill();
      }
      ctx.globalAlpha = 1;

      // Slingshot band under the pal.
      const p = g.pal;
      let aim = null;
      if (g.dragging && g.pointer) {
        const dx = p.x - g.pointer.x;
        const dy = p.y - g.pointer.y;
        const dist = Math.hypot(dx, dy);
        if (dist >= 10) {
          const pull = Math.min(dist, MAX_PULL);
          const ux = dx / dist;
          const uy = dy / dist;
          const ax = p.x - ux * pull;
          const ay = p.y - uy * pull;
          const colour = powerColour(pull / MAX_PULL);
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(p.x, p.y);
          ctx.lineWidth = 12;
          ctx.strokeStyle = '#180c2e';
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(p.x, p.y);
          ctx.lineWidth = 6;
          ctx.strokeStyle = colour;
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(ax, ay, 13, 0, Math.PI * 2);
          ctx.fillStyle = '#fff6e3';
          ctx.fill();
          ctx.lineWidth = 5;
          ctx.strokeStyle = '#180c2e';
          ctx.stroke();
          aim = { ux, uy, pull, colour };
        }
      }

      // Gold aura while a signature move is still active.
      const mm = g.moveMods;
      const aura =
        g.status === 'playing' && g.moveUsed &&
        (hasNextMove(mm) || mm.bowlPlus > 0 || mm.scoreMul > 1 || mm.comboCap > COMBO_CAP);
      if (aura) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(p.x, p.y, PAL_R + 12 + Math.sin(g.t * 6) * 2.5, 0, Math.PI * 2);
        ctx.lineWidth = 4.5;
        ctx.strokeStyle = 'rgba(255, 211, 92, 0.9)';
        ctx.setLineDash([11, 9]);
        ctx.lineDashOffset = -g.t * 44;
        ctx.stroke();
        ctx.restore();
      }

      // Shadow and pal sticker.
      ctx.save();
      ctx.globalAlpha = 0.36;
      ctx.fillStyle = '#07030f';
      ctx.beginPath();
      ctx.ellipse(p.x, p.y + PAL_R * 0.82, PAL_R * 1.08, PAL_R * 0.36, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      const img = g.pals ? g.pals[g.palSlug] : null;
      if (img) {
        const h = PAL_H;
        const w = h * (img.width / img.height);
        const sq = p.pop;
        ctx.save();
        ctx.translate(p.x, p.y - 4);
        ctx.rotate(p.tilt);
        ctx.scale(1 + 0.16 * sq, 1 - 0.12 * sq);
        ctx.drawImage(img, -w / 2, -h / 2, w, h);
        ctx.restore();
      }

      if (aim) {
        const gap = 20 + aim.pull * 0.38;
        for (let i = 1; i <= 6; i += 1) {
          const dd = PAL_R + 16 + i * gap;
          ctx.globalAlpha = 1 - i * 0.13;
          ctx.beginPath();
          ctx.arc(p.x + aim.ux * dd, p.y + aim.uy * dd, 6.5 - i * 0.55, 0, Math.PI * 2);
          ctx.fillStyle = aim.colour;
          ctx.fill();
        }
        ctx.globalAlpha = 1;
      }

      for (const q of g.particles) drawParticle(ctx, q, g.t);

      // Stage title card at the start of each hole.
      if (g.banner) {
        const b = g.banner;
        const fadeOut = Math.min(1, b.life / 0.45);
        const fadeIn = Math.min(1, (b.max - b.life) / 0.2);
        ctx.save();
        ctx.globalAlpha = fadeOut * fadeIn;
        ctx.translate(vw / 2, a.y + 100 - (1 - fadeOut) * 14);
        ctx.font = '700 32px Silkscreen, "Courier New", monospace';
        ctx.textAlign = 'center';
        ctx.lineWidth = 10;
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#180c2e';
        ctx.strokeText(b.text, 0, 0);
        ctx.fillStyle = '#fff6e3';
        ctx.fillText(b.text, 0, 0);
        ctx.font = '500 18px "DM Mono", monospace';
        ctx.lineWidth = 6;
        ctx.strokeText(b.sub, 0, 32);
        ctx.fillStyle = '#ffd35c';
        ctx.fillText(b.sub, 0, 32);
        ctx.restore();
      }

      // Combo banner that rides above the pal while a chain is live.
      if (g.status === 'playing' && g.combo >= 2) {
        const cap = g.moveMods.comboCap || COMBO_CAP;
        const mult = Math.min(g.combo, cap);
        const pop = Math.min(1, g.comboPop);
        ctx.save();
        ctx.translate(p.x, Math.max(a.y + 34, p.y - 82 - pop * 12));
        ctx.scale(1 + pop * 0.22, 1 + pop * 0.22);
        ctx.font = '700 26px Silkscreen, "Courier New", monospace';
        ctx.textAlign = 'center';
        ctx.lineWidth = 8;
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#180c2e';
        const label = mult >= cap ? `COMBO ×${mult} MAX!` : `COMBO ×${mult}`;
        ctx.strokeText(label, 0, 0);
        ctx.fillStyle = mult >= COMBO_CAP ? '#ffd35c' : '#c6f25a';
        ctx.fillText(label, 0, 0);
        ctx.restore();
      }
    };

    const frame = (now) => {
      raf = requestAnimationFrame(frame);
      if (disposed) return;
      if (!last) last = now;
      const dt = Math.min(0.034, (now - last) / 1000);
      last = now;
      if (!inView) return;
      update(dt);
      draw();
    };

    resize();
    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(canvas);
    const intersectionObserver = new IntersectionObserver(
      (entries) => {
        inView = entries[0].isIntersecting;
        last = 0;
      },
      { threshold: 0.05 }
    );
    intersectionObserver.observe(board);

    Promise.all([
      ...PAL_SLUGS.map((slug) => loadImage(`/game/pals/${slug}.png`)),
      ...HOLES.map((stage) => loadImage(`/game/hangouts/${stage.slug}.jpg`)),
      loadImage('/game/seed.png'),
      loadImage('/game/golden-seed.png'),
    ])
      .then((imgs) => {
        if (disposed) return;
        g.pals = {};
        PAL_SLUGS.forEach((slug, i) => {
          g.pals[slug] = imgs[i];
        });
        g.scenes = {};
        HOLES.forEach((stage, i) => {
          if (!g.scenes[stage.slug]) g.scenes[stage.slug] = imgs[PAL_SLUGS.length + i];
        });
        const seedAt = PAL_SLUGS.length + HOLES.length;
        g.seedImgs = { seed: imgs[seedAt], golden: imgs[seedAt + 1] };
        g.ready = true;
        setReady(true);
      })
      .catch(() => {
        if (!disposed) setFailed(true);
      });

    raf = requestAnimationFrame(frame);

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      for (const job of retryJobs.values()) {
        if (job.timer) clearTimeout(job.timer);
      }
      retryJobs.clear();
      if (retrySaveRef.current === retryAllNow) retrySaveRef.current = null;
      resizeObserver.disconnect();
      intersectionObserver.disconnect();
      gameRef.current = null;
    };
  }, []);

  // Feed the selected card into the running game.
  useEffect(() => {
    if (activeInfo) gameRef.current?.setCard?.(activeInfo);
  }, [activeInfo]);

  // Pick up a server-stored run when progress arrives or a card is selected.
  useEffect(() => {
    if (!ready) return;
    gameRef.current?.syncServerRun?.();
  }, [progress, ready, activeInfo]);

  // A "Play this card" click from the card modal selects that owned card.
  useEffect(() => {
    if (playRequest && ownedSet.has(playRequest.id)) setPickId(playRequest.id);
  }, [playRequest, ownedSet]);

  // Keep the engine's sound switch in sync with the button.
  useEffect(() => {
    if (gameRef.current) gameRef.current.soundOn = soundOn;
  }, [soundOn]);

  const toLogical = (event) => {
    const g = gameRef.current;
    const canvas = canvasRef.current;
    if (!g || !canvas) return null;
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / rect.width) * LOGICAL_W,
      y: ((event.clientY - rect.top) / rect.height) * g.viewH,
    };
  };

  const onPointerDown = (event) => {
    // Board overlays and controls handle their own taps. Only a press on the
    // canvas starts a flick.
    if (event.target !== canvasRef.current) return;
    unlockSound();
    const g = gameRef.current;
    if (!g) return;
    const pt = toLogical(event);
    if (!pt || !g.pointerDown(pt)) return;
    event.preventDefault();
    try {
      boardRef.current?.setPointerCapture(event.pointerId);
    } catch {
      /* capture may be unavailable */
    }
  };

  const onPointerMove = (event) => {
    const g = gameRef.current;
    if (!g || !g.dragging) return;
    const pt = toLogical(event);
    if (pt) g.pointerMove(pt);
  };

  const onPointerUp = (event) => {
    const g = gameRef.current;
    if (!g || !g.dragging) return;
    g.pointerUp(toLogical(event));
  };

  const onPointerCancel = () => gameRef.current?.pointerCancel?.();

  const onButton = useCallback((event) => {
    event.stopPropagation();
    unlockSound();
    gameRef.current?.action?.();
  }, []);

  const onRestart = useCallback((event) => {
    event.stopPropagation();
    unlockSound();
    gameRef.current?.restartStage?.();
  }, []);

  const onUseMove = useCallback((event) => {
    event.stopPropagation();
    unlockSound();
    gameRef.current?.useMove?.();
  }, []);

  const onRetryRunSave = useCallback((event) => {
    event.stopPropagation();
    retrySaveRef.current?.();
  }, []);

  const onToggleSound = useCallback((event) => {
    event.stopPropagation();
    const next = !soundOn;
    setSoundOn(next);
    writeSoundOn(next);
    if (next) {
      unlockSound();
      playSound('seed', 1);
    }
  }, [soundOn]);

  const hole = Math.max(0, Math.min(hud.hole, HOLES.length - 1));
  const stage = HOLES[hole];
  const par = stage.par;
  const budget = flickBudget(stage) + (hud.extraFlicks || 0);
  const comboCap = hud.comboCap || COMBO_CAP;
  const multLabel = hud.mult > 1 ? (Number.isInteger(hud.mult) ? `×${hud.mult}` : `×${hud.mult.toFixed(2)}`) : '';
  const stars = hud.stars;
  const lastHole = hole + 1 >= HOLES.length;
  const lowFlicks = hud.status === 'playing' && budget - hud.flicks <= 1;
  const homeActive = Boolean(isCard && sel && sel.hangoutSlug === stage.slug);
  const basePower = sel ? powerForZoomies(sel.stats?.zoomies ?? sel.zoomies ?? 5) * (activeInfo?.twist?.power ?? 1) : 1;
  const powerShown = basePower * (homeActive ? HOME_POWER : 1);
  const seedShown = sel
    ? seedPointsForMunchies(sel.stats?.munchies ?? sel.munchies ?? 5) +
      (activeInfo?.twist?.seedBonus ?? 0) +
      (isCard && ownedSel.gold ? GOLD_SEEDS : 0) +
      (homeActive ? HOME_SEEDS : 0)
    : 10;
  const gadgets = stageGadgets(stage);
  const activeCooldown = ownedSel?.cooldown || null;
  const restingNow = Boolean(activeCooldown);
  const lostRestMs = activeCooldown?.remainingMs || LEVEL_COOLDOWN_MS;

  const closeThumb = sel ? sel.thumb || `/thumbs/${pad(sel.id)}.jpg` : null;

  return (
    <section
      id="game"
      className={`game ${full ? 'game-full' : ''}`}
      aria-label={`Sticker Flick: stage ${hole + 1} of ${HOLES.length}, ${stage.name}`}
    >
      <div className="flick-frame">
        <div className="flick-topbar">
          <div className="flick-top-left">
            {full ? (
              <button type="button" className="btn btn-ink btn-sm flick-btn" onClick={() => setFull(false)}>
                ← Exit
              </button>
            ) : (
              <button type="button" className="btn btn-lime btn-sm flick-btn" onClick={() => setFull(true)}>
                Full screen
              </button>
            )}
            <span className="flick-top-stage">
              <b>Stage {hole + 1}/{HOLES.length}</b> {stage.name}
            </span>
          </div>
          <div className="flick-top-actions">
            <button
              type="button"
              className="btn btn-lime btn-sm flick-btn flick-cards-btn"
              onClick={() => setCardsOpen(true)}
              aria-haspopup="dialog"
              title={sel ? `Your cards · playing ${sel.pal}` : 'Your cards'}
            >
              {closeThumb && (
                <img className="flick-cards-thumb" src={closeThumb} alt="" width="24" height="24" draggable="false" />
              )}
              Cards{owned.length ? ` · ${owned.length}` : ''}
            </button>
            <button type="button" className="btn btn-ink btn-sm flick-btn" onClick={() => setRulesOpen(true)} aria-haspopup="dialog">
              Rules
            </button>
            <button
              type="button"
              className="btn btn-ink btn-sm flick-btn game-sound"
              onClick={onToggleSound}
              aria-pressed={soundOn}
              title="Turn game sounds on or off"
            >
              {soundOn ? 'Sound on' : 'Sound off'}
            </button>
            <button
              type="button"
              className="btn btn-ink btn-sm flick-btn game-restart"
              onClick={onRestart}
              disabled={!ready || restingNow || hud.status === 'idle' || hud.status === 'rest' || hud.status === 'lost'}
            >
              Restart
            </button>
          </div>
        </div>
        <div className="flick-stage">
          <div
            ref={boardRef}
        className="game-board"
        data-stage={stage.slug}
        aria-label="Sticker Flick game. Drag back from your pal and release to flick them into the snack bowl."
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onLostPointerCapture={onPointerCancel}
      >
        <canvas ref={canvasRef} className="game-canvas" aria-hidden="true" />
        <div className="game-hud">
          <div className="hud-group">
            <span className="hud-pill hud-score"><b>Stage</b> {hole + 1}/{HOLES.length}</span>
            <span className={`hud-pill ${lowFlicks ? 'hud-warn' : ''}`}><b>Flicks</b> {hud.flicks}/{budget}</span>
            <span className="hud-pill hud-lives" aria-label={`${hud.lives} of ${STICKER_FLING_LIVES} lives left`}>
              <b>Lives</b> {'♥'.repeat(hud.lives)}{'♡'.repeat(Math.max(0, STICKER_FLING_LIVES - hud.lives))}
            </span>
            {isCard && move && (
              <span className={`hud-pill ${hud.moveUsed ? (hud.moveNext ? 'hud-move-active' : 'hud-move-used') : 'hud-move'}`}>
                <b>Move</b> {hud.moveUsed ? (hud.moveNext ? 'Active' : 'Used') : 'Ready'}
              </span>
            )}
            {hud.combo >= 2 && hud.status === 'playing' && (
              <span className="hud-pill hud-combo"><b>Combo</b> ×{Math.min(hud.combo, comboCap)}</span>
            )}
          </div>
          <span className="hud-pill hud-best"><b>Score</b> {hud.score}</span>
        </div>

        {saveWarning && (
          <div className="game-save-warning" role="alert">
            <span>{saveWarning.message}</span>
            <button type="button" className="btn btn-ink btn-sm" onClick={onRetryRunSave}>
              Retry now
            </button>
          </div>
        )}

        {failed && (
          <div className="game-overlay">
            <div className="game-panel" role="alert">
              <strong className="game-title">The stage did not load.</strong>
              <p className="game-tip">Reload the page and try again.</p>
            </div>
          </div>
        )}

        {!failed && !ready && (
          <div className="game-overlay">
            <div className="game-panel">
              <p className="game-tip">Loading the hangouts…</p>
            </div>
          </div>
        )}

        {ready && !failed && !sel && (
          <div className="game-overlay">
            <div className="game-panel game-panel-fail">
              <span className="game-tag">Sticker Flick</span>
              <strong className="game-title">No card in your box.</strong>
              <p className="game-tip">
                Adopt a Toke Pal first. Then pick your card here and flick it through all {HOLES.length} stages.
              </p>
              {onAdopt && (
                <button type="button" className="btn btn-lime btn-sm game-btn" onClick={onAdopt}>
                  Adopt a pal
                </button>
              )}
            </div>
          </div>
        )}

        {ready && sel && restingNow && (hud.status === 'idle' || hud.status === 'rest') && (
          <div className="game-overlay">
            <div className="game-panel game-panel-fail">
              <span className="game-tag">{selName} · resting</span>
              <strong className="game-title">Card resting</strong>
              <p className="game-tip" aria-live="polite">
                {activeCooldown.reason === 'run'
                  ? `${selName} finished a run and rests for ${restLabel(activeCooldown.remainingMs)} before you can try again.`
                  : `${selName} gained ${activeCooldown.levelsPerCooldown} levels and rests for ${restLabel(activeCooldown.remainingMs)}.`}
                {' '}It cannot earn Mastery XP until the rest ends. Open Cards and pick another card, or wait for the rest to end.
              </p>
            </div>
          </div>
        )}

        {ready && sel && hud.status === 'idle' && !restingNow && (
          <div className="game-overlay">
            <div className="game-panel">
              <span className="game-tag">{selName} · {stage.place} · stage 1/{HOLES.length}</span>
              <strong className="game-title">Sticker Flick</strong>
              <p className="game-tip">
                Drag back from {selName} and let go. Chain seeds for combo points. Bounce off walls,
                bumpers and pads for trick points. Sink into the snack bowl before your {budget} flicks
                run out.{move ? ` ${move.name} is ready once this stage.` : ''}
              </p>
              <button type="button" className="btn btn-lime btn-sm game-btn" onClick={onButton}>
                Start flicking
              </button>
            </div>
          </div>
        )}

        {ready && hud.status === 'hole' && (
          <div className="game-overlay">
            <div className="game-panel">
              <span className="game-tag">{stage.name} cleared · par {par}</span>
              <strong className="game-title game-stars" aria-label={`${stars} of 3 stars`}>
                {'★'.repeat(stars)}{'☆'.repeat(3 - stars)}
              </strong>
              <p className="game-tip" aria-live="polite">
                {hud.flicks} {hud.flicks === 1 ? 'flick' : 'flicks'} · +{hud.bonus} points
                {hud.mult > 1 ? ` · Score bonus ${multLabel}` : ''}
                {hud.lastXp > 0 ? ` · +${hud.lastXp} XP` : ''}
              </p>
              {hud.levelUp > 0 && (
                <span className="game-levelup">
                  ★ Mastery Lv {hud.levelUp} · +{bonusPctForLevel(hud.levelUp)}% score
                </span>
              )}
              {restingNow && !lastHole && (
                <p className="game-tip game-rest-note" aria-live="polite">
                  {selName} is resting for {restLabel(activeCooldown.remainingMs)}. Open Cards and pick
                  another card, or wait for the rest to end, to start a new run.
                </p>
              )}
              {(!restingNow || lastHole) && (
                <button type="button" className="btn btn-lime btn-sm game-btn" onClick={onButton}>
                  {lastHole ? 'Finish run' : `Next stage: ${HOLES[hole + 1].name}`}
                </button>
              )}
            </div>
          </div>
        )}

        {ready && hud.status === 'fail' && (
          <div className="game-overlay">
            <div className="game-panel game-panel-fail">
              <span className="game-tag">{stage.name} · {hud.lives} of {STICKER_FLING_LIVES} lives left</span>
              <strong className="game-title">Out of flicks!</strong>
              <p className="game-tip" aria-live="polite">
                One life used. This stage gives {budget} flicks. Try a new angle or chain the seeds
                {gadgets.length > 0 ? ', or use the stage gadgets' : ''}. Points from this try were
                reset.
              </p>
              <button type="button" className="btn btn-pink btn-sm game-btn" onClick={onButton}>
                Try this stage again · {hud.lives} {hud.lives === 1 ? 'life' : 'lives'} left
              </button>
            </div>
          </div>
        )}

        {ready && hud.status === 'lost' && (
          <div className="game-overlay">
            <div className="game-panel game-panel-fail">
              <span className="game-tag">All {STICKER_FLING_LIVES} lives used · {selName} resting</span>
              <strong className="game-title">Out of lives!</strong>
              <p className="game-tip" aria-live="polite">
                You reached stage {hole + 1} of {HOLES.length} with {hud.score} points. The run is
                over. {selName} rests for {restLabel(lostRestMs)} before you can try again. Open Cards
                and pick another card, or wait for the rest to end, to start a new run.
              </p>
              {!restingNow && (
                <button type="button" className="btn btn-pink btn-sm game-btn" onClick={onButton}>
                  Start a new run
                </button>
              )}
            </div>
          </div>
        )}

        {ready && hud.status === 'clear' && (
          <div className="game-overlay">
            <div className="game-panel">
              <span className="game-tag">All {HOLES.length} stages cleared</span>
              <strong className="game-title">Score {hud.score}</strong>
              <p className="game-tip" aria-live="polite">
                {hud.totalStars} of {HOLES.length * 3} stars · {hud.seeds} seeds · Best {hud.best}
                {hud.lastXp > 0 ? ` · +${hud.lastXp} XP` : ''}
              </p>
              {hud.levelUp > 0 && (
                <span className="game-levelup">
                  ★ Mastery Lv {hud.levelUp} · +{bonusPctForLevel(hud.levelUp)}% score
                </span>
              )}
              {restingNow ? (
                <p className="game-tip game-rest-note" aria-live="polite">
                  {selName} is resting for {restLabel(activeCooldown.remainingMs)}. Open Cards and pick
                  another card, or wait for the rest to end, to start a new run.
                </p>
              ) : (
                <button type="button" className="btn btn-pink btn-sm game-btn" onClick={onButton}>
                  Play again
                </button>
              )}
            </div>
          </div>
        )}
          </div>
        </div>
        {sel && move && (
          <div className="flick-move-bar">
            {hud.status === 'playing' && (
              <button
                type="button"
                className={`btn btn-pink btn-sm flick-move-btn ${
                  hud.moveUsed ? (hud.moveNext ? 'is-active' : 'is-used') : ''
                }`}
                onClick={onUseMove}
                disabled={!ready || hud.moveUsed}
                title={`${move.name}: ${move.blurb} once per stage`}
              >
                <span aria-hidden="true">✦</span>{' '}
                {hud.moveUsed ? (hud.moveNext ? 'Move active' : 'Move used') : `Use ${move.name}`}
              </button>
            )}
          </div>
        )}
      </div>

      {cardsOpen && (
        <div
          className="flick-sheet-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setCardsOpen(false);
          }}
        >
          <aside className="flick-sheet flick-sheet-cards" role="dialog" aria-modal="true" aria-label="Your cards">
            <div className="flick-sheet-head">
              <div>
                <span className="label">Sticker Flick</span>
                <h2>Your cards</h2>
              </div>
              <button type="button" className="btn btn-ink btn-sm" onClick={() => setCardsOpen(false)} aria-label="Close cards">
                ✕ Close
              </button>
            </div>

            {spotlightCard && (
              <div className={`spotlight ${spotlightOwned ? 'is-owned' : ''} ${spotlightActive ? 'is-active' : ''}`}>
                <img className="spotlight-thumb" src={spotlightCard.thumb || `/thumbs/${pad(spotlightCard.id)}.jpg`} alt="" width="62" height="62" draggable="false" />
                <div className="spotlight-copy">
                  <span className="label">★ Today&apos;s spotlight · 2× score</span>
                  <strong>
                    #{pad(spotlightCard.id)} {spotlightCard.pal} · {spotlightCard.strain} · {spotlightCard.hangout}
                  </strong>
                  <span>
                    {spotlightOwned
                      ? spotlightActive
                        ? 'You own this card and it is playing now. Every point counts double today.'
                        : 'You own this card. Pick it and play it today for double score.'
                      : 'Not in your box yet. Every day at midnight UTC a new card takes the crown.'}
                  </span>
                </div>
                {spotlightOwned && !spotlightActive && (
                  <button
                    type="button"
                    className="btn btn-lime btn-sm spotlight-btn"
                    disabled={Boolean(spotlightCooldown)}
                    onClick={() => {
                      setPickId(spotlightCard.id);
                      setCardsOpen(false);
                    }}
                  >
                    {spotlightCooldown ? `Resting ${restLabel(spotlightCooldown.remainingMs)}` : 'Play it'}
                  </button>
                )}
                {spotlightActive && <span className="spotlight-on">★ 2× score</span>}
              </div>
            )}

            <div className="pal-picker-head">
              <span className="label">Pick your card</span>
              <span className="pal-pick-info" aria-live="polite">
                {sel ? (
                  <>
                    <strong>{sel.pal}</strong> · card #{pad(sel.id)}{' '}
                    {sel.holo && <span className="pick-holo">★ HOLO</span>} · {sel.strain}
                    {twist ? ` “${twist.twist}”: ${twist.blurb}` : ''} · Zoomies {sel.stats?.zoomies ?? 5}: flick
                    power ×{powerShown.toFixed(2)} · Munchies {sel.stats?.munchies ?? 5}: seeds give{' '}
                    {seedShown} points · Mastery Lv {ownedSel.mastery.level}
                    {ownedSel.mastery.level > 1 ? ` (+${bonusPctForLevel(ownedSel.mastery.level)}% score)` : ''}
                    {activeCooldown ? ` · Resting ${restLabel(activeCooldown.remainingMs)} (no Mastery XP)` : ''}
                  </>
                ) : owned.length ? (
                  'Loading pals…'
                ) : (
                  'No cards in your box yet.'
                )}
              </span>
              {sel && (
                <div className="bonus-tags">
                  {homeActive ? (
                    <span className="bonus-tag is-on">Home Turf · ×{HOME_POWER} power, +{HOME_SEEDS} per seed</span>
                  ) : (
                    <span className="bonus-tag">Home Turf bonus at {sel.hangout}</span>
                  )}
                  {sel.holo && <span className="bonus-tag is-holo">★ Holo · half rest time</span>}
                  {ownedSel.gold && <span className="bonus-tag is-gold">★ Gold sticker · +{GOLD_SEEDS} per seed</span>}
                  {spotlightActive && <span className="bonus-tag is-spot">★ Spotlight · 2× score today</span>}
                  {ownedSel.mastery.level > 1 && (
                    <span className="bonus-tag is-mastery">
                      ★ Mastery Lv {ownedSel.mastery.level} · +{bonusPctForLevel(ownedSel.mastery.level)}% score
                    </span>
                  )}
                  {activeCooldown && (
                    <span className="bonus-tag is-rest">
                      Resting · back in {restLabel(activeCooldown.remainingMs)} · no Mastery XP
                    </span>
                  )}
                  {hud.moveNext && move && (
                    <span className="bonus-tag is-move">✦ {move.name}: {hud.moveNext}</span>
                  )}
                </div>
              )}
            </div>

            <div className="pick-row-head">
              <span className="label">Your cards{owned.length ? ` · ${owned.length}` : ''}</span>
            </div>
            {owned.length > 0 ? (
              <div className="card-picker" role="group" aria-label="Pick a card you own">
                {owned.map(({ id, token, gold, mastery: cardMastery, cooldown }) => {
                  const resting = Boolean(cooldown);
                  return (
                    <button
                      key={id}
                      type="button"
                      disabled={resting}
                      className={`card-pick ${isCard && sel.id === id ? 'is-active' : ''} ${gold ? 'is-gold' : ''} ${resting ? 'is-resting' : ''}`}
                      aria-pressed={isCard && sel.id === id}
                      title={`#${pad(id)} ${token.pal} · ${token.strain} · ${token.hangout}${token.holo ? ' · Holo' : ''}${gold ? ' · Gold sticker' : ''} · ${resting ? `Resting ${restLabel(cooldown.remainingMs)}` : `Mastery Lv ${cardMastery.level}`}`}
                      onClick={() => {
                        setPickId(id);
                        setCardsOpen(false);
                      }}
                    >
                      <img src={token.thumb || `/thumbs/${pad(id)}.jpg`} alt="" width="52" height="52" loading="lazy" draggable="false" />
                      <span className="card-pick-id">#{pad(id)}</span>
                      <span className="card-pick-name">
                        {token.pal}
                        {token.holo && <span className="card-pick-holo">★ HOLO</span>}
                      </span>
                      <span className="card-pick-strain"><i style={{ backgroundColor: token.strainHex }} aria-hidden="true" />{token.strain}</span>
                      <span className="card-pick-place">{token.hangout}{gold ? ' · ★' : ''}</span>
                      <span className="card-pick-mastery">
                        {resting ? (
                          `Resting ${restLabel(cooldown.remainingMs)}`
                        ) : (
                          <>
                            Lv {cardMastery.level} · {cardMastery.title}
                            {cardMastery.level > 1 ? ` · +${bonusPctForLevel(cardMastery.level)}%` : ''}
                          </>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="flick-sheet-empty">
                <p>No cards in your box yet. Adopt a pal to fill it.</p>
                {onAdopt && (
                  <button
                    type="button"
                    className="btn btn-lime btn-sm"
                    onClick={() => {
                      setCardsOpen(false);
                      onAdopt();
                    }}
                  >
                    Adopt a pal
                  </button>
                )}
              </div>
            )}

            {sel && move && (
              <div
                className={[
                  'signature-bar',
                  'is-card',
                  hud.moveNext ? 'is-active' : '',
                  hud.moveUsed && !hud.moveNext ? 'is-used' : '',
                ].filter(Boolean).join(' ')}
              >
                <span className="signature-icon" aria-hidden="true">✦</span>
                <div className="signature-copy">
                  <span className="label">Signature move · {move.name}</span>
                  <span className="signature-text">
                    <strong>{move.name}:</strong> {move.blurb} once per stage.{' '}
                    {hud.moveNext ? (
                      <em>Active: {hud.moveNext}.</em>
                    ) : hud.moveUsed ? (
                      <em>Used this stage.</em>
                    ) : (
                      <em>Use the pink button below the board.</em>
                    )}
                  </span>
                </div>
              </div>
            )}
          </aside>
        </div>
      )}

      {rulesOpen && (
        <div
          className="flick-sheet-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setRulesOpen(false);
          }}
        >
          <aside className="flick-sheet flick-sheet-rules" role="dialog" aria-modal="true" aria-label="How to play Sticker Flick">
            <div className="flick-sheet-head">
              <div>
                <span className="label">Sticker Flick</span>
                <h2>How to play</h2>
              </div>
              <button type="button" className="btn btn-ink btn-sm" onClick={() => setRulesOpen(false)} aria-label="Close rules">
                ✕ Close
              </button>
            </div>

            <div className="stage-chips" aria-label={`Stage ${hole + 1} of ${HOLES.length}: ${stage.name}`}>
              <span className="stage-chip is-on">Stage {hole + 1}/{HOLES.length} · {stage.place}</span>
              <span className="stage-chip">Par {par}</span>
              <span className="stage-chip">{budget} flicks</span>
              {gadgets.map((c) => (
                <span key={c.label} className={`stage-chip ${c.cls}`}>{c.label}</span>
              ))}
            </div>
            <p className="flick-rules-stage">
              <strong>{stage.name}:</strong> {stage.blurb}
            </p>

            <div className="flick-rules">
              <section>
                <h3>Flick</h3>
                <p>Drag back from your pal and let go. Pull less for a softer shot.</p>
              </section>
              <section>
                <h3>Goal</h3>
                <p>
                  Sink into the snack bowl before your flicks run out. Par is {par}: 3 stars at par or
                  less, 2 stars at par + 1. Seeds grabbed in one flick chain a combo, up to ×{COMBO_CAP}.
                  Bank off walls, bumpers, spinners, boost pads and warp rings for trick points. A golden
                  seed is worth 3 seeds.
                </p>
              </section>
              <section>
                <h3>Flicks and lives</h3>
                <p>
                  Stages 1–{LATE_STAGE - 1} give par + 2 flicks. Stages {LATE_STAGE}–{HOLES.length} give
                  par + 1. Each run gives {STICKER_FLING_LIVES} lives. A failed stage or a stage restart
                  uses one life. At 0 lives the run ends. Restart stage or a new card pick replays only
                  this stage and keeps your earlier progress.
                </p>
              </section>
              <section>
                <h3>Card perks</h3>
                <p>
                  Every card brings its strain twist, Home Turf, Zoomies and Munchies, a Signature Move
                  once per stage, a Gold sticker bonus and Mastery (+5% score per level, up to Lv 20).
                  The spotlight card scores 2× today. Use the pink move button below the board once per
                  stage.
                </p>
              </section>
              <section>
                <h3>Rest</h3>
                <p>
                  A card rests {COOLDOWN_HOURS} hours after a full {HOLES.length}-stage run, after it loses
                  all {STICKER_FLING_LIVES} lives, or after it gains {LEVELS_PER_COOLDOWN} levels. Hologram
                  cards rest half as long. A resting card earns no Mastery XP.
                </p>
              </section>
            </div>
          </aside>
        </div>
      )}
    </section>
  );
}
