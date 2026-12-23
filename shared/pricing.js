/**
 * Toke Pals price ladder, shared by the server and the browser.
 *
 * The first 5% of the collection (21 of 420 pals) costs 5 ALGO.
 * Each next 5% group costs 1 ALGO more, up to 24 ALGO for the last group.
 */
export const SALE_BASE_PRICE_MICRO_ALGOS = 5_000_000;
export const SALE_STEP_PRICE_MICRO_ALGOS = 1_000_000;
export const SALE_GROUP_PERCENT = 5;

/** Pals in one price group. 5% of 420 is 21. */
export function saleGroupSize(total) {
  const count = Math.max(0, Math.floor(Number(total) || 0));
  return Math.max(1, Math.ceil((count * SALE_GROUP_PERCENT) / 100));
}

/** Price and ladder position for the next pal, based on confirmed real sales. */
export function salePriceInfo(
  rawSold,
  total = 420,
  basePriceMicroAlgos = SALE_BASE_PRICE_MICRO_ALGOS,
  stepPriceMicroAlgos = SALE_STEP_PRICE_MICRO_ALGOS
) {
  const count = Math.max(0, Math.floor(Number(total) || 0));
  const sold = Math.min(count, Math.max(0, Math.floor(Number(rawSold) || 0)));
  const groupSize = saleGroupSize(count);
  const groups = Math.max(1, Math.ceil(count / groupSize));
  const lastGroup = groups - 1;
  const groupIndex = Math.min(lastGroup, Math.max(0, Math.floor(sold / groupSize)));
  const base = Math.max(0, Math.floor(Number(basePriceMicroAlgos) || 0));
  const step = Math.max(0, Math.floor(Number(stepPriceMicroAlgos) || 0));
  const priceMicroAlgos = base + groupIndex * step;
  const maxPriceMicroAlgos = base + lastGroup * step;
  const groupEnd = Math.min(count, (groupIndex + 1) * groupSize);
  const leftAtPrice = sold >= count ? 0 : Math.max(0, groupEnd - sold);
  const nextPriceMicroAlgos =
    sold >= count || groupIndex >= lastGroup
      ? null
      : Math.min(maxPriceMicroAlgos, priceMicroAlgos + step);
  return {
    sold,
    total: count,
    groupSize,
    groups,
    groupIndex,
    groupPercent: SALE_GROUP_PERCENT,
    basePriceMicroAlgos: base,
    stepPriceMicroAlgos: step,
    priceMicroAlgos,
    priceAlgo: priceMicroAlgos / 1_000_000,
    nextPriceMicroAlgos,
    nextPriceAlgo: nextPriceMicroAlgos === null ? null : nextPriceMicroAlgos / 1_000_000,
    leftAtPrice,
    maxPriceMicroAlgos,
    maxPriceAlgo: maxPriceMicroAlgos / 1_000_000,
  };
}
