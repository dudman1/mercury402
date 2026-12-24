// Probability of a US recession 12 months ahead, from the Treasury yield curve.
// Estrella and Trubin, "The Yield Curve as a Leading Indicator: Some Practical
// Issues", Current Issues in Economics and Finance 12(5), Federal Reserve Bank of
// New York, 2006: P = F(-0.6045 - 0.7374 * spread), F = standard normal CDF.
// spread = monthly average 10-year constant maturity rate (GS10) minus the
// 3-month secondary market bill rate (TB3MS) on a bond-equivalent basis.
const ALPHA = -0.6045;
const BETA = -0.7374;
const CITATION = 'Estrella and Trubin (2006), Federal Reserve Bank of New York, Current Issues 12(5)';

// Footnote 4 of the paper: discount yield to bond-equivalent yield, in percent.
function bondEquivalent(discountPct) {
  const d = discountPct / 100;
  return (100 * 365 * d) / (360 - 91 * d);
}

// Standard normal CDF, Abramowitz and Stegun 26.2.17 (error below 1e-7).
function normalCdf(z) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const poly = t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const upper = (Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI)) * poly;
  return z >= 0 ? 1 - upper : upper;
}

function recessionProbabilityPct(spreadPct) {
  return parseFloat((100 * normalCdf(ALPHA + BETA * spreadPct)).toFixed(1));
}

// Mercury402's own cut-offs, not part of the published model.
function riskLevel(probabilityPct) {
  if (probabilityPct >= 60) return 'high';
  return probabilityPct >= 30 ? 'moderate' : 'low';
}

module.exports = { ALPHA, BETA, CITATION, bondEquivalent, normalCdf, recessionProbabilityPct, riskLevel };
