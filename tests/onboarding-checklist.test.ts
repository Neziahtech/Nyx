import { describe, expect, it } from "vitest";

import {
  allStepsDone,
  deriveOnboardingSteps,
  type DeriveStepsInput,
  type OnboardingSteps,
} from "../components/OnboardingChecklist";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A fully-loaded, funded account with XLM only and a history entry. */
const FUNDED_WITH_HISTORY: DeriveStepsInput = {
  notFunded: false,
  accountStatus: "ready",
  balances: [{ assetCode: "native" }],
  historyStatus: "has-entries",
};

/** A fully-loaded, funded account with one non-native trustline. */
const WITH_TRUSTLINE: DeriveStepsInput = {
  ...FUNDED_WITH_HISTORY,
  balances: [{ assetCode: "native" }, { assetCode: "USDC" }],
};

function derive(input: DeriveStepsInput): OnboardingSteps {
  return deriveOnboardingSteps(input);
}

// ---------------------------------------------------------------------------
// Step 1: funded
// ---------------------------------------------------------------------------

describe("deriveOnboardingSteps — funded step", () => {
  it('is "unknown" while account is loading', () => {
    expect(derive({ ...FUNDED_WITH_HISTORY, accountStatus: "loading" }).funded).toBe(
      "unknown"
    );
  });

  it('is "unknown" when account load errored', () => {
    expect(derive({ ...FUNDED_WITH_HISTORY, accountStatus: "error" }).funded).toBe(
      "unknown"
    );
  });

  it('is "pending" when account is not funded', () => {
    expect(derive({ ...FUNDED_WITH_HISTORY, notFunded: true }).funded).toBe("pending");
  });

  it('is "done" when account is loaded and funded', () => {
    expect(derive(FUNDED_WITH_HISTORY).funded).toBe("done");
  });
});

// ---------------------------------------------------------------------------
// Step 2: hasTrustline
// ---------------------------------------------------------------------------

describe("deriveOnboardingSteps — hasTrustline step", () => {
  it('is "unknown" while account is loading', () => {
    expect(
      derive({ ...FUNDED_WITH_HISTORY, accountStatus: "loading" }).hasTrustline
    ).toBe("unknown");
  });

  it('is "unknown" when account load errored', () => {
    expect(derive({ ...FUNDED_WITH_HISTORY, accountStatus: "error" }).hasTrustline).toBe(
      "unknown"
    );
  });

  it('is "pending" when account is not funded (no trustline possible)', () => {
    expect(derive({ ...FUNDED_WITH_HISTORY, notFunded: true }).hasTrustline).toBe(
      "pending"
    );
  });

  it('is "pending" when funded but only native XLM balance', () => {
    expect(
      derive({ ...FUNDED_WITH_HISTORY, balances: [{ assetCode: "native" }] }).hasTrustline
    ).toBe("pending");
  });

  it('is "pending" when funded but balances array is empty', () => {
    expect(derive({ ...FUNDED_WITH_HISTORY, balances: [] }).hasTrustline).toBe("pending");
  });

  it('is "done" when account has at least one non-native balance', () => {
    expect(derive(WITH_TRUSTLINE).hasTrustline).toBe("done");
  });

  it('is "done" with multiple non-native balances', () => {
    expect(
      derive({
        ...FUNDED_WITH_HISTORY,
        balances: [{ assetCode: "native" }, { assetCode: "USDC" }, { assetCode: "TEST" }],
      }).hasTrustline
    ).toBe("done");
  });

  it('is "done" even when there is no native XLM entry (edge: merged account)', () => {
    // An account that transferred all XLM away still has the trustline.
    expect(
      derive({ ...FUNDED_WITH_HISTORY, balances: [{ assetCode: "USDC" }] }).hasTrustline
    ).toBe("done");
  });
});

// ---------------------------------------------------------------------------
// Step 3: hasPayment
// ---------------------------------------------------------------------------

describe("deriveOnboardingSteps — hasPayment step", () => {
  it('is "unknown" while history is loading', () => {
    expect(derive({ ...FUNDED_WITH_HISTORY, historyStatus: "loading" }).hasPayment).toBe(
      "unknown"
    );
  });

  it('is "unknown" when history fetch errored — never reads as done', () => {
    expect(derive({ ...FUNDED_WITH_HISTORY, historyStatus: "error" }).hasPayment).toBe(
      "unknown"
    );
  });

  it('is "pending" when history loaded but is empty', () => {
    expect(derive({ ...FUNDED_WITH_HISTORY, historyStatus: "empty" }).hasPayment).toBe(
      "pending"
    );
  });

  it('is "done" when history has at least one entry', () => {
    expect(derive(FUNDED_WITH_HISTORY).hasPayment).toBe("done");
  });

  it('is "unknown" (not "pending") after account merge wipes balance — history error path', () => {
    // Simulate a re-funded account where the previous history fetch errored.
    const steps = derive({
      notFunded: false,
      accountStatus: "ready",
      balances: [{ assetCode: "native" }],
      historyStatus: "error",
    });
    expect(steps.hasPayment).toBe("unknown");
  });
});

// ---------------------------------------------------------------------------
// Cross-step edge cases
// ---------------------------------------------------------------------------

describe("deriveOnboardingSteps — edge cases", () => {
  it("all unknown while everything is still loading", () => {
    const steps = derive({
      notFunded: false,
      accountStatus: "loading",
      balances: [],
      historyStatus: "loading",
    });
    expect(steps.funded).toBe("unknown");
    expect(steps.hasTrustline).toBe("unknown");
    expect(steps.hasPayment).toBe("unknown");
  });

  it("funded=done, hasTrustline=pending, hasPayment=unknown when only funding completed", () => {
    const steps = derive({
      notFunded: false,
      accountStatus: "ready",
      balances: [{ assetCode: "native" }],
      historyStatus: "loading",
    });
    expect(steps.funded).toBe("done");
    expect(steps.hasTrustline).toBe("pending");
    expect(steps.hasPayment).toBe("unknown");
  });

  it("all pending when funded but no trustline and empty history", () => {
    const steps = derive({
      notFunded: true,
      accountStatus: "ready",
      balances: [],
      historyStatus: "empty",
    });
    expect(steps.funded).toBe("pending");
    expect(steps.hasTrustline).toBe("pending");
    expect(steps.hasPayment).toBe("pending");
  });

  it("account error does not make hasTrustline look done even if balances are stale", () => {
    // WalletProvider clears balances on error, but even if they were stale:
    const steps = derive({
      notFunded: false,
      accountStatus: "error",
      balances: [{ assetCode: "USDC" }], // stale
      historyStatus: "empty",
    });
    expect(steps.hasTrustline).toBe("unknown");
  });
});

// ---------------------------------------------------------------------------
// allStepsDone
// ---------------------------------------------------------------------------

describe("allStepsDone", () => {
  it("returns true when all steps are done", () => {
    expect(
      allStepsDone({ funded: "done", hasTrustline: "done", hasPayment: "done" })
    ).toBe(true);
  });

  it("returns false when any step is pending", () => {
    expect(
      allStepsDone({ funded: "done", hasTrustline: "pending", hasPayment: "done" })
    ).toBe(false);
    expect(
      allStepsDone({ funded: "done", hasTrustline: "done", hasPayment: "pending" })
    ).toBe(false);
    expect(
      allStepsDone({ funded: "pending", hasTrustline: "done", hasPayment: "done" })
    ).toBe(false);
  });

  it("returns false when any step is unknown", () => {
    expect(
      allStepsDone({ funded: "unknown", hasTrustline: "done", hasPayment: "done" })
    ).toBe(false);
    expect(
      allStepsDone({ funded: "done", hasTrustline: "done", hasPayment: "unknown" })
    ).toBe(false);
  });

  it("returns false when no steps are done", () => {
    expect(
      allStepsDone({ funded: "pending", hasTrustline: "pending", hasPayment: "pending" })
    ).toBe(false);
  });

  it("auto-hide: fully completed derived steps return true", () => {
    expect(allStepsDone(derive(WITH_TRUSTLINE))).toBe(true);
  });

  it("does not auto-hide when history is still loading (unknown != done)", () => {
    expect(allStepsDone(derive({ ...WITH_TRUSTLINE, historyStatus: "loading" }))).toBe(
      false
    );
  });
});
