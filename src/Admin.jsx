import { useEffect, useState } from 'react';

const pad = (n) => String(n).padStart(3, '0');

function shortAddress(address, head = 6, tail = 4) {
  if (!address) return '';
  return `${address.slice(0, head)}…${address.slice(-tail)}`;
}

function formatAlgo(micro) {
  if (micro === null || micro === undefined) return '—';
  const value = Number(micro) / 1_000_000;
  return value.toLocaleString('en-US', { maximumFractionDigits: 4 });
}

function formatNumber(value) {
  if (value === null || value === undefined) return '—';
  return Number(value).toLocaleString('en-US');
}

function formatTokenAmount(raw, decimals) {
  const places = Math.max(0, Number(decimals) || 0);
  const value = Number(raw) / 10 ** places;
  if (!Number.isFinite(value)) return '—';
  return value.toLocaleString('en-US', { maximumFractionDigits: Math.min(6, places) });
}

function formatDate(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return '—';
  }
}

function Stat({ label, value, note = null }) {
  return (
    <div className="admin-stat">
      <dt>{label}</dt>
      <dd>
        {value}
        {note && <span className="admin-stat-note">{note}</span>}
      </dd>
    </div>
  );
}

export default function AdminPanel({ config }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    fetch('/api/admin/overview', { cache: 'no-store' })
      .then(async (response) => {
        let payload = null;
        try {
          payload = await response.json();
        } catch {
          payload = null;
        }
        if (!response.ok) {
          throw new Error(payload?.error?.message || 'The admin overview could not load.');
        }
        return payload;
      })
      .then((payload) => {
        if (!live) return;
        setData(payload);
        setLoading(false);
      })
      .catch((err) => {
        if (!live) return;
        setError(err.message || 'The admin overview could not load.');
        setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [tick]);

  const explorer = config?.network?.explorerBase || null;
  const collection = data?.collection;
  const games = data?.games;
  const royal = games?.royal;
  const treasury = data?.treasury;
  const soldPct =
    collection && collection.total > 0
      ? Math.round((collection.sold / collection.total) * 1000) / 10
      : 0;
  const otherAssets = (treasury?.assets || []).filter((asset) => asset.label === 'Other asset');

  return (
    <section className="admin" aria-labelledby="admin-title">
      <div className="battle-head leader-head">
        <span className="kicker">Treasury admin</span>
        <h2 id="admin-title">Collection, games and treasury.</h2>
        <p className="section-lead">
          Live numbers from the ledger and the treasury wallet. Only the connected treasury wallet sees
          this tab.
        </p>
        <button
          type="button"
          className="btn btn-ink btn-sm leader-refresh"
          onClick={() => setTick((n) => n + 1)}
          disabled={loading}
        >
          {loading ? 'Loading…' : 'Refresh'}
        </button>
      </div>

      {error && (
        <div className="notice notice-error battle-notice" role="alert">
          {error}
        </div>
      )}

      {!error && loading && !data && <p className="leader-empty">Loading the admin overview…</p>}

      {data && (
        <>
          <p className="admin-updated">
            Updated {formatDate(data.updatedAt)} · {data.network}
          </p>
          <div className="admin-grid">
            <div className="leader-panel" aria-labelledby="admin-collection-title">
              <h3 id="admin-collection-title">Collection</h3>
              <dl className="admin-stats">
                <Stat
                  label="Adopted"
                  value={`${formatNumber(collection.sold)} / ${formatNumber(collection.total)}`}
                  note={`${soldPct}% sold`}
                />
                <Stat label="Still in the box" value={formatNumber(collection.remaining)} />
                <Stat
                  label="Price now"
                  value={`${formatAlgo(collection.priceMicroAlgos)} ALGO`}
                  note={
                    collection.nextPriceMicroAlgos
                      ? `Next: ${formatAlgo(collection.nextPriceMicroAlgos)} ALGO`
                      : 'Top price reached'
                  }
                />
                <Stat
                  label="Sale state"
                  value={
                    collection.soldOut
                      ? 'Sold out'
                      : collection.inProgress
                        ? 'Purchase in progress'
                        : 'Open'
                  }
                />
                <Stat
                  label="Minted to treasury"
                  value={`${formatNumber(collection.mintedCount)} / ${formatNumber(collection.total)}`}
                  note={`${formatNumber(treasury?.palNftsHeld ?? 0)} pal NFTs held`}
                />
                <Stat label="Holder wallets" value={formatNumber(collection.holders)} />
                <Stat
                  label="Latest adoption"
                  value={
                    collection.latestSale
                      ? `#${pad(collection.latestSale.token)} · ${formatAlgo(collection.latestSale.priceMicroAlgos)} ALGO`
                      : 'None yet'
                  }
                  note={
                    collection.latestSale
                      ? `${shortAddress(collection.latestSale.owner)} · ${formatDate(collection.latestSale.mintedAt)}`
                      : null
                  }
                />
              </dl>
            </div>

            <div className="leader-panel" aria-labelledby="admin-games-title">
              <h3 id="admin-games-title">Games</h3>
              <dl className="admin-stats">
                <Stat
                  label="Ranked cards"
                  value={formatNumber(games.rankedCards)}
                  note={`${formatNumber(games.totalXp)} total XP`}
                />
                <Stat
                  label="Battle record"
                  value={`${formatNumber(games.totalWins)}W · ${formatNumber(games.totalLosses)}L`}
                />
                <Stat
                  label="Cards cared for"
                  value={formatNumber(games.caredCards)}
                  note={`${formatNumber(games.careBadges)} Care Pal badges`}
                />
                <Stat
                  label="Cards cared in the pod"
                  value={formatNumber(games.podCaredCards)}
                  note={`${formatNumber(games.podBadges)} Pod Raised badges`}
                />
                <Stat
                  label="Seeds held by wallets"
                  value={formatNumber(games.seedTotal)}
                  note={`${formatNumber(games.seedWallets)} wallets with seeds`}
                />
                <Stat
                  label="Seeds paid from awards"
                  value={formatNumber(games.paidSeeds)}
                  note={`${formatNumber(games.awardCount)} awards`}
                />
                <Stat
                  label="Weekly Royal entries"
                  value={royal ? `${formatNumber(royal.entryCount)}` : '—'}
                  note={
                    royal
                      ? `${royal.weekKey} · locks ${formatDate(royal.lockAt)}`
                      : 'Royal data not ready'
                  }
                />
                {royal && (
                  <Stat
                    label="Royal top prize"
                    value={`${formatNumber(royal.prizes?.[0] ?? 0)} seeds`}
                    note={`Pays out at ${formatNumber(royal.minEntries)}+ entries`}
                  />
                )}
              </dl>
            </div>

            <div className="leader-panel" aria-labelledby="admin-treasury-title">
              <h3 id="admin-treasury-title">Treasury holdings</h3>
              {treasury?.error && <p className="admin-warn">{treasury.error}</p>}
              <dl className="admin-stats">
                <Stat
                  label="Treasury wallet"
                  value={
                    treasury?.address ? (
                      explorer ? (
                        <a
                          href={`${explorer}/address/${treasury.address}/`}
                          target="_blank"
                          rel="noreferrer"
                          title={treasury.address}
                        >
                          {shortAddress(treasury.address)}
                        </a>
                      ) : (
                        <span title={treasury.address}>{shortAddress(treasury.address)}</span>
                      )
                    ) : (
                      'Not set'
                    )
                  }
                />
                <Stat
                  label="ALGO balance"
                  value={
                    treasury?.balanceMicroAlgos !== null && treasury?.balanceMicroAlgos !== undefined
                      ? `${formatAlgo(treasury.balanceMicroAlgos)} ALGO`
                      : '—'
                  }
                  note={
                    treasury?.spendableMicroAlgos !== null && treasury?.spendableMicroAlgos !== undefined
                      ? `${formatAlgo(treasury.spendableMicroAlgos)} ALGO spendable`
                      : null
                  }
                />
                <Stat
                  label="HSED seed tokens"
                  value={formatTokenAmount(treasury?.seedBalance ?? 0, treasury?.seedDecimals)}
                  note={`ASA #${treasury?.seedAssetId ?? config?.seeds?.assetId ?? '—'}`}
                />
                <Stat
                  label="Pal NFTs held"
                  value={`${formatNumber(treasury?.palNftsHeld ?? 0)}`}
                  note="Unsold minted pals"
                />
                <Stat
                  label="Other assets held"
                  value={formatNumber(otherAssets.length)}
                />
              </dl>
              {otherAssets.length > 0 && (
                <ul className="admin-asset-list">
                  {otherAssets.map((asset) => (
                    <li key={asset.assetId}>
                      <span>ASA #{asset.assetId}</span>
                      <strong>{formatNumber(asset.amount)}</strong>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
