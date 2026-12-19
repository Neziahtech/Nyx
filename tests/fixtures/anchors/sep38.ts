/**
 * Synthetic SEP-0038 Anchor RFQ (Quotes) fixtures.
 *
 * Models SEP-0038 §GET /price and §POST /quote.
 *
 * IMPORTANT: All SEP-38 fixtures here are explicitly labelled DRAFT / INDICATIVE
 * (`_fixtureStatus: "draft-indicative"`, `indicative: true`) so client tests
 * cannot treat them as firm, executable quotes.
 */

import { MOCK_ASSET_ISSUER } from "./constants";

const SYNTHETIC_STELLAR_ASSET = `stellar:USDTEST:${MOCK_ASSET_ISSUER}`;
const SYNTHETIC_FIAT_ASSET = "iso4217:USD";

/**
 * SEP-0038 §GET /price (indicative price — draft fixture, NOT a firm quote)
 */
export const SEP38_INDICATIVE_PRICE_DRAFT = {
  _fixtureStatus: "draft-indicative" as const,
  indicative: true as const,
  total_price: "1.02",
  price: "1.00",
  sell_amount: "102.00",
  buy_amount: "100.00",
  fee: {
    total: "2.00",
    asset: SYNTHETIC_FIAT_ASSET,
  },
} as const;

/**
 * SEP-0038 §POST /quote (draft/indicative quote shape — NOT a firm quote)
 */
export const SEP38_INDICATIVE_QUOTE_DRAFT = {
  _fixtureStatus: "draft-indicative" as const,
  indicative: true as const,
  id: "draft_indicative_quote_001",
  expires_at: "2026-01-01T00:05:00Z",
  total_price: "1.02",
  price: "1.00",
  sell_asset: SYNTHETIC_FIAT_ASSET,
  sell_amount: "102.00",
  buy_asset: SYNTHETIC_STELLAR_ASSET,
  buy_amount: "100.00",
  fee: {
    total: "2.00",
    asset: SYNTHETIC_FIAT_ASSET,
  },
} as const;
