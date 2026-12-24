import { useMemo, useState } from 'react';
import { bonusPctForLevel, levelForXp } from './mastery.js';

/**
 * The Sticker Book: all 420 cards in one place.
 * Owned cards show in colour, missing slots stay grey.
 * Sets:
 *   - Gold sticker (7 cards): all 7 strains of one pal in one hangout.
 *   - Big badges: a whole pal (42), a whole strain (60) or a whole hangout (70).
 * Owned cards show their Mastery level from Sticker Flick.
 */

const pad = (n) => String(n).padStart(3, '0');

export default function StickerBook({ tokens, ownedIds = [], heldIds = [], mastery = {}, progress = {}, onSelect }) {
  const [status, setStatus] = useState('owned');
  const [hangoutFilter, setHangoutFilter] = useState('all');
  const ownedSet = useMemo(() => new Set(ownedIds || []), [ownedIds]);
  const heldSet = useMemo(() => new Set(heldIds || []), [heldIds]);

  const data = useMemo(() => {
    const list = tokens || [];
    const palOrder = [];
    const strainOrder = [];
    const hangoutOrder = [];
    const palMeta = new Map();
    const strainMeta = new Map();
    const hangoutMeta = new Map();
    const goldSets = new Map();

    for (const t of list) {
      if (!palMeta.has(t.palSlug)) {
        palMeta.set(t.palSlug, { slug: t.palSlug, name: t.pal, total: 0, owned: 0 });
        palOrder.push(t.palSlug);
      }
      if (!strainMeta.has(t.strain)) {
        strainMeta.set(t.strain, { name: t.strain, hex: t.strainHex, total: 0, owned: 0 });
        strainOrder.push(t.strain);
      }
      if (!hangoutMeta.has(t.hangoutSlug)) {
        hangoutMeta.set(t.hangoutSlug, { slug: t.hangoutSlug, name: t.hangout, hex: t.hangoutHex, total: 0, owned: 0 });
        hangoutOrder.push(t.hangoutSlug);
      }
      const key = `${t.palSlug}|${t.hangoutSlug}`;
      if (!goldSets.has(key)) {
        goldSets.set(key, { key, palSlug: t.palSlug, pal: t.pal, hangoutSlug: t.hangoutSlug, hangout: t.hangout, total: 0, owned: 0 });
      }
      const isOwned = ownedSet.has(t.id);
      const pal = palMeta.get(t.palSlug);
      const strain = strainMeta.get(t.strain);
      const hangout = hangoutMeta.get(t.hangoutSlug);
      const set = goldSets.get(key);
      pal.total += 1;
      strain.total += 1;
      hangout.total += 1;
      set.total += 1;
      if (isOwned) {
        pal.owned += 1;
        strain.owned += 1;
        hangout.owned += 1;
        set.owned += 1;
      }
    }

    const goldList = [...goldSets.values()].map((s) => ({ ...s, complete: s.total > 0 && s.owned >= s.total }));
    const goldCompleteKeys = new Set(goldList.filter((s) => s.complete).map((s) => s.key));
    const palList = palOrder.map((slug) => {
      const b = palMeta.get(slug);
      return { ...b, complete: b.total > 0 && b.owned >= b.total };
    });
    const strainList = strainOrder.map((name) => {
      const b = strainMeta.get(name);
      return { ...b, complete: b.total > 0 && b.owned >= b.total };
    });
    const hangoutList = hangoutOrder.map((slug) => {
      const b = hangoutMeta.get(slug);
      return { ...b, complete: b.total > 0 && b.owned >= b.total };
    });

    const palIdx = new Map(palOrder.map((slug, i) => [slug, i]));
    const strainIdx = new Map(strainOrder.map((name, i) => [name, i]));
    const hangoutIdx = new Map(hangoutOrder.map((slug, i) => [slug, i]));
    const sorted = [...list].sort(
      (a, b) =>
        hangoutIdx.get(a.hangoutSlug) - hangoutIdx.get(b.hangoutSlug) ||
        palIdx.get(a.palSlug) - palIdx.get(b.palSlug) ||
        strainIdx.get(a.strain) - strainIdx.get(b.strain)
    );

    return { list, goldList, goldCompleteKeys, palList, strainList, hangoutList, sorted };
  }, [tokens, ownedSet]);

  const { list, goldList, goldCompleteKeys, palList, strainList, hangoutList, sorted } = data;
  const total = list.length;
  const ownedCount = useMemo(() => list.filter((t) => ownedSet.has(t.id)).length, [list, ownedSet]);
  // Cards held in the wallet but not adopted yet (for example unsold treasury
  // pals) stay visible in full colour, but do not count as owned for play.
  const heldOnlyCount = useMemo(
    () => list.filter((t) => !ownedSet.has(t.id) && heldSet.has(t.id)).length,
    [list, ownedSet, heldSet]
  );
  const goldComplete = goldList.filter((s) => s.complete).length;
  const badgeList = [...palList, ...strainList, ...hangoutList];
  const badgeComplete = badgeList.filter((b) => b.complete).length;

  const filters = [
    { key: 'all', label: 'All', count: total },
    { key: 'owned', label: 'Owned', count: ownedCount },
    { key: 'missing', label: 'Missing', count: total - ownedCount - heldOnlyCount },
  ];

  const ownedByHangout = useMemo(() => {
    const counts = new Map();
    for (const t of list) {
      const row = counts.get(t.hangoutSlug) || { owned: 0, total: 0 };
      row.total += 1;
      if (ownedSet.has(t.id)) row.owned += 1;
      counts.set(t.hangoutSlug, row);
    }
    return counts;
  }, [list, ownedSet]);

  const visible = useMemo(() => {
    return sorted.filter((t) => {
      const owned = ownedSet.has(t.id);
      const held = heldSet.has(t.id);
      if (status === 'owned' && !owned) return false;
      if (status === 'missing' && (owned || held)) return false;
      if (hangoutFilter !== 'all' && t.hangoutSlug !== hangoutFilter) return false;
      return true;
    });
  }, [sorted, status, hangoutFilter, ownedSet, heldSet]);

  return (
    <section id="book" className="book" aria-labelledby="book-title">
      <div className="book-head">
        <div className="book-title">
          <span className="kicker">The Sticker Book</span>
          <h2 id="book-title">Fill the book. 420 slots.</h2>
          <p className="section-lead">
            Cards you own show in full colour. Missing ones stay grey. Play your cards in Sticker
            Flick for their Signature Move, strain twist, Home Turf bonus and Mastery XP. Complete a
            7-card set to earn a gold sticker.
          </p>
        </div>
        <div className="book-progress">
          <div className="book-count">
            <strong>{ownedCount}</strong>
            <span>of {total} cards in your box</span>
          </div>
          <div
            className="meter"
            role="progressbar"
            aria-label="Cards owned"
            aria-valuemin={0}
            aria-valuemax={total}
            aria-valuenow={ownedCount}
          >
            <div className="meter-fill" style={{ width: `${total ? (ownedCount / total) * 100 : 0}%` }} />
          </div>
          <span className="book-progress-note">
            ★ {goldComplete} of {goldList.length} gold stickers · {badgeComplete} of {badgeList.length} big badges
          </span>
        </div>
      </div>

      <div className="book-tools">
        <div className="tabs" role="tablist" aria-label="Filter book by status">
          {filters.map((item) => (
            <button
              key={item.key}
              type="button"
              role="tab"
              aria-selected={status === item.key}
              className={`tab ${status === item.key ? 'is-active' : ''}`}
              onClick={() => setStatus(item.key)}
            >
              {item.label} <span className="tab-count">{item.count}</span>
            </button>
          ))}
        </div>
        <div className="chip-row book-chips" role="group" aria-label="Filter book by hangout">
          <button
            type="button"
            className={`chip-btn ${hangoutFilter === 'all' ? 'is-active' : ''}`}
            aria-pressed={hangoutFilter === 'all'}
            onClick={() => setHangoutFilter('all')}
          >
            All hangouts
          </button>
          {hangoutList.map((hangout) => {
            const row = ownedByHangout.get(hangout.slug) || { owned: 0, total: 0 };
            return (
              <button
                key={hangout.slug}
                type="button"
                className={`chip-btn ${hangoutFilter === hangout.slug ? 'is-active' : ''}`}
                aria-pressed={hangoutFilter === hangout.slug}
                onClick={() => setHangoutFilter(hangout.slug)}
              >
                <i style={{ backgroundColor: hangout.hex }} aria-hidden="true" />
                {hangout.name} <span className="tab-count">{row.owned}/{row.total}</span>
              </button>
            );
          })}
        </div>
      </div>

      {visible.length === 0 ? (
        <div className="empty-state">
          {status === 'owned' ? (
            <>
              <h3>No cards in your box yet.</h3>
              <p>Adopt a random pal, or connect the wallet that holds your cards.</p>
            </>
          ) : (
            <>
              <h3>Nothing missing here.</h3>
              <p>Try another hangout, or switch the filter.</p>
            </>
          )}
          <button
            type="button"
            className="btn btn-ink btn-sm"
            onClick={() => {
              setStatus('all');
              setHangoutFilter('all');
            }}
          >
            Show all slots
          </button>
        </div>
      ) : (
        <div className="book-grid">
          {visible.map((t) => {
            const isOwned = ownedSet.has(t.id);
            const isHeld = !isOwned && heldSet.has(t.id);
            const isGold = goldCompleteKeys.has(`${t.palSlug}|${t.hangoutSlug}`);
            const cardMastery = levelForXp(mastery?.[t.id] || 0);
            const careBadge = isOwned && Boolean(progress?.[t.id]?.care?.badgeEarned);
            const podBadge = isOwned && Boolean(progress?.[t.id]?.care?.podBadgeEarned);
            const badgeNote = `${careBadge ? ' · Care Pal badge' : ''}${podBadge ? ' · Pod Raised badge' : ''}`;
            const stateNote = isOwned
              ? `in your box · Mastery Lv ${cardMastery.level}${badgeNote}`
              : isHeld
                ? 'held in wallet · not adopted yet'
                : 'missing';
            return (
              <button
                key={t.id}
                type="button"
                className={`book-tile ${isOwned ? 'is-owned' : isHeld ? 'is-held' : 'is-missing'} ${isGold ? 'is-gold' : ''}`}
                onClick={() => onSelect(t.id)}
                title={`#${pad(t.id)} ${t.pal} · ${t.strain} · ${t.hangout} — ${stateNote}`}
                aria-label={`#${pad(t.id)} ${t.pal}, ${t.strain}, ${t.hangout}, ${isOwned ? `owned, Mastery level ${cardMastery.level}${badgeNote}` : isHeld ? 'held in wallet, not adopted yet' : 'missing'}`}
              >
                <img
                  src={t.thumb || `/thumbs/${pad(t.id)}.jpg`}
                  alt=""
                  width="160"
                  height="160"
                  loading="lazy"
                  decoding="async"
                  draggable="false"
                />
                {t.holo && <span className="book-tile-holo" aria-hidden="true">H</span>}
                {isHeld && <span className="book-tile-held">HELD</span>}
                {isOwned && isGold && <span className="book-tile-gold" aria-hidden="true">★</span>}
                {podBadge && (
                  <span className="book-tile-pod" title="Pod Raised badge" aria-label="Pod Raised badge">
                    P
                  </span>
                )}
                {careBadge && (
                  <span className="book-tile-care" title="Care Pal badge" aria-label="Care Pal badge">
                    ♥
                  </span>
                )}
                {isOwned && (
                  <span className={`book-tile-lv ${cardMastery.level > 1 ? 'is-up' : ''}`}>
                    Lv {cardMastery.level}{cardMastery.level > 1 ? ` · +${bonusPctForLevel(cardMastery.level)}%` : ''}
                  </span>
                )}
                <span className="book-tile-num">#{pad(t.id)}</span>
              </button>
            );
          })}
        </div>
      )}

      <p className="book-foot">
        Tap any slot to open the card. Owned cards show their Mastery level. Showing {visible.length} of {total} slots.
      </p>

      <div className="book-sets">
        <div className="set-panel">
          <div className="set-panel-head">
            <span className="label">Gold stickers · 7 cards each</span>
            <span className="set-panel-note">
              All 7 strains of one pal in one hangout. Any card from a gold set gets +2 points per
              seed in play.
            </span>
          </div>
          <div className="gold-grid">
            {goldList.map((s) => (
              <div
                key={s.key}
                className={`gold-cell ${s.complete ? 'is-gold' : ''}`}
                title={`${s.pal} in ${s.hangout}: ${s.owned} of ${s.total} strains`}
              >
                <strong>{s.pal}</strong>
                <span>{s.hangout}</span>
                <em>{s.complete ? '★ GOLD' : `${s.owned}/${s.total}`}</em>
              </div>
            ))}
          </div>
        </div>

        <div className="set-panel">
          <div className="set-panel-head">
            <span className="label">Big badges</span>
            <span className="set-panel-note">Own a whole line to earn the big badge.</span>
          </div>
          <div className="badge-cols">
            <div className="badge-col">
              <span className="label">Gold Pal · 42 cards</span>
              {palList.map((b) => (
                <div key={b.slug} className={`badge-row ${b.complete ? 'is-gold' : ''}`}>
                  <span>{b.name}</span>
                  <em>{b.complete ? '★ GOLD' : `${b.owned}/${b.total}`}</em>
                </div>
              ))}
            </div>
            <div className="badge-col">
              <span className="label">Gold Strain · 60 cards</span>
              {strainList.map((b) => (
                <div key={b.name} className={`badge-row ${b.complete ? 'is-gold' : ''}`}>
                  <span><i style={{ backgroundColor: b.hex }} aria-hidden="true" />{b.name}</span>
                  <em>{b.complete ? '★ GOLD' : `${b.owned}/${b.total}`}</em>
                </div>
              ))}
            </div>
            <div className="badge-col">
              <span className="label">Gold Hangout · 70 cards</span>
              {hangoutList.map((b) => (
                <div key={b.slug} className={`badge-row ${b.complete ? 'is-gold' : ''}`}>
                  <span><i style={{ backgroundColor: b.hex }} aria-hidden="true" />{b.name}</span>
                  <em>{b.complete ? '★ GOLD' : `${b.owned}/${b.total}`}</em>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
