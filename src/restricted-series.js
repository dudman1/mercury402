'use strict';

// FRED series Mercury402 does not serve.
//
// Each ID below carries a third-party copyright notice on its FRED page. FRED's
// terms (https://fred.stlouisfed.org/legal/) do not allow third-party proprietary
// content to be redistributed for commercial use without the data owner's written
// permission, and FRED cannot grant that permission. The named routes for these
// series were retired; this list also stops them being bought through the generic
// /v1/fred/{series_id} route by raw ID.
//
// This is a list of the series Mercury402 used to sell, not a complete list of
// copyrighted series on FRED. The guard in server.js also refuses any series
// whose FRED notes carry a copyright notice.
const RESTRICTED_SERIES = Object.freeze({
  VIXCLS: 'Chicago Board Options Exchange',
  UMCSENT: 'Surveys of Consumers, University of Michigan',
  MICH: 'Surveys of Consumers, University of Michigan',
  CSUSHPINSA: "Standard & Poor's",
  EXHOSLUSM495S: 'National Association of Realtors',
  MORTGAGE30US: 'Freddie Mac',
  CSCICP03USM665S: 'OECD',
  BAMLC0A4CBBB: 'ICE Data Indices',
  BAMLH0A0HYM2: 'ICE Data Indices',
  BAMLC0A3CA: 'ICE Data Indices',
});

// ICE BofA index series IDs on FRED start with BAML. The ones checked carry a
// notice that bars distribution to third parties, so the whole prefix is refused.
const RESTRICTED_PREFIXES = Object.freeze(['BAML']);

// Named routes that were retired. Requests for them get a clear, free answer.
const RETIRED_FRED_SLUGS = Object.freeze([
  'vix', 'consumer-confidence', 'inflation-expectations', 'case-shiller',
  'existing-home-sales', 'mortgage-30y', 'conference-board-ci',
  'bbb-corporate-yield', 'high-yield-spread', 'a-rated-spread',
]);
const RETIRED_SLUG_SET = new Set(RETIRED_FRED_SLUGS);

function isRestrictedSeries(seriesId) {
  const id = String(seriesId || '').toUpperCase();
  if (Object.prototype.hasOwnProperty.call(RESTRICTED_SERIES, id)) return true;
  return RESTRICTED_PREFIXES.some((p) => id.startsWith(p));
}

function isRetiredFredSlug(slug) {
  return RETIRED_SLUG_SET.has(String(slug || '').toLowerCase());
}

module.exports = { RESTRICTED_SERIES, RESTRICTED_PREFIXES, RETIRED_FRED_SLUGS, isRestrictedSeries, isRetiredFredSlug };
