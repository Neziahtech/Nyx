import { describe, expect, it } from "vitest";
import { explainHistoryFailure } from "../lib/stellar/history-errors";

describe("explainHistoryFailure", () => {
  it("explains common Stellar transaction failures", () => {
    expect(explainHistoryFailure("tx_insufficient_balance").cause).toMatch(/enough XLM/);
    expect(explainHistoryFailure("tx_bad_seq").nextStep).toMatch(/Refresh/);
    expect(explainHistoryFailure("tx_too_late").cause).toMatch(/expired/);
    expect(explainHistoryFailure("tx_bad_auth").cause).toMatch(/signature|authorization/);
  });

  it("returns safe fallback guidance for missing, malformed, and unknown codes", () => {
    expect(explainHistoryFailure().cause).toMatch(/recognized failure reason/);
    expect(explainHistoryFailure("<script>").cause).toMatch(/recognized failure reason/);
    expect(explainHistoryFailure("tx_future_code").nextStep).toMatch(/explorer/);
  });
});
