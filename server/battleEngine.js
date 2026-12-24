import crypto from 'node:crypto';
import {
  GUARD_FACTOR,
  MAX_BATTLE_ROUNDS,
  buildBattleFighter,
  hangoutEdge,
} from '../shared/battle.js';

export { buildBattleFighter };

/** Deterministic random source from a text seed. */
export function seededRng(seedText) {
  const digest = crypto.createHash('sha256').update(String(seedText)).digest();
  let state = digest.readUInt32LE(0) || 1;
  return function rng() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A seeded random source that skips ahead, so a saved battle resumes the same rolls. */
export function seededRngState(seedText, skip = 0) {
  const base = seededRng(seedText);
  for (let i = 0; i < skip; i += 1) base();
  let drawn = 0;
  const rng = () => {
    drawn += 1;
    return base();
  };
  return { rng, drawn: () => drawn };
}

/** Old single-shot simulation, kept for the checks and simple tools. */
export function simulateBattle(player, enemy, rng = () => 0.5) {
  const p = { ...player, hp: player.maxHp };
  const e = { ...enemy, hp: enemy.maxHp };
  const log = [];
  const order = p.speed === e.speed
    ? (rng() < 0.5 ? [p, e] : [e, p])
    : (p.speed > e.speed ? [p, e] : [e, p]);

  const add = (round, actor, text) => {
    log.push({
      round,
      side: actor === p ? 'player' : actor === e ? 'enemy' : 'system',
      text,
      playerHp: p.hp,
      enemyHp: e.hp,
    });
  };

  for (let round = 1; round <= 30 && p.hp > 0 && e.hp > 0; round += 1) {
    for (const attacker of order) {
      const defender = attacker === p ? e : p;
      if (attacker.hp <= 0 || defender.hp <= 0) continue;
      const roll = 0.86 + rng() * 0.28;
      const crit = rng() < attacker.crit;
      const armor = defender.defense * (1 - (attacker.pierce || 0));
      const damage = Math.max(
        1,
        Math.round((attacker.attack * roll - armor * 0.45) * (crit ? 1.5 : 1))
      );
      defender.hp = Math.max(0, defender.hp - damage);
      add(round, attacker, `${attacker.pal} hits ${defender.pal} for ${damage}${crit ? ' (critical!)' : ''}.`);
      if (defender.hp <= 0) {
        add(round, attacker, `${defender.pal} is down!`);
        break;
      }
    }
    for (const healer of [p, e]) {
      if (healer.hp > 0 && healer.hp < healer.maxHp && healer.heal > 0) {
        const healed = Math.min(
          healer.maxHp - healer.hp,
          Math.max(1, Math.round(healer.maxHp * healer.heal))
        );
        healer.hp += healed;
        add(round, healer, `${healer.pal} heals ${healed} HP.`);
      }
    }
  }

  let won = e.hp <= 0 && p.hp > 0;
  if (p.hp > 0 && e.hp > 0) {
    won = p.hp / p.maxHp > e.hp / e.maxHp;
    log.push({
      round: 30,
      side: 'system',
      text: won ? 'Time! Your pal has more HP left.' : 'Time! The AI pal has more HP left.',
      playerHp: p.hp,
      enemyHp: e.hp,
    });
  } else if (p.hp <= 0 && e.hp <= 0) {
    won = false;
  }
  return { won, log, playerHp: p.hp, enemyHp: e.hp };
}

/** Public card view for one fighter (no live HP). */
export function publicFighter(fighter) {
  return {
    tokenId: fighter.tokenId,
    name: fighter.name,
    pal: fighter.pal,
    palSlug: fighter.palSlug,
    strain: fighter.strain,
    hangout: fighter.hangout,
    level: fighter.level,
    move: fighter.move,
    moveKey: fighter.moveKey || null,
    moveText: fighter.moveText || '',
    effect: fighter.effect || null,
    role: fighter.role || null,
    roleKey: fighter.roleKey || null,
    roleFeeds: fighter.roleFeeds || null,
    strainKey: fighter.strainKey || null,
    strainText: fighter.strainText || '',
    homeBonus: Boolean(fighter.homeBonus),
    arena: fighter.arena || null,
    maxHp: fighter.maxHp,
    attack: fighter.attack,
    defense: fighter.defense,
    speed: fighter.speed,
    critPct: fighter.critPct,
  };
}

/** Live copy of one fighter for a battle record. */
export function createFighter(fighter, side) {
  return {
    ...fighter,
    side,
    hp: fighter.maxHp,
    shield: fighter.strainKey === 'shield' ? Math.max(1, Math.round(fighter.maxHp * 0.12)) : 0,
    guard: false,
    moveUsed: false,
    sturdyUsed: false,
    firstHitUsed: false,
    burn: null,
    attackMul: 1,
    defenseMul: 1,
    regenRounds: 0,
    entered: false,
    tally: { damage: 0, crits: 0, heals: 0, dodges: 0 },
  };
}

/** Public view of one live fighter in a battle. */
export function publicBattleFighter(fighter, active) {
  return {
    ...publicFighter(fighter),
    side: fighter.side,
    hp: Math.max(0, fighter.hp),
    shield: Math.max(0, fighter.shield || 0),
    guard: Boolean(fighter.guard),
    burn: fighter.burn ? fighter.burn.rounds : 0,
    moveUsed: Boolean(fighter.moveUsed),
    attackMul: fighter.attackMul || 1,
    regenRounds: fighter.regenRounds || 0,
    active: Boolean(active),
    entered: Boolean(fighter.entered),
    down: fighter.hp <= 0,
  };
}

/** One line under the fighter cards: who moves first and why. */
export function turnOrderNote(player, enemy) {
  if (player.speed === enemy.speed) {
    return `Speed is tied (${player.speed}). Who moves first is a coin flip each round.`;
  }
  return player.speed > enemy.speed
    ? `Your pal moves first: Speed ${player.speed} vs ${enemy.speed}.`
    : `The rival moves first: Speed ${enemy.speed} vs ${player.speed}.`;
}

/** Simple rival AI: Attack most of the time, Guard when low, Move once. */
export function chooseEnemyAction(enemy, rng = () => 0.5) {
  const ratio = enemy.maxHp > 0 ? enemy.hp / enemy.maxHp : 0;
  if (!enemy.moveUsed && enemy.moveKey && (ratio < 0.45 || rng() < 0.3)) return 'move';
  if (ratio < 0.25 && rng() < 0.4) return 'guard';
  if (rng() < 0.15) return 'guard';
  return 'attack';
}

const ACTION_PRIORITY = (act) => {
  if (act.action === 'guard') return 2;
  if (act.action === 'move' && act.actor.moveKey === 'flame') return 1;
  return 0;
};

/**
 * Resolve one round of a battle record in place.
 * Returns true when the battle has ended.
 */
export function resolveRound(record, playerAction, rng = () => 0.5) {
  const round = (record.round || 0) + 1;
  record.round = round;
  const player = record.players[record.playerIndex];
  const enemy = record.enemies[record.enemyIndex];
  if (!player || !enemy) return true;
  if (playerAction !== 'guard' && player.moveKey === null) {
    // Cards without a move simply attack.
    if (playerAction === 'move') playerAction = 'attack';
  }
  if (playerAction === 'move' && player.moveUsed) playerAction = 'attack';
  const enemyAction = chooseEnemyAction(enemy, rng);
  if (enemyAction === 'move' && (enemy.moveUsed || !enemy.moveKey)) enemyAction = 'attack';

  const pushLog = (side, text) => {
    const activeP = record.players[record.playerIndex];
    const activeE = record.enemies[record.enemyIndex];
    record.log.push({
      round,
      side,
      text,
      playerHp: activeP ? Math.max(0, activeP.hp) : 0,
      enemyHp: activeE ? Math.max(0, activeE.hp) : 0,
      playerTokenId: activeP ? activeP.tokenId : null,
      enemyTokenId: activeE ? activeE.tokenId : null,
    });
  };

  const healFighter = (actor, amount, label) => {
    const missing = actor.maxHp - actor.hp;
    const healed = Math.min(missing, Math.max(0, Math.round(amount)));
    if (healed <= 0) return 0;
    actor.hp += healed;
    actor.tally.heals += healed;
    pushLog(actor.side, `${actor.pal} ${label || 'heals'} ${healed} HP.`);
    return healed;
  };

  const applyDamage = (attacker, defender, opts = {}) => {
    const side = attacker.side;
    const power = Number(opts.power) || 1;
    const rollValue = 0.86 + rng() * 0.28;
    const crit = rng() < (attacker.crit || 0);
    if (defender.strainKey === 'dodge' && !opts.noDodge && rng() < 0.12) {
      defender.tally.dodges += 1;
      pushLog(side, `${defender.pal} dodges ${attacker.pal}'s hit!`);
      return 0;
    }
    const pierce = Number(opts.pierce) || 0;
    const edge = hangoutEdge(attacker.hangout, defender.hangout);
    let raw =
      attacker.attack * (attacker.attackMul || 1) * power * rollValue * edge -
      defender.defense * (defender.defenseMul || 1) * (1 - pierce) * 0.45;
    const notes = [];
    let mult = 1;
    if (crit) {
      mult *= attacker.critMult || 1.5;
      notes.push('critical');
    }
    if (attacker.strainKey === 'firstHit' && !attacker.firstHitUsed) {
      mult *= 1.5;
      attacker.firstHitUsed = true;
      notes.push('first hit +50%');
    }
    if (defender.strainKey === 'sturdy' && !defender.sturdyUsed) {
      mult *= 0.5;
      defender.sturdyUsed = true;
      notes.push('first hit halved');
    }
    if (defender.guard && !opts.ignoreGuard) {
      mult *= GUARD_FACTOR;
      defender.guard = false;
      notes.push('guard: half damage');
    }
    if (edge > 1) notes.push('favoured hangout +10%');
    else if (edge < 1) notes.push('unfavoured hangout -10%');
    const damage = Math.max(1, Math.round(raw * mult));
    attacker.tally.damage += damage;
    if (crit) attacker.tally.crits += 1;
    pushLog(
      side,
      `${attacker.pal} hits ${defender.pal} for ${damage}${notes.length ? ` (${notes.join(', ')})` : ''}.`
    );
    let left = damage;
    if (defender.shield > 0) {
      const blocked = Math.min(defender.shield, left);
      defender.shield -= blocked;
      left -= blocked;
      if (blocked > 0) pushLog('system', `${defender.pal}'s shield blocks ${blocked} damage.`);
    }
    defender.hp = Math.max(0, defender.hp - left);
    if (attacker.strainKey === 'burn' && defender.hp > 0) {
      if (!defender.burn) pushLog('system', `${defender.pal} is burning!`);
      defender.burn = { rounds: 2, pct: 0.03 };
    }
    if (defender.hp <= 0) pushLog(side, `${defender.pal} is down!`);
    return damage;
  };

  const performMove = (attacker, defender) => {
    const moveKey = attacker.moveKey;
    const move = attacker.move || 'Signature Move';
    attacker.moveUsed = true;
    pushLog(attacker.side, `${attacker.pal} uses ${move}!`);
    switch (moveKey) {
      case 'heal15':
        healFighter(attacker, attacker.maxHp * 0.15, `uses ${move} and heals`);
        break;
      case 'heal20':
        healFighter(attacker, attacker.maxHp * 0.2, `uses ${move} and heals`);
        break;
      case 'double':
        applyDamage(attacker, defender, { power: 0.75 });
        if (defender.hp > 0) applyDamage(attacker, defender, { power: 0.75 });
        break;
      case 'pierceHit':
        applyDamage(attacker, defender, { power: 1, pierce: 0.5, ignoreGuard: true });
        break;
      case 'guardHeal':
        attacker.guard = true;
        healFighter(attacker, attacker.maxHp * 0.08, `uses ${move} and heals`);
        break;
      case 'heavyHit':
        applyDamage(attacker, defender, { power: 1.3 });
        break;
      case 'shield': {
        const gain = Math.max(1, Math.round(attacker.maxHp * 0.15));
        attacker.shield = (attacker.shield || 0) + gain;
        pushLog(attacker.side, `${attacker.pal} uses ${move} and gains a ${gain} HP shield.`);
        break;
      }
      case 'attackUp':
        attacker.attackMul = (attacker.attackMul || 1) * 1.3;
        pushLog(attacker.side, `${attacker.pal} uses ${move}: attack rises 30% for this fight.`);
        break;
      case 'regen':
        attacker.regenRounds = 3;
        pushLog(attacker.side, `${attacker.pal} uses ${move}: heals 8% HP each round for 3 rounds.`);
        break;
      case 'flame':
        applyDamage(attacker, defender, { power: 1.4 });
        break;
      default:
        applyDamage(attacker, defender, { power: 1 });
    }
  };

  const acts = [
    { actor: player, action: playerAction },
    { actor: enemy, action: enemyAction },
  ].map((act) => ({ ...act, tie: rng(), priority: ACTION_PRIORITY(act) }));
  acts.sort(
    (a, b) =>
      b.priority - a.priority ||
      b.actor.speed - a.actor.speed ||
      a.tie - b.tie
  );

  for (const act of acts) {
    const attacker = act.actor;
    const defender = attacker === player ? enemy : player;
    if (attacker.hp <= 0) continue;
    if (act.action === 'guard') {
      attacker.guard = true;
      pushLog(attacker.side, `${attacker.pal} guards. The next hit will deal half damage.`);
    } else if (act.action === 'move' && attacker.moveKey) {
      performMove(attacker, defender);
    } else {
      applyDamage(attacker, defender);
    }
  }

  // End-of-round status: burn, healing, then guard wears off.
  for (const actor of [player, enemy]) {
    if (actor.hp <= 0) continue;
    if (actor.burn && actor.burn.rounds > 0) {
      const dmg = Math.max(1, Math.round(actor.maxHp * actor.burn.pct));
      actor.hp = Math.max(0, actor.hp - dmg);
      actor.burn.rounds -= 1;
      if (actor.burn.rounds <= 0) actor.burn = null;
      pushLog('system', `${actor.pal} takes ${dmg} burn damage.`);
      if (actor.hp <= 0) {
        pushLog('system', `${actor.pal} is down!`);
        continue;
      }
    }
    if (actor.hp > 0 && actor.hp < actor.maxHp) {
      let pct = 0;
      if (actor.strainKey === 'regen') pct += 0.03;
      if (actor.regenRounds > 0) {
        pct += 0.08;
        actor.regenRounds -= 1;
      }
      if (pct > 0) healFighter(actor, actor.maxHp * pct, 'heals');
    }
    actor.guard = false;
  }

  return finishRound(record, round, pushLog);
}

function sumTally(list) {
  return list.reduce(
    (sum, f) => {
      sum.damage += f.tally?.damage || 0;
      sum.crits += f.tally?.crits || 0;
      sum.heals += f.tally?.heals || 0;
      sum.dodges += f.tally?.dodges || 0;
      return sum;
    },
    { damage: 0, crits: 0, heals: 0, dodges: 0 }
  );
}

function endBattle(record, won, info = {}) {
  record.done = true;
  record.status = 'done';
  record.won = Boolean(won);
  const pTally = sumTally(record.players);
  const eTally = sumTally(record.enemies);
  const hpLeft = record.players.reduce((sum, f) => sum + Math.max(0, f.hp), 0);
  const eHpLeft = record.enemies.reduce((sum, f) => sum + Math.max(0, f.hp), 0);
  const leadPlayer = record.players[0];
  const leadEnemy = record.enemies[0];
  const parts = [];
  if (info.timeOut) parts.push('Time ran out.');
  if (leadPlayer && leadEnemy && leadPlayer.speed !== leadEnemy.speed) {
    const playerFaster = leadPlayer.speed > leadEnemy.speed;
    if (won && playerFaster) parts.push('You were faster.');
    else if (!won && !playerFaster) parts.push('The rival was faster.');
  }
  parts.push(won ? `You won in round ${record.round}.` : `You lost in round ${record.round}.`);
  parts.push(
    `Your side dealt ${pTally.damage} damage${pTally.crits ? ` with ${pTally.crits} critical hit${pTally.crits === 1 ? '' : 's'}` : ''} and healed ${pTally.heals} HP.`
  );
  parts.push(`The rival dealt ${eTally.damage} damage and healed ${eTally.heals} HP.`);
  parts.push(won ? `You finished with ${hpLeft} HP.` : `The rival finished with ${eHpLeft} HP.`);
  record.reason = parts.join(' ');
  return true;
}

function finishRound(record, round, pushLog) {
  const player = record.players[record.playerIndex];
  const enemy = record.enemies[record.enemyIndex];
  const playerDown = player.hp <= 0;
  const enemyDown = enemy.hp <= 0;

  if (!playerDown && !enemyDown) {
    // Each rival gets its own round budget, so long team fights can finish.
    if (round < MAX_BATTLE_ROUNDS * Math.max(1, record.enemies.length)) return false;
    const ratio = (list) =>
      list.reduce((sum, f) => sum + Math.max(0, f.hp), 0) /
      Math.max(1, list.reduce((sum, f) => sum + f.maxHp, 0));
    const won = ratio(record.players) > ratio(record.enemies);
    pushLog(
      'system',
      won ? 'Time! Your side has more HP left.' : 'Time! The rival side has more HP left.'
    );
    return endBattle(record, won, { timeOut: true });
  }

  if (!record.players.some((f) => f.hp > 0)) {
    return endBattle(record, false, {});
  }

  if (enemyDown) {
    record.stagesCleared = (record.stagesCleared || 0) + 1;
    if (!record.enemies.some((f) => f.hp > 0)) {
      return endBattle(record, true, {});
    }
    const nextIndex = record.enemies.findIndex((f, i) => i > record.enemyIndex && f.hp > 0);
    if (nextIndex < 0) return endBattle(record, true, {});
    record.enemyIndex = nextIndex;
    const next = record.enemies[nextIndex];
    next.entered = true;
    pushLog('system', `${enemy.pal} is down! ${next.pal} steps in.`);
  }

  if (playerDown) {
    const nextIndex = record.players.findIndex((f, i) => i > record.playerIndex && f.hp > 0);
    if (nextIndex < 0) return endBattle(record, false, {});
    record.playerIndex = nextIndex;
    const next = record.players[nextIndex];
    next.entered = true;
    pushLog('system', `${player.pal} is down! ${next.pal} steps in.`);
  }

  return false;
}
