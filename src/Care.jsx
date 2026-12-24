import { useEffect, useState } from 'react';
import { CARE_ACTIONS, careRestLabel, careSummary } from '../shared/care.js';

const LABELS = { poke: 'Poke', treat: 'Treat', pet: 'Pet' };

/** Merge saved care with the current UTC day and cooldown clock. */
function liveCare(care, tokenId, clock) {
  const fresh = careSummary(null, clock, tokenId);
  if (!care || typeof care !== 'object') return fresh;
  const today = care.day === fresh.day;
  const dailyCap = Math.max(1, Math.floor(Number(care.dailyCap) || fresh.dailyCap));
  const dayPoints = today ? Math.max(0, Math.min(dailyCap, Math.floor(Number(care.dayPoints) || 0))) : 0;
  const dayActions = {};
  const used = {};
  const rewards = {};
  for (const action of CARE_ACTIONS) {
    dayActions[action] = today ? Boolean(care.dayActions?.[action]) : false;
    used[action] = Boolean(care.used?.[action]);
    const reward = care.rewards?.[action];
    rewards[action] = reward
      ? { ...fresh.rewards[action], ...reward }
      : fresh.rewards[action];
  }
  const badges = Array.isArray(care.badges) && care.badges.length ? care.badges : fresh.badges;
  return {
    ...fresh,
    ...care,
    tokenId,
    bond: Math.max(0, Math.floor(Number(care.bond) || 0)),
    dailyCap,
    cooldownMs: Math.max(0, Math.floor(Number(care.cooldownMs) || fresh.cooldownMs)),
    cooldownUntil: Math.max(0, Math.floor(Number(care.cooldownUntil) || 0)),
    day: fresh.day,
    dayPoints,
    pointsLeft: Math.max(0, dailyCap - dayPoints),
    dayActions,
    used,
    rewards,
    daySeeds: today ? Math.max(0, Math.floor(Number(care.daySeeds) || 0)) : 0,
    dayXp: today ? Math.max(0, Math.floor(Number(care.dayXp) || 0)) : 0,
    badges,
    badgeEarned: badges.some((badge) => badge.key === 'care' && badge.earned),
  };
}

/**
 * Care box for one owned card: bond meter, cooldown, daily rewards and the
 * Care Pal badge. With statusOnly it only shows the meter (the pal pod has
 * its own Poke, Treat and Pet buttons).
 */
export default function CarePanel({ token, care, onCare, statusOnly = false }) {
  const [pending, setPending] = useState(null);
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const summary = liveCare(care, token?.id ?? null, clock);
  const pct = summary.dailyCap ? Math.round((summary.dayPoints / summary.dailyCap) * 100) : 0;
  const badge = summary.badges.find((item) => item.key === 'care');
  const full = summary.pointsLeft <= 0;
  const cooldownLeft = Math.max(0, summary.cooldownUntil - clock);
  const cooling = cooldownLeft > 0;

  const press = async (action) => {
    if (statusOnly || pending || cooling || !onCare || !token) return;
    setPending(action);
    try {
      await onCare(token.id, action);
      setClock(Date.now());
    } finally {
      setPending(null);
    }
  };

  const hint = cooling
    ? `This pal is cozy. Next care in ${careRestLabel(cooldownLeft)}.`
    : full
      ? 'Daily bond is full. Care still counts for the badge.'
      : badge?.earned
        ? 'Care Pal badge earned on this card.'
        : statusOnly
          ? 'First Poke today gives XP, first Treat gives seeds, first Pet gives extra bond.'
          : `${badge?.hint || 'Poke, treat and pet this card once.'} Badge: ${badge?.label || 'Care Pal'}.`;

  return (
    <div className={`care-panel ${statusOnly ? 'is-status' : ''}`} aria-label="Care for this pal">
      <div className="care-head">
        <span className="care-title">Care</span>
        {badge?.earned && <span className="care-badge">★ {badge.label}</span>}
      </div>

      <div className="care-meter-row">
        <span>Bond <strong>{summary.bond}</strong></span>
        <span>Today {summary.dayPoints}/{summary.dailyCap}</span>
      </div>
      <div
        className="meter care-meter"
        role="progressbar"
        aria-label="Daily bond"
        aria-valuemin={0}
        aria-valuemax={summary.dailyCap}
        aria-valuenow={summary.dayPoints}
      >
        <div className="meter-fill" style={{ width: `${pct}%` }} />
      </div>

      {!statusOnly && (
        <div className="care-actions">
          {CARE_ACTIONS.map((action) => {
            const reward = summary.rewards[action];
            const done = summary.dayActions[action];
            const bits = [];
            if (reward.seeds > 0) bits.push(`+${reward.seeds} seed${reward.seeds === 1 ? '' : 's'}`);
            if (reward.xp > 0) bits.push(`+${reward.xp} XP`);
            if (reward.bonusBond > 0) bits.push(`+${reward.bonusBond} bond`);
            return (
              <button
                key={action}
                type="button"
                className={`care-btn care-${action} ${done ? 'is-used' : ''}`}
                onClick={() => press(action)}
                disabled={Boolean(pending) || cooling}
              >
                <strong>{pending === action ? '…' : LABELS[action]}</strong>
                {cooling ? (
                  <span className="care-btn-timer">{careRestLabel(cooldownLeft)}</span>
                ) : (
                  <span>{done ? 'Done today' : `${bits.join(' · ')} first today`}</span>
                )}
                <em>+{reward.bond} bond</em>
              </button>
            );
          })}
        </div>
      )}

      <p className={`care-hint ${cooling ? 'is-cooling' : ''}`}>{hint}</p>
    </div>
  );
}
