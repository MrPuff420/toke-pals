import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BOWL_R, COMBO_CAP, GOLDEN_R, HOLES, LATE_STAGE, LOGICAL_W, MAX_PULL, PAL_R, PAL_SLUGS, PORTAL_R, SEED_R, TRICK,
  arenaFor, flickBudget, flickVelocity, layoutHole, powerForZoomies, seedPointsForMunchies, signatureMoveFor, starsFor,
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
 * Play a starter pal for base rules, or pick a card you own. A card brings:
 *   - its own Zoomies and Munchies stats (flick power, seed points)
 *   - its strain twist (one rule change for each of the 7 strains)
 *   - Home Turf: a bonus when the card's hangout matches the stage
 *   - Gold sticker bonus when you own all 7 strains of that pal in that hangout
 *   - Spotlight x2 score when the card is today's spotlight card
 *   - Signature Move: one active move per stage, tied to the card's pal
 *   - Mastery: cleared stages earn XP; each level adds +5% score (max Lv 20)
 *
 * Starter pals play by base rules and do not earn card Mastery.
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
 * The ten starter pals (first Couch Fort card for each pal). They play by
 * base rules: no strain twist, no Home Turf.
 */
function buildStarters(tokens) {
  const starters = [];
  const seen = new Set();
  for (const t of tokens || []) {
    if (t.hangoutSlug !== 'couch-fort' || seen.has(t.palSlug)) continue;
    seen.add(t.palSlug);
    starters.push({
      slug: t.palSlug,
      palSlug: t.palSlug,
      name: t.pal,
      pal: t.pal,
      tokenId: t.id,
      zoomies: t.stats?.zoomies ?? 5,
      munchies: t.stats?.munchies ?? 5,
    });
  }
  return starters;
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
  onRunLost = null,
  onSeedsEarned = null,
  playRequest = null,
}) {
  const boardRef = useRef(null);
  const canvasRef = useRef(null);
  const gameRef = useRef(null);
  const onXpRef = useRef(onCardXp);
  onXpRef.current = onCardXp;
  const onSeedsRef = useRef(onSeedsEarned);
  onSeedsRef.current = onSeedsEarned;
  const [localRest, setLocalRest] = useState(readRest);
  const onRunLostRef = useRef(onRunLost);
  onRunLostRef.current = (info) => {
    if (!info) return;
    const key = info.kind === 'card' && info.id ? `card-${info.id}` : `starter-${info.slug}`;
    const now = Date.now();
    const until = now + holoCooldownMs(LEVEL_COOLDOWN_MS, info.holo);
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
    if (info.kind === 'card' && info.id) onRunLost?.(info.id);
  };
  const starters = useMemo(() => buildStarters(tokens), [tokens]);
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
  const [pick, setPick] = useState({ kind: 'starter', slug: 'doobie-dog' });
  const ownedSel = pick.kind === 'card' ? owned.find((c) => c.id === pick.id) || null : null;
  const isCard = Boolean(ownedSel);
  const starter =
    starters.find((p) => p.slug === (pick.kind === 'starter' ? pick.slug : '')) ||
    starters.find((p) => p.slug === 'doobie-dog') ||
    starters[0] ||
    null;
  const sel = isCard ? ownedSel.token : starter;
  const starterRestUntil = !isCard && starter ? Number(localRest?.[`starter-${starter.slug}`]) || 0 : 0;
  const starterCooldown = starterRestUntil > clock
    ? { until: starterRestUntil, remainingMs: starterRestUntil - clock, reason: 'run', levelsPerCooldown: LEVELS_PER_COOLDOWN }
    : null;
  const selName = sel?.pal || 'Doobie Dog';
  const twist = isCard ? twistForStrain(sel.strain) : null;
  const move = isCard ? ownedSel.move : null;
  const spotlightCard = spotlightId ? (tokens || [])[spotlightId - 1] || null : null;
  const spotlightActive = Boolean(isCard && spotlightCard && sel.id === spotlightCard.id);
  const ownedSet = useMemo(() => new Set(ownedIds || []), [ownedIds]);
  const spotlightOwned = Boolean(spotlightCard && ownedSet.has(spotlightCard.id));
  const spotlightCooldown = spotlightCard ? owned.find((card) => card.id === spotlightCard.id)?.cooldown || null : null;

  const activeInfo = useMemo(() => {
    if (!sel) return null;
    return {
      kind: isCard ? 'card' : 'starter',
      id: isCard ? sel.id : null,
      name: sel.pal,
      slug: sel.palSlug || sel.slug,
      tokenId: sel.id,
      strain: sel.strain || null,
      hangoutSlug: sel.hangoutSlug || null,
      zoomies: sel.stats?.zoomies ?? sel.zoomies ?? 5,
      munchies: sel.stats?.munchies ?? sel.munchies ?? 5,
      twist,
      gold: isCard ? ownedSel.gold : false,
      spotlight: isCard && Boolean(spotlightCard && sel.id === spotlightCard.id),
      move: isCard ? ownedSel.move : null,
      masteryXp: isCard ? ownedSel.mastery.xp : 0,
      masteryLevel: isCard ? ownedSel.mastery.level : 0,
      masteryMult: isCard ? ownedSel.mastery.mult : 1,
      cooling: isCard ? Boolean(ownedSel.cooldown) : Boolean(starterCooldown),
      holo: isCard ? Boolean(sel.holo) : false,
    };
  }, [sel, isCard, ownedSel, twist, spotlightCard, starterCooldown]);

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

  useEffect(() => {
    const canvas = canvasRef.current;
    const board = boardRef.current;
    if (!canvas || !board) return undefined;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      setFailed(true);
      return undefined;
    }

    const viewH0 = 540;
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
      card: {
        kind: 'starter', id: null, name: 'Doobie Dog', slug: 'doobie-dog', tokenId: null,
        strain: null, hangoutSlug: null, zoomies: 4, munchies: 6, twist: null, gold: false, spotlight: false,
        move: null, masteryXp: 0, masteryLevel: 0, masteryMult: 1,
      },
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

    // Current card + stage rules, read when a flick or a score happens.
    const stageNow = () => HOLES[Math.max(0, Math.min(g.hole, HOLES.length - 1))];
    const budgetNow = () => flickBudget(stageNow()) + g.extraFlicks;
    const isHome = () => Boolean(g.card?.kind === 'card' && g.card.hangoutSlug === stageNow().slug);
    const scoreMul = () =>
      (g.card?.kind === 'card' && g.card.spotlight ? 2 : 1) *
      (g.card.masteryMult || 1) *
      (g.moveMods.scoreMul || 1);

    /** Add Mastery XP to the selected card and report it up to the app. */
    const awardXp = (amount) => {
      if (g.card?.kind !== 'card' || !g.card.id || g.card.cooling || amount <= 0) return;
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
      powerForZoomies(g.card.zoomies) *
      (g.card.twist?.power ?? 1) *
      (isHome() ? HOME_POWER : 1);
    const seedPointsNow = () =>
      seedPointsForMunchies(g.card.munchies) +
      (g.card.twist?.seedBonus ?? 0) +
      (isHome() ? HOME_SEEDS : 0) +
      (g.card.kind === 'card' && g.card.gold ? GOLD_SEEDS : 0);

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
      const nextH = Math.min(780, Math.max(460, (LOGICAL_W * rect.height) / rect.width));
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
    };

    /** Rest the current card after a lost run or a full 12-stage clear. */
    const reportRunEnd = () => {
      onRunLostRef.current?.({
        kind: g.card?.kind || 'starter',
        id: g.card?.id ?? null,
        slug: g.card?.slug || 'doobie-dog',
        holo: Boolean(g.card?.holo),
      });
    };

    const start = () => {
      if (!g.ready || g.resting) return;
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
      return true;
    };

    /** Apply a pick (starter pal or owned card); changing the pick replays the current stage. */
    g.setCard = (info) => {
      const prev = g.card;
      const wasResting = g.resting;
      g.card = info;
      g.palSlug = info.slug;
      g.resting = Boolean(info.cooling);
      const changed = !prev || prev.kind !== info.kind || prev.id !== info.id || prev.slug !== info.slug;
      if (changed) {
        if (g.status === 'idle') {
          // Stay on the start screen with the new pick.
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
      const vel = g.pointer ? flickVelocity(g.pal, g.pointer, power, null) : null;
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
      resizeObserver.disconnect();
      intersectionObserver.disconnect();
      gameRef.current = null;
    };
  }, []);

  // Feed the selected card (or starter pal) into the running game.
  useEffect(() => {
    if (activeInfo) gameRef.current?.setCard?.(activeInfo);
  }, [activeInfo]);

  // A "Play this card" click from the card modal selects that owned card.
  useEffect(() => {
    if (playRequest && ownedSet.has(playRequest.id)) setPick({ kind: 'card', id: playRequest.id });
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
  const activeCooldown = isCard ? ownedSel?.cooldown || null : starterCooldown;
  const restingNow = Boolean(activeCooldown);
  const lostRestMs = activeCooldown?.remainingMs || LEVEL_COOLDOWN_MS;

  return (
    <section id="game" className="game" aria-labelledby="game-title">
      <div className="game-head">
        <span className="kicker">Sticker Flick · {stage.name}</span>
        <h2 id="game-title">Flick {selName}.</h2>
        <p className="section-lead">
          Pick a starter pal for base play, or pick a card you own for its strain twist and Home Turf
          bonus. Drag back from your pal and let go. Grab seeds in one flick for combo points. Bank off
          walls, bumpers, boost pads and warp rings for trick points. Drop slowly into the snack bowl.
          Stages 1–{LATE_STAGE - 1} give par + 2 flicks. Stages {LATE_STAGE}–{HOLES.length} give par + 1.
          Each run gives you {STICKER_FLING_LIVES} lives: a failed stage or a stage restart uses one life,
          and the run ends at 0 lives. Restart stage or a new pick replays only this stage and keeps your
          earlier progress.           Owned cards also bring a Signature Move once per stage and earn           Mastery XP
          for a score bonus. A card rests for {COOLDOWN_HOURS} hours after a full {HOLES.length}-stage run
          or after it gains {LEVELS_PER_COOLDOWN} levels. Hologram cards rest half as long.
        </p>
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
              onClick={() => setPick({ kind: 'card', id: spotlightCard.id })}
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
            isCard ? (
              <>
                <strong>{sel.pal}</strong> · card #{pad(sel.id)}{' '}
                {sel.holo && <span className="pick-holo">★ HOLO</span>} · {sel.strain}
                {twist ? ` “${twist.twist}”: ${twist.blurb}` : ''} · Zoomies {sel.stats?.zoomies ?? 5}: flick
                power ×{powerShown.toFixed(2)} · Munchies {sel.stats?.munchies ?? 5}: seeds give{' '}
                {seedShown} points · Mastery Lv {ownedSel.mastery.level}
                {ownedSel.mastery.level > 1 ? ` (+${bonusPctForLevel(ownedSel.mastery.level)}% score)` : ''}
                {activeCooldown ? ` · Resting ${restLabel(activeCooldown.remainingMs)} (no Mastery XP)` : ''}
              </>
            ) : (
              <>
                <strong>{sel.pal}</strong> · starter pal — Zoomies {sel.zoomies}: flick power ×
                {powerShown.toFixed(2)} · Munchies {sel.munchies}: seeds give {seedShown} points
              </>
            )
          ) : (
            'Loading pals…'
          )}
        </span>
        {sel && (
          <div className="bonus-tags">
            {isCard ? (
              <>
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
              </>
            ) : (
              <span className="bonus-tag">
                Starter pal · base rules. Pick a card you own for its Signature Move, strain twist and Mastery.
              </span>
            )}
          </div>
        )}
      </div>

      <div className="pick-row-head">
        <span className="label">Your cards{owned.length ? ` · ${owned.length}` : ''}</span>
        {!owned.length && (
          <span className="pick-row-note">
            No cards in your box yet. Adopt a pal to fill it, or use a starter pal below for base play.
          </span>
        )}
      </div>
      {owned.length > 0 && (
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
                onClick={() => setPick({ kind: 'card', id })}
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
      )}

      <div className="pick-row-head">
        <span className="label">Starter pals · free play</span>
      </div>
      <div className="pal-picker" role="group" aria-label="Pick a starter pal for the stage">
        {starters.map((p) => {
          const until = Number(localRest?.[`starter-${p.slug}`]) || 0;
          const resting = until > clock;
          return (
            <button
              key={p.slug}
              type="button"
              disabled={resting}
              className={`pal-pick ${!isCard && starter && p.slug === starter.slug ? 'is-active' : ''} ${resting ? 'is-resting' : ''}`}
              aria-pressed={Boolean(!isCard && starter && p.slug === starter.slug)}
              title={`${p.name}: Zoomies ${p.zoomies}, Munchies ${p.munchies}${resting ? ` · Resting ${restLabel(until - clock)}` : ''}`}
              onClick={() => setPick({ kind: 'starter', slug: p.slug })}
            >
              <img src={`/game/pals/${p.slug}.png`} alt="" width="46" height="46" draggable="false" />
              <span>{resting ? `${p.name} · ${restLabel(until - clock)}` : p.name}</span>
            </button>
          );
        })}
      </div>

      <div
        className={[
          'signature-bar',
          isCard && move ? 'is-card' : '',
          hud.moveNext ? 'is-active' : '',
          hud.moveUsed && !hud.moveNext ? 'is-used' : '',
        ].filter(Boolean).join(' ')}
      >
        <span className="signature-icon" aria-hidden="true">✦</span>
        <div className="signature-copy">
          <span className="label">Signature move{isCard && move ? ` · ${move.name}` : ''}</span>
          {isCard && move ? (
            <span className="signature-text">
              <strong>{move.name}:</strong> {move.blurb} once per stage.
              {hud.moveNext ? <em> Active: {hud.moveNext}.</em> : hud.moveUsed ? <em> Used this stage.</em> : null}
            </span>
          ) : (
            <span className="signature-text">
              Pick a card you own to unlock its signature move. Starter pals play by base rules.
            </span>
          )}
        </div>
        {isCard && move && (
          <button
            type="button"
            className="btn btn-pink btn-sm signature-btn"
            onClick={onUseMove}
            disabled={!ready || hud.status !== 'playing' || hud.moveUsed}
          >
            {hud.moveUsed ? (hud.moveNext ? 'Move active' : 'Move used') : `Use ${move.name}`}
          </button>
        )}
      </div>

      <div className="stage-chips" aria-label={`Stage ${hole + 1} of ${HOLES.length}: ${stage.name}`}>
        <span className="stage-chip is-on">Stage {hole + 1}/{HOLES.length} · {stage.place}</span>
        <span className="stage-chip">Par {par}</span>
        <span className="stage-chip">{budget} flicks</span>
        {gadgets.map((c) => (
          <span key={c.label} className={`stage-chip ${c.cls}`}>{c.label}</span>
        ))}
      </div>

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

        {ready && restingNow && (hud.status === 'idle' || hud.status === 'rest') && (
          <div className="game-overlay">
            <div className="game-panel game-panel-fail">
              <span className="game-tag">{selName} · resting</span>
              <strong className="game-title">{isCard ? 'Card resting' : 'Pal resting'}</strong>
              <p className="game-tip" aria-live="polite">
                {activeCooldown.reason === 'run'
                  ? `${selName} finished a run and rests for ${restLabel(activeCooldown.remainingMs)} before you can try again.`
                  : `${selName} gained ${activeCooldown.levelsPerCooldown} levels and rests for ${restLabel(activeCooldown.remainingMs)}.`}
                {' '}It cannot earn Mastery XP until the rest ends. Pick another card or starter pal above.
              </p>
            </div>
          </div>
        )}

        {ready && hud.status === 'idle' && !restingNow && (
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
                  {selName} is resting for {restLabel(activeCooldown.remainingMs)}. Pick another card
                  above or a starter pal to start a new run.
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
                over. {selName} rests for {restLabel(lostRestMs)} before you can try again. Pick
                another card above or a starter pal to start a new run.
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
                  {selName} is resting for {restLabel(activeCooldown.remainingMs)}. Pick another card
                  above or a starter pal to start a new run.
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

      <div className="game-bar">
        <p className="game-foot">
          Stage {hole + 1} of {HOLES.length}: {stage.name} — {stage.blurb} 3 stars at par {par}{' '}
          {par === 1 ? 'flick' : 'flicks'} or fewer; you get {budget}. {hud.lives} of{' '}
          {STICKER_FLING_LIVES} lives left. A failed stage or a stage restart uses one life. At 0 lives
          the run ends, and clearing all {HOLES.length} stages also ends the run. Either way that pal rests
          for {COOLDOWN_HOURS} hours. Hologram cards rest half as long.
        </p>
        <div className="game-bar-actions">
          <button
            type="button"
            className="btn btn-ink btn-sm game-sound"
            onClick={onToggleSound}
            aria-pressed={soundOn}
            title="Turn game sounds on or off"
          >
            {soundOn ? 'Sound on' : 'Sound off'}
          </button>
          <button
            type="button"
            className="btn btn-ink btn-sm game-restart"
            onClick={onRestart}
            disabled={!ready || restingNow || hud.status === 'idle' || hud.status === 'rest' || hud.status === 'lost'}
          >
            Restart stage
          </button>
        </div>
      </div>
    </section>
  );
}
