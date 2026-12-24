import { useState } from 'react';
import { CARE_ACTIONS, careSummary } from '../shared/care.js';

const LABELS = { poke: 'Poke', treat: 'Treat', pet: 'Pet' };

/** Merge saved care with the current UTC day, so rewards reset at midnight UTC. */
function liveCare(care, tokenId) {
  const fresh = careSummary(null, Date.now(), tokenId);
  if (!care || typeof care !== 'object') return fresh;
  const today = care.day === fresh.day;
  const dayPoints = today ? Math.max(0, Math.min(care.dailyCap ?? fresh.dailyCap, Math.floor(Number(care.dayPoints) || 0))) : 0;
  const dailyCap = Math.max(1, Math.floor(Number(care.dailyCap) || fresh.dailyCap));
  const dayActions = {};
  const used = {};
  const rewards = {};
  for (const action of CARE_ACTIONS) {
    dayActions[action] = today ? Boolean(care.dayActions?.[action]) : false;
    used[action] = Boolean(care.used?.[action]);
    rewards[action] = care.rewards?.[action] || fresh.rewards[action];
  }
  const badges = Array.isArray(care.badges) && care.badges.length ? care.badges : fresh.badges;
  return {
    ...fresh,
    ...care,
    tokenId,
    bond: Math.max(0, Math.floor(Number(care.bond) || 0)),
    dailyCap,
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
 * Care box for one owned card: bond meter, daily rewards and the Care Pal
 * badge. With statusOnly it only shows the meter (the pal pod has its own
 * Poke, Treat and Pet buttons).
 */
export default function CarePanel({ token, care, onCare, statusOnly = false }) {
  const [pending, setPending] = useState(null);
  const summary = liveCare(care, token?.id ?? null);
  const pct = summary.dailyCap ? Math.round((summary.dayPoints / summary.dailyCap) * 100) : 0;
  const badge = summary.badges.find((item) => item.key === 'care');
  const full = summary.pointsLeft <= 0;

  const press = async (action) => {
    if (statusOnly || pending || !onCare || !token) return;
    setPending(action);
    try {
      await onCare(token.id, action);
    } finally {
      setPending(null);
    }
  };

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

      {statusOnly ? (
        <p className="care-hint">
          {full
            ? 'Daily bond is full. Care still counts for the badge.'
            : badge?.earned
              ? 'Care Pal badge earned on this card.'
              : 'Press Poke, Treat and Pet each day. First press today gives small XP.'}
        </p>
      ) : (
        <>
          <div className="care-actions">
            {CARE_ACTIONS.map((action) => {
              const reward = summary.rewards[action];
              const done = summary.dayActions[action];
              const bits = [];
              if (reward.seeds > 0) bits.push(`+${reward.seeds} seed${reward.seeds === 1 ? '' : 's'}`);
              if (reward.xp > 0) bits.push(`+${reward.xp} XP`);
              return (
                <button
                  key={action}
                  type="button"
                  className={`care-btn care-${action} ${done ? 'is-used' : ''}`}
                  onClick={() => press(action)}
                  disabled={Boolean(pending)}
                >
                  <strong>{pending === action ? '…' : LABELS[action]}</strong>
                  <span>{done ? 'Done today' : `${bits.join(' · ')} first today`}</span>
                  <em>+{reward.bond} bond</em>
                </button>
              );
            })}
          </div>
          <p className="care-hint">
            {full
              ? 'Daily bond is full. Care still counts for the badge.'
              : badge?.earned
                ? 'Care Pal badge earned on this card.'
                : `${badge?.hint || 'Poke, treat and pet this card once.'} Badge: ${badge?.label || 'Care Pal'}.`}
          </p>
        </>
      )}
    </div>
  );
}
