/**
 * Sticker Flick: stage data and top-down slingshot physics.
 *
 * All distances are in logical pixels. The board is LOGICAL_W wide; the
 * height follows the board shape (about 630 on a 16:9 desktop board, up to
 * 1991 on a 9:16 phone board). Flick speed and slow-down scale with the
 * playfield area, so shots feel the same on every board size.
 */

export const LOGICAL_W = 1120;
export const ARENA_PAD = 26;
export const PAL_R = 32;
export const SEED_R = 17;
export const GOLDEN_R = 21;
export const BOWL_R = 54;
export const FRICTION = 600; // px/s^2 of steady slow-down
export const MAX_PULL = 120; // px of drag for full power
export const MAX_SPEED = 1180; // px/s at full power
export const STOP_SPEED = 22; // px/s, below this the pal stops
export const WALL_BOUNCE = 0.8;
export const BUMPER_BOUNCE = 0.85;
export const SPINNER_BOUNCE = 1.12;
export const BOOST_PUSH = 620; // px/s added by a boost pad
export const BOOST_WIDTH = 60;
export const SPEED_CAP = 1500;
export const STICKY_DRAG = 4.5; // friction multiplier inside a syrup puddle
export const PORTAL_R = 30;
export const PORTAL_COOLDOWN = 0.5;
export const FLICK_BUDGET_EXTRA = 2; // early stages: flicks allowed = par + 2
export const LATE_BUDGET_EXTRA = 1; // late stages: flicks allowed = par + 1
export const LATE_STAGE = 7; // stage 7 and up are late stages (1-based)
export const COMBO_CAP = 6;

/** Trick points: bank shots, bumpers, spinners, warps. Golden seed is a 3x seed. */
export const TRICK = { bank: 5, bumper: 10, spinner: 15, warp: 10, golden: 3 };

/**
 * Signature moves: every pal has one active move that owned cards can use
 * once per stage. The engine reads these by pal slug.
 */
export const SIGNATURE_MOVES = {
  budling: { name: 'Frost Nap', blurb: '+1 flick' },
  'doobie-dog': { name: 'Tail Chase', blurb: 'next flick grabs seeds from farther away' },
  'bong-buddy': { name: 'Glass Glint', blurb: 'wider snack bowl this stage' },
  'gummy-bear': { name: 'Jelly Squish', blurb: 'next flick ignores sticky syrup' },
  'pizza-pal': { name: 'Cheese Pull', blurb: 'the bowl pulls your pal in on the next flick' },
  shroomie: { name: 'Glow Nap', blurb: 'next flick seeds give 2× points' },
  'blunt-buddy': { name: 'Wrap Roll', blurb: 'next flick keeps full speed off walls' },
  'munchies-mug': { name: 'Cocoa Splash', blurb: 'stage points ×1.5 for the rest of this stage' },
  'puff-cloud': { name: 'Soft Rain', blurb: 'combo cap rises to ×8 this stage' },
  'lil-lighter': { name: 'Flame Flick', blurb: 'next flick has +50% power' },
};

export function signatureMoveFor(slug) {
  return SIGNATURE_MOVES[slug] || null;
}

/** One look for each hangout; every stage in that hangout shares it. */
const THEMES = {
  'couch-fort': {
    floor: 'rgba(26, 15, 56, 0.56)',
    pattern: 'dots',
    patternColour: 'rgba(255, 255, 255, 0.09)',
    accent: 'rgba(198, 242, 90, 0.55)',
    bumper: '#ff7fb2',
    stripe: '#ffd35c',
    bowl: '#4a2f7a',
  },
  'arcade-alley': {
    floor: 'rgba(20, 12, 62, 0.58)',
    pattern: 'grid',
    patternColour: 'rgba(94, 234, 255, 0.16)',
    accent: 'rgba(94, 234, 255, 0.6)',
    bumper: '#ff5fa2',
    stripe: '#5eeaff',
    bowl: '#1f2a7a',
  },
  'beach-fire': {
    floor: 'rgba(64, 28, 44, 0.52)',
    pattern: 'waves',
    patternColour: 'rgba(255, 211, 92, 0.17)',
    accent: 'rgba(255, 211, 92, 0.6)',
    bumper: '#ff9a3c',
    stripe: '#fff0b8',
    bowl: '#8a3a2a',
  },
  'secret-garden': {
    floor: 'rgba(10, 40, 34, 0.56)',
    pattern: 'fireflies',
    patternColour: 'rgba(174, 255, 170, 0.34)',
    accent: 'rgba(123, 242, 168, 0.6)',
    bumper: '#b45cf0',
    stripe: '#ffd35c',
    bowl: '#1f5a4a',
  },
  'star-van': {
    floor: 'rgba(14, 22, 54, 0.58)',
    pattern: 'stars',
    patternColour: 'rgba(200, 216, 255, 0.34)',
    accent: 'rgba(155, 184, 255, 0.6)',
    bumper: '#5ee0d0',
    stripe: '#ffd35c',
    bowl: '#2a2f7a',
  },
  'cloud-nine': {
    floor: 'rgba(58, 52, 128, 0.5)',
    pattern: 'clouds',
    patternColour: 'rgba(255, 255, 255, 0.14)',
    accent: 'rgba(255, 211, 92, 0.65)',
    bumper: '#ff8fd0',
    stripe: '#fff0b8',
    bowl: '#5a4aa8',
  },
};

/**
 * Twelve stages: two per hangout. The first is the hangout's welcome hole;
 * the second is a trick hole with gadgets.
 *
 * Positions are fractions of the arena (0..1, x right / y down).
 * bumpers: [x, y, radius] or [x, y, radius, 'spin']
 * boosts:  [x, y, directionDegrees, length]  (0 = right, 90 = down, -90 = up)
 * sticky:  [x, y, radius]  (syrup puddles that kill your speed)
 * portals: [[x, y], [x, y]]  (two linked warp rings)
 * golden:  [x, y]  (a golden seed worth 3x)
 */
export const HOLES = [
  {
    name: 'Couch Fort',
    place: 'Couch Fort',
    slug: 'couch-fort',
    blurb: 'A soft couch, a warm lamp and two bouncy cushions.',
    par: 1,
    pal: [0.16, 0.78],
    bowl: [0.82, 0.24],
    bumpers: [[0.5, 0.48, 38], [0.72, 0.66, 30]],
    seeds: [[0.38, 0.62], [0.55, 0.46], [0.69, 0.33], [0.3, 0.42], [0.56, 0.76], [0.86, 0.52]],
    golden: [0.26, 0.22],
  },
  {
    name: 'Pillow Pit',
    place: 'Couch Fort',
    slug: 'couch-fort',
    blurb: 'Ride the springy pillow pad for a free speed burst.',
    par: 1,
    pal: [0.12, 0.62],
    bowl: [0.86, 0.28],
    bumpers: [[0.52, 0.2, 38], [0.74, 0.56, 30]],
    boosts: [[0.42, 0.58, -18, 130]],
    sticky: [[0.3, 0.86, 36]],
    seeds: [[0.26, 0.56], [0.4, 0.56], [0.58, 0.46], [0.72, 0.36], [0.18, 0.32], [0.54, 0.76], [0.9, 0.6]],
    golden: [0.82, 0.76],
  },
  {
    name: 'Arcade Alley',
    place: 'Arcade Alley',
    slug: 'arcade-alley',
    blurb: 'Neon signs, arcade cabinets and a glossy floor.',
    par: 2,
    pal: [0.5, 0.8],
    bowl: [0.84, 0.16],
    bumpers: [[0.62, 0.5, 46], [0.32, 0.44, 36], [0.46, 0.18, 30, 'spin']],
    sticky: [[0.78, 0.7, 44]],
    seeds: [[0.5, 0.55], [0.7, 0.34], [0.24, 0.66], [0.36, 0.26], [0.56, 0.72], [0.82, 0.5]],
    golden: [0.2, 0.2],
  },
  {
    name: 'High Score',
    place: 'Arcade Alley',
    slug: 'arcade-alley',
    blurb: 'Spinners kick you away fast. Use them for extra points.',
    par: 2,
    pal: [0.12, 0.82],
    bowl: [0.88, 0.16],
    bumpers: [[0.42, 0.62, 40, 'spin'], [0.68, 0.66, 34, 'spin'], [0.52, 0.36, 36], [0.26, 0.42, 30], [0.84, 0.44, 30, 'spin']],
    sticky: [[0.34, 0.84, 36], [0.82, 0.8, 40]],
    seeds: [[0.28, 0.66], [0.5, 0.52], [0.68, 0.4], [0.78, 0.26], [0.14, 0.56], [0.4, 0.78], [0.86, 0.58], [0.62, 0.82]],
    golden: [0.2, 0.24],
  },
  {
    name: 'Beach Bonfire',
    place: 'Beach Bonfire',
    slug: 'beach-fire',
    blurb: 'Sunset waves, warm sand and a crackling fire.',
    par: 2,
    pal: [0.2, 0.8],
    bowl: [0.8, 0.18],
    bumpers: [[0.4, 0.36, 46], [0.6, 0.36, 46], [0.56, 0.66, 32, 'spin']],
    sticky: [[0.76, 0.58, 40]],
    seeds: [[0.5, 0.56], [0.33, 0.68], [0.67, 0.64], [0.12, 0.4], [0.86, 0.56], [0.62, 0.84], [0.24, 0.28]],
    golden: [0.84, 0.8],
  },
  {
    name: 'Low Tide',
    place: 'Beach Bonfire',
    slug: 'beach-fire',
    blurb: 'Sticky syrup puddles stop you dead. Go around them.',
    par: 2,
    pal: [0.5, 0.86],
    bowl: [0.14, 0.18],
    bumpers: [[0.72, 0.36, 42], [0.4, 0.16, 30]],
    boosts: [[0.72, 0.8, -90, 120]],
    sticky: [[0.4, 0.6, 60], [0.52, 0.34, 52], [0.72, 0.56, 38]],
    seeds: [[0.26, 0.7], [0.14, 0.48], [0.24, 0.28], [0.8, 0.66], [0.62, 0.8], [0.38, 0.24]],
    golden: [0.86, 0.8],
  },
  {
    name: 'Secret Garden',
    place: 'Secret Garden',
    slug: 'secret-garden',
    blurb: 'Glowing mushrooms, fireflies and quiet grass.',
    par: 2,
    pal: [0.82, 0.78],
    bowl: [0.16, 0.2],
    bumpers: [[0.5, 0.5, 52], [0.3, 0.64, 36], [0.72, 0.26, 34, 'spin']],
    boosts: [[0.36, 0.8, 0, 130]],
    sticky: [[0.8, 0.42, 38]],
    seeds: [[0.66, 0.64], [0.47, 0.3], [0.27, 0.35], [0.14, 0.62], [0.38, 0.46], [0.86, 0.2]],
    golden: [0.9, 0.86],
  },
  {
    name: 'Rabbit Hole',
    place: 'Secret Garden',
    slug: 'secret-garden',
    blurb: 'Flick into one glowing ring to pop out of the other.',
    par: 1,
    pal: [0.12, 0.8],
    bowl: [0.88, 0.18],
    bumpers: [[0.6, 0.66, 38], [0.3, 0.38, 34, 'spin'], [0.86, 0.6, 32]],
    portals: [[0.36, 0.7], [0.68, 0.3]],
    sticky: [[0.76, 0.52, 38]],
    seeds: [[0.24, 0.74], [0.52, 0.5], [0.78, 0.26], [0.14, 0.44], [0.46, 0.84], [0.62, 0.16]],
    golden: [0.9, 0.84],
  },
  {
    name: 'Star Van',
    place: 'Star Van',
    slug: 'star-van',
    blurb: 'A little van packed with bumpers, sticky spots and seeds.',
    par: 2,
    pal: [0.14, 0.82],
    bowl: [0.52, 0.44],
    bumpers: [[0.3, 0.22, 36], [0.78, 0.2, 38, 'spin'], [0.84, 0.72, 40], [0.52, 0.86, 34], [0.86, 0.44, 30, 'spin']],
    boosts: [[0.18, 0.62, -90, 110]],
    sticky: [[0.32, 0.62, 46], [0.66, 0.28, 40], [0.12, 0.38, 38]],
    seeds: [[0.32, 0.62], [0.66, 0.28], [0.72, 0.56], [0.14, 0.6], [0.48, 0.64], [0.86, 0.86], [0.26, 0.42]],
    golden: [0.46, 0.16],
  },
  {
    name: 'Warp Drive',
    place: 'Star Van',
    slug: 'star-van',
    blurb: 'Warp across the sky, then catch the boost lane to the bowl.',
    par: 2,
    pal: [0.1, 0.18],
    bowl: [0.88, 0.86],
    bumpers: [[0.52, 0.5, 38, 'spin'], [0.76, 0.4, 34, 'spin'], [0.82, 0.18, 30, 'spin']],
    portals: [[0.36, 0.28], [0.66, 0.7]],
    boosts: [[0.5, 0.86, 0, 120]],
    sticky: [[0.82, 0.6, 44], [0.24, 0.56, 40], [0.54, 0.3, 36]],
    seeds: [[0.2, 0.26], [0.28, 0.3], [0.42, 0.72], [0.76, 0.8], [0.14, 0.52], [0.62, 0.44], [0.86, 0.34], [0.42, 0.24]],
    golden: [0.2, 0.84],
  },
  {
    name: 'Cloud Nine',
    place: 'Cloud Nine',
    slug: 'cloud-nine',
    blurb: 'A fluffy cloud packed with rings, pads and seeds.',
    par: 2,
    pal: [0.5, 0.84],
    bowl: [0.5, 16 / 100],
    bumpers: [[0.34, 0.52, 42], [0.66, 0.52, 42], [0.5, 0.7, 30], [0.16, 0.32, 34, 'spin'], [0.84, 0.32, 34, 'spin']],
    boosts: [[0.08, 0.56, -90, 100], [0.92, 0.56, -90, 100]],
    portals: [[0.14, 0.8], [0.86, 0.8]],
    sticky: [[0.2, 0.68, 40], [0.8, 0.68, 40]],
    seeds: [[0.2, 0.68], [0.8, 0.68], [0.5, 0.36], [0.34, 0.32], [0.66, 0.32], [0.5, 0.54], [0.28, 0.82], [0.72, 0.82]],
    golden: [0.9, 0.88],
  },
  {
    name: 'Final Flick',
    place: 'Cloud Nine',
    slug: 'cloud-nine',
    blurb: 'Every trick in one hole: boost lanes, spinners, syrup and rings.',
    par: 2,
    pal: [0.5, 0.88],
    bowl: [0.5, 0.1],
    bumpers: [[0.5, 0.7, 30], [0.3, 0.44, 40, 'spin'], [0.7, 0.44, 40, 'spin'], [0.3, 0.2, 32, 'spin'], [0.7, 0.2, 32, 'spin'], [0.16, 0.86, 30, 'spin'], [0.78, 0.86, 28, 'spin'], [0.36, 0.14, 26, 'spin']],
    portals: [[0.38, 0.7], [0.62, 0.7]],
    sticky: [[0.5, 0.32, 50], [0.5, 0.52, 40], [0.26, 0.62, 38], [0.74, 0.62, 38]],
    boosts: [[0.08, 0.64, -90, 120], [0.92, 0.64, -90, 120]],
    seeds: [[0.34, 0.78], [0.12, 0.56], [0.2, 0.3], [0.8, 0.3], [0.26, 0.78], [0.74, 0.78], [0.56, 0.6], [0.44, 0.66]],
    golden: [0.86, 0.84],
  },
];

for (const hole of HOLES) {
  hole.theme = THEMES[hole.slug];
}

/**
 * Strain twists: each of the seven strains changes one rule of the flick.
 * Fields: power (flick speed), friction, wall (wall bounce), bumper (bumper
 * bounce), seedBonus (extra points per seed), bowlPlus (bowl grab radius).
 */
export const STRAIN_TWISTS = {
  'Green Kush': {
    twist: 'Sticky Stop',
    blurb: 'grippy floor, flicks stop sooner',
    friction: 1.4,
  },
  'Purple Haze': {
    twist: 'Floaty Slide',
    blurb: 'slippery floor, flicks slide farther',
    friction: 0.72,
  },
  'Golden Diesel': {
    twist: 'Golden Touch',
    blurb: 'every seed gives +3 points',
    seedBonus: 3,
  },
  'Blue Dream': {
    twist: 'Cool Bounce',
    blurb: 'walls bounce back harder',
    wall: 0.95,
  },
  'Pink Runtz': {
    twist: 'Big Bounce',
    blurb: 'bumpers launch you back harder',
    bumper: 1.05,
  },
  'White Widow': {
    twist: 'Wide Bowl',
    blurb: 'the snack bowl grabs from farther away',
    bowlPlus: 18,
  },
  'Red Dragon': {
    twist: 'Hot Shot',
    blurb: 'flicks fly faster but slow quicker',
    power: 1.2,
    friction: 1.15,
  },
};

export function twistForStrain(name) {
  return STRAIN_TWISTS[name] || null;
}

export const PAL_SLUGS = [
  'budling', 'doobie-dog', 'bong-buddy', 'gummy-bear', 'pizza-pal',
  'shroomie', 'blunt-buddy', 'munchies-mug', 'puff-cloud', 'lil-lighter',
];

/** Card stats: Zoomies scales flick speed, Munchies sets seed points. */
export function powerForZoomies(zoomies) {
  return 1 + 0.05 * (zoomies - 5); // 2 -> 0.85x, 10 -> 1.25x
}

export function seedPointsForMunchies(munchies) {
  return 5 + munchies; // 2 -> 7, 10 -> 15
}

/** Flicks allowed on a stage before it fails and must be retried. */
export function flickBudget(stage) {
  const late = HOLES.indexOf(stage) >= LATE_STAGE - 1;
  return stage.par + (late ? LATE_BUDGET_EXTRA : FLICK_BUDGET_EXTRA);
}

export function arenaFor(viewH) {
  return { x: ARENA_PAD, y: ARENA_PAD, w: LOGICAL_W - ARENA_PAD * 2, h: viewH - ARENA_PAD * 2 };
}

/** Old 960x540 board arena: the baseline for flick speed on larger fields. */
const BASE_ARENA_W = 960 - ARENA_PAD * 2;
const BASE_ARENA_H = 540 - ARENA_PAD * 2;

/** Speed and slow-down scale for a playfield: 1 at the old size, more on bigger boards. */
export function fieldScaleFor(arena) {
  const area = Math.max(1, arena.w * arena.h);
  const scale = Math.sqrt(area / (BASE_ARENA_W * BASE_ARENA_H));
  return Math.max(1, Math.min(2.4, scale));
}

/** Place one stage's pal, bowl, gadgets and seeds for the given arena size. */
export function layoutHole(holeIndex, arena) {
  const hole = HOLES[holeIndex];
  const at = ([nx, ny]) => ({ x: arena.x + nx * arena.w, y: arena.y + ny * arena.h });
  return {
    pal: at(hole.pal),
    bowl: at(hole.bowl),
    bumpers: hole.bumpers.map(([nx, ny, r, kind]) => ({ ...at([nx, ny]), r, kind: kind || 'bump' })),
    seeds: hole.seeds.map((c) => ({ ...at(c), taken: false })),
    golden: hole.golden ? { ...at(hole.golden), taken: false } : null,
    boosts: (hole.boosts || []).map(([nx, ny, deg, len]) => {
      const angle = (deg * Math.PI) / 180;
      return { ...at([nx, ny]), dx: Math.cos(angle), dy: Math.sin(angle), halfLen: len / 2, w: BOOST_WIDTH, angle, used: false };
    }),
    sticky: (hole.sticky || []).map(([nx, ny, r]) => ({ ...at([nx, ny]), r })),
    portals: (hole.portals || []).map(at),
    portalCool: 0,
  };
}

/** Launch velocity for a slingshot pull: drag away from the pal, release to go. */
export function flickVelocity(pal, pointer, power = 1, twist = null, scale = 1) {
  const dx = pal.x - pointer.x;
  const dy = pal.y - pointer.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 10) return null;
  const pull = Math.min(dist, MAX_PULL);
  const speed = (pull / MAX_PULL) * MAX_SPEED * scale * power * (twist?.power ?? 1);
  return { vx: (dx / dist) * speed, vy: (dy / dist) * speed, pull };
}

export function starsFor(flicks, par) {
  if (flicks <= par) return 3;
  if (flicks <= par + 1) return 2;
  return 1;
}

/**
 * Advance a sliding pal by dt seconds. Mutates pal {x, y, vx, vy} and the
 * one-use flags on layout gadgets (seeds, golden, boosts, portals).
 * `twist` is an optional strain twist from STRAIN_TWISTS.
 * `mods` is an optional signature-move set: ignoreSticky, wallBounce,
 * bowlPlus, seedGrab and bowlPull.
 * Returns events for this step:
 *   bounces: [{x, y, kind}]   seeds: [...]   golden: seed | null
 *   boosts: [{x, y}]   sticky: bool   warps: [{from, to}]
 *   cleared: bool   stopped: bool
 */
export function stepPal(pal, layout, arena, dt, twist = null, mods = null) {
  const events = {
    bounces: [], seeds: [], golden: null, boosts: [], sticky: false, warps: [], cleared: false, stopped: false,
  };
  const scale = fieldScaleFor(arena);
  const friction = FRICTION * scale * (twist?.friction ?? 1);
  const boostPush = BOOST_PUSH * scale;
  const speedCap = SPEED_CAP * scale;
  const wallBounce = mods?.wallBounce ?? twist?.wall ?? WALL_BOUNCE;
  const bumperBounce = twist?.bumper ?? BUMPER_BOUNCE;
  const bowlR = BOWL_R + (twist?.bowlPlus ?? 0) + (mods?.bowlPlus ?? 0);
  const seedGrab = mods?.seedGrab ?? 0;
  const bowlPull = mods?.bowlPull ?? 0;
  const ignoreSticky = Boolean(mods?.ignoreSticky);
  const subs = 2;
  const h = dt / subs;
  if (layout.portalCool > 0) layout.portalCool = Math.max(0, layout.portalCool - dt);
  for (let s = 0; s < subs; s += 1) {
    const sp = Math.hypot(pal.vx, pal.vy);
    if (sp === 0) return events;

    const inSyrup = !ignoreSticky && (layout.sticky || []).some((q) => Math.hypot(q.x - pal.x, q.y - pal.y) < q.r);
    if (inSyrup) events.sticky = true;

    const next = Math.max(0, sp - friction * (inSyrup ? STICKY_DRAG : 1) * h);
    if (next < STOP_SPEED) {
      pal.vx = 0;
      pal.vy = 0;
      events.stopped = true;
      if (Math.hypot(layout.bowl.x - pal.x, layout.bowl.y - pal.y) < bowlR - 8) events.cleared = true;
      return events;
    }
    const k = next / sp;
    pal.vx *= k;
    pal.vy *= k;
    let prevX = pal.x;
    let prevY = pal.y;
    pal.x += pal.vx * h;
    pal.y += pal.vy * h;

    // Arena walls.
    const left = arena.x + PAL_R;
    const right = arena.x + arena.w - PAL_R;
    const top = arena.y + PAL_R;
    const bottom = arena.y + arena.h - PAL_R;
    if (pal.x < left) {
      pal.x = left;
      if (pal.vx < 0) {
        pal.vx = -pal.vx * wallBounce;
        events.bounces.push({ x: arena.x, y: pal.y, kind: 'wall' });
      }
    } else if (pal.x > right) {
      pal.x = right;
      if (pal.vx > 0) {
        pal.vx = -pal.vx * wallBounce;
        events.bounces.push({ x: arena.x + arena.w, y: pal.y, kind: 'wall' });
      }
    }
    if (pal.y < top) {
      pal.y = top;
      if (pal.vy < 0) {
        pal.vy = -pal.vy * wallBounce;
        events.bounces.push({ x: pal.x, y: arena.y, kind: 'wall' });
      }
    } else if (pal.y > bottom) {
      pal.y = bottom;
      if (pal.vy > 0) {
        pal.vy = -pal.vy * wallBounce;
        events.bounces.push({ x: pal.x, y: arena.y + arena.h, kind: 'wall' });
      }
    }

    // Round cushion bumpers and spinners.
    for (const b of layout.bumpers) {
      const dx = pal.x - b.x;
      const dy = pal.y - b.y;
      const min = b.r + PAL_R;
      const d2 = dx * dx + dy * dy;
      if (d2 >= min * min) continue;
      const d = Math.sqrt(d2) || 0.001;
      const nx = dx / d;
      const ny = dy / d;
      pal.x = b.x + nx * min;
      pal.y = b.y + ny * min;
      const vn = pal.vx * nx + pal.vy * ny;
      if (vn < 0) {
        const spin = b.kind === 'spin';
        const bounce = spin ? Math.max(bumperBounce, SPINNER_BOUNCE) : bumperBounce;
        pal.vx -= (1 + bounce) * vn * nx;
        pal.vy -= (1 + bounce) * vn * ny;
        events.bounces.push({ x: b.x + nx * b.r, y: b.y + ny * b.r, kind: spin ? 'spin' : 'bumper' });
      }
    }

    // Boost pads: one free speed burst along the pad per flick.
    for (const b of layout.boosts || []) {
      if (b.used) continue;
      const rx = pal.x - b.x;
      const ry = pal.y - b.y;
      const along = rx * b.dx + ry * b.dy;
      const across = -rx * b.dy + ry * b.dx;
      if (Math.abs(along) > b.halfLen + PAL_R * 0.45 || Math.abs(across) > b.w / 2) continue;
      b.used = true;
      let nvx = pal.vx + b.dx * boostPush;
      let nvy = pal.vy + b.dy * boostPush;
      const ns = Math.hypot(nvx, nvy);
      if (ns > speedCap) {
        nvx = (nvx / ns) * speedCap;
        nvy = (nvy / ns) * speedCap;
      }
      pal.vx = nvx;
      pal.vy = nvy;
      events.boosts.push({ x: b.x, y: b.y });
    }

    // Linked warp portals.
    if (layout.portals && layout.portals.length === 2 && layout.portalCool <= 0) {
      for (let i = 0; i < 2; i += 1) {
        const a = layout.portals[i];
        if (Math.hypot(a.x - pal.x, a.y - pal.y) >= PORTAL_R) continue;
        const b = layout.portals[1 - i];
        const spNow = Math.hypot(pal.vx, pal.vy) || 1;
        pal.x = b.x + (pal.vx / spNow) * (PORTAL_R + PAL_R * 0.5);
        pal.y = b.y + (pal.vy / spNow) * (PORTAL_R + PAL_R * 0.5);
        pal.x = Math.min(right, Math.max(left, pal.x));
        pal.y = Math.min(bottom, Math.max(top, pal.y));
        prevX = pal.x;
        prevY = pal.y;
        layout.portalCool = PORTAL_COOLDOWN;
        events.warps.push({ from: a, to: b });
        break;
      }
    }

    // Seeds are picked up on contact.
    for (const c of layout.seeds) {
      if (c.taken) continue;
      if (Math.hypot(c.x - pal.x, c.y - pal.y) < PAL_R * 0.8 + SEED_R + seedGrab) {
        c.taken = true;
        events.seeds.push(c);
      }
    }
    if (layout.golden && !layout.golden.taken) {
      if (Math.hypot(layout.golden.x - pal.x, layout.golden.y - pal.y) < PAL_R * 0.8 + GOLDEN_R + seedGrab) {
        layout.golden.taken = true;
        events.golden = layout.golden;
      }
    }

    // Snack bowl: any pal that reaches the bowl drops in. Check the whole
    // step so a fast pal cannot skip across the opening between substeps.
    const bowlCatchR = bowlR - 8;
    const segX = pal.x - prevX;
    const segY = pal.y - prevY;
    const segLen2 = segX * segX + segY * segY;
    const toBowlX = layout.bowl.x - prevX;
    const toBowlY = layout.bowl.y - prevY;
    const along = segLen2 > 0 ? Math.max(0, Math.min(1, (toBowlX * segX + toBowlY * segY) / segLen2)) : 0;
    const closestX = prevX + segX * along;
    const closestY = prevY + segY * along;
    const bowlDist = Math.hypot(layout.bowl.x - closestX, layout.bowl.y - closestY);
    if (bowlDist <= bowlCatchR) {
      pal.x = layout.bowl.x;
      pal.y = layout.bowl.y;
      pal.vx = 0;
      pal.vy = 0;
      events.stopped = true;
      events.cleared = true;
      return events;
    }
    const bdx = layout.bowl.x - pal.x;
    const bdy = layout.bowl.y - pal.y;
    const bd = Math.hypot(bdx, bdy);
    if (bd < bowlR + 6 + bowlPull) {
      const inv = 1 / (bd || 1);
      pal.vx = (pal.vx + bdx * inv * 1500 * scale * h) * 0.92;
      pal.vy = (pal.vy + bdy * inv * 1500 * scale * h) * 0.92;
    }
  }
  return events;
}
