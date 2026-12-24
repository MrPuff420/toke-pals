import crypto from 'node:crypto';
import { ROYAL_MAX_ROUNDS } from '../shared/royal.js';

/** Deterministic random source for one Royal week, so a retry gives the same fight. */
export function royalRngFor(weekKey) {
  const digest = crypto.createHash('sha256').update(`toke-pals:royal:${weekKey}`).digest();
  let state = digest.readUInt32LE(0) || 1;
  return function rng() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Run one Battle Royal for all entered cards. Every round, living cards act
 * in speed order and hit a random living rival. Healers heal after the round.
 * The last card standing is 1st; the rest are ranked by when they fall.
 */
export function simulateRoyal(contestants, rng = () => 0.5, maxRounds = ROYAL_MAX_ROUNDS) {
  const random = typeof rng === 'function' ? rng : () => 0.5;
  const list = (Array.isArray(contestants) ? contestants : []).map((contestant) => {
    const maxHp = Math.max(1, Math.floor(Number(contestant.maxHp) || 1));
    return {
      ...contestant,
      maxHp,
      hp: maxHp,
      damageDealt: 0,
      eliminatedRound: null,
    };
  });
  const livingCount = () => list.reduce((count, card) => count + (card.hp > 0 ? 1 : 0), 0);
  let roundsPlayed = 0;

  for (let round = 1; round <= maxRounds && livingCount() > 1; round += 1) {
    roundsPlayed = round;
    const order = list
      .filter((card) => card.hp > 0)
      .map((card) => ({ card, tie: random() }))
      .sort(
        (a, b) =>
          Number(b.card.speed) - Number(a.card.speed) ||
          a.tie - b.tie ||
          Number(a.card.tokenId) - Number(b.card.tokenId) ||
          String(a.card.address || '').localeCompare(String(b.card.address || ''))
      )
      .map((item) => item.card);

    for (const attacker of order) {
      if (attacker.hp <= 0) continue;
      if (livingCount() <= 1) break;
      const targets = list.filter((card) => card.hp > 0 && card !== attacker);
      if (!targets.length) break;
      const target = targets[Math.min(targets.length - 1, Math.floor(random() * targets.length))];
      const roll = 0.86 + random() * 0.28;
      const crit = random() < (Number(attacker.crit) || 0);
      const armor = (Number(target.defense) || 0) * (1 - (Number(attacker.pierce) || 0));
      const damage = Math.max(
        1,
        Math.round(((Number(attacker.attack) || 1) * roll - armor * 0.45) * (crit ? 1.5 : 1))
      );
      const actual = Math.min(target.hp, damage);
      target.hp = Math.max(0, target.hp - damage);
      attacker.damageDealt += actual;
      if (target.hp <= 0 && target.eliminatedRound === null) target.eliminatedRound = round;
    }

    for (const healer of list) {
      if (healer.hp > 0 && healer.hp < healer.maxHp && (Number(healer.heal) || 0) > 0) {
        const healed = Math.min(
          healer.maxHp - healer.hp,
          Math.max(1, Math.round(healer.maxHp * healer.heal))
        );
        healer.hp += healed;
      }
    }
  }

  const survivors = list
    .filter((card) => card.hp > 0)
    .sort(
      (a, b) =>
        b.hp / b.maxHp - a.hp / a.maxHp ||
        b.damageDealt - a.damageDealt ||
        Number(b.level) - Number(a.level) ||
        Number(a.tokenId) - Number(b.tokenId) ||
        String(a.address || '').localeCompare(String(b.address || ''))
    );
  const fallen = list
    .filter((card) => card.hp <= 0)
    .sort(
      (a, b) =>
        Number(b.eliminatedRound || 0) - Number(a.eliminatedRound || 0) ||
        b.damageDealt - a.damageDealt ||
        Number(b.level) - Number(a.level) ||
        Number(a.tokenId) - Number(b.tokenId) ||
        String(a.address || '').localeCompare(String(b.address || ''))
    );

  return {
    roundsPlayed,
    standings: [...survivors, ...fallen].map((card, index) => ({
      place: index + 1,
      address: card.address,
      tokenId: card.tokenId,
      name: card.name,
      pal: card.pal,
      level: card.level,
      hpLeft: card.hp,
      maxHp: card.maxHp,
      hpLeftPct: Math.round((card.hp / card.maxHp) * 100),
      damageDealt: card.damageDealt,
      eliminatedRound: card.eliminatedRound,
      roundsSurvived: card.eliminatedRound === null ? roundsPlayed : card.eliminatedRound,
    })),
  };
}
