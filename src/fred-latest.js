// FRED marks a missing observation with "." and daily series publish one on every
// market holiday. These helpers keep that marker out of paid responses.

const LOOKBACK = 10; // rows to scan back for a reported value

function isReported(obs) {
  return Boolean(obs) && obs.value !== '.' && obs.value !== '' && Number.isFinite(Number(obs.value));
}

// A request for the single latest observation, with no date bounds.
function isLatestQuery(params) {
  const p = params || {};
  return p.sort_order === 'desc' && Number(p.limit) === 1 && !p.observation_start && !p.observation_end;
}

function widenLatestQuery(params) {
  return isLatestQuery(params) ? { ...params, limit: LOOKBACK } : params;
}

// Newest reported observation only, with its own date.
function keepLatestReported(data) {
  return { ...data, observations: (data.observations || []).filter(isReported).slice(0, 1) };
}

// Latest date reported by both series. Inputs are newest first.
function latestCommon(obsA, obsB) {
  const b = new Map((obsB || []).filter(isReported).map((o) => [o.date, Number(o.value)]));
  const hit = (obsA || []).find((o) => isReported(o) && b.has(o.date));
  return hit ? { date: hit.date, a: Number(hit.value), b: b.get(hit.date) } : null;
}

// Change from the same month a year earlier, in percent. Null when either month
// is missing: a shorter window must never be labelled year over year.
function yearOverYear(observations) {
  const latest = (observations || []).find(isReported);
  if (!latest) return null;
  const target = `${Number(latest.date.slice(0, 4)) - 1}${latest.date.slice(4)}`;
  const prior = observations.find((o) => o.date === target);
  if (!isReported(prior)) return null;
  return { date: latest.date, value: parseFloat(((Number(latest.value) / Number(prior.value) - 1) * 100).toFixed(2)) };
}

module.exports = { LOOKBACK, isReported, isLatestQuery, widenLatestQuery, keepLatestReported, latestCommon, yearOverYear };
