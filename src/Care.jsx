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
  const savedBadges = Array.isArray(care.badges) ? care.badges : [];
  const badges = fresh.badges.map((badge) => {
    const saved = savedBadges.find((item) => item && item.key === badge.key);
    return saved ? { ...badge, ...saved } : badge;
  });
  const pod = { ...fresh.pod, ...(care.pod && typeof care.pod === 'object' ? care.pod : {}) };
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
    pod,
    badges,
    badgeEarned: badges.some((badge) => badge.key === 'care' && badge.earned),
    podBadgeEarned: badges.some((badge) => badge.key === 'pod' && badge.earned),
  };
}

/**
 * Care box for one owned card: bond meter, cooldown, daily rewards and the
 * Care Pal badge. With statusOnly it only shows the meter (the pal pod has
 * its own Poke, Treat and Pet buttons).
 */
export default function CarePanel({ token, care, onCare, statusOnly = false, podMode = false }) {
  const [pending, setPending] = useState(null);
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const summary = liveCare(care, token?.id ?? null, clock);
  const pct = summary.dailyCap ? Math.round((summary.dayPoints / summary.dailyCap) * 100) : 0;
  const badge = summary.badges.find((item) => item.key === 'care');
  const earnedBadges = summary.badges.filter((item) => item.earned);
  const full = summary.pointsLeft <= 0;
  const supporters = Math.max(0, Math.floor(Number(summary.pod.supporters) || 0));
  const podFull =
    podMode &&
    summary.pod.bond >= summary.pod.bondCap &&
    summary.pod.xp >= summary.pod.xpCap &&
    summary.pod.seeds >= summary.pod.seedsCap;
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
    : podMode
      ? podFull
        ? 'Pod head start is full. Care still counts for the Pod Raised badge.'
        : `Poke gives +${summary.rewards.poke.xp} XP. Treat saves ${summary.rewards.treat.seeds} seeds for the first owner. Pet gives bond. Pod care stops at ${summary.pod.xpCap} XP, ${summary.pod.bondCap} bond and ${summary.pod.seedsCap} seeds.`
      : full
        ? 'Daily bond is full. Care still counts for the badge.'
        : badge?.earned
          ? 'Care Pal badge earned on this card.'
          : statusOnly
            ? 'First Poke today gives XP, first Treat gives seeds, first Pet gives extra bond.'
            : `${badge?.hint || 'Poke, treat and pet this card once.'} Badge: ${badge?.label || 'Care Pal'}.`;

  return (
    <div className={`care-panel ${statusOnly ? 'is-status' : ''} ${podMode ? 'is-pod' : ''}`} aria-label="Care for this pal">
      <div className="care-head">
        <span className="care-title">Care</span>
        {earnedBadges.length > 0 && (
          <span className="care-badges">
            {earnedBadges.map((item) => (
              <span className="care-badge" key={item.key}>★ {item.label}</span>
            ))}
          </span>
        )}
      </div>

      <div className="care-meter-row">
        <span>Bond total <strong>{summary.bond}</strong></span>
        <span>Today {summary.dayPoints}/{summary.dailyCap}</span>
      </div>
      <div
        className="meter care-meter"
        role="progressbar"
        aria-label="Bond earned today, resets at midnight UTC"
        aria-valuemin={0}
        aria-valuemax={summary.dailyCap}
        aria-valuenow={summary.dayPoints}
      >
        <div className="meter-fill" style={{ width: `${pct}%` }} />
      </div>
      <p className="care-meter-note">The bar shows today&apos;s bond only. It resets at midnight UTC. Total bond stays on the card.</p>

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

      {podMode && (
        <p className={`care-pod-seeds ${summary.pod.seeds >= summary.pod.seedsCap ? 'is-full' : ''}`}>
          Seeds saved for the first owner: {summary.pod.seeds}/{summary.pod.seedsCap}
        </p>
      )}
      {(podMode || supporters > 0) && (
        <p className="care-supporters">
          {supporters === 0
            ? 'No pals have cared for this one yet.'
            : supporters === 1
              ? '1 pal cared for this one.'
              : `${supporters} pals cared for this one.`}
        </p>
      )}
      <p className={`care-hint ${cooling ? 'is-cooling' : ''}`}>{hint}</p>
    </div>
  );
}
