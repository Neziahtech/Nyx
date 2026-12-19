"use client";

import { BalanceList } from "../components/BalanceList";
import { ClaimableBalances } from "../components/ClaimableBalances";
import { DisplayPreferences } from "../components/DisplayPreferences";
import { HistoryList } from "../components/HistoryList";
import { Button } from "../components/ui/Button";
import { useWallet } from "../components/WalletProvider";

/** Dashboard: balances with reserves, and recent activity. */
export default function DashboardPage() {
  const { status, error, refresh } = useWallet();

  return (
    <div className="flex flex-col gap-[var(--nyx-list-gap)]">
      {status === "error" && error && (
        <div className="rounded-xl border border-danger/30 bg-danger/5 p-4">
          <p className="text-sm text-danger">{error}</p>
          <div className="mt-2">
            <Button variant="secondary" onClick={() => void refresh()}>
              Retry
            </Button>
          </div>
        </div>
      )}
      <BalanceList />
      <div className="flex justify-end">
        <Button variant="ghost" onClick={() => void refresh()}>
          Refresh
        </Button>
      </div>
      <ClaimableBalances />
      <HistoryList />
      <DisplayPreferences />
    </div>
  );
}
