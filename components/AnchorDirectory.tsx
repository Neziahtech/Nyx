"use client";

import type { AnchorConfig } from "../lib/anchors/sep24";
import { anchorCapabilities, anchorSummary } from "../lib/anchors/registry";
import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";

export interface AnchorDirectoryProps {
  anchors: readonly AnchorConfig[];
  selectedId: string;
  onSelect: (id: string) => void;
  disabled?: boolean;
}

/**
 * Neutral anchor chooser. Nyx does not rank, promote, or name partners:
 * every entry comes from the reviewed allowlist and shows only what its
 * config supports (SEP-24 interactive, SEP-6 API, SEP-38 indicative quote).
 */
export function AnchorDirectory({
  anchors,
  selectedId,
  onSelect,
  disabled = false,
}: AnchorDirectoryProps) {
  if (anchors.length === 0) return null;
  return (
    <div role="group" aria-label="Choose an anchor" className="mb-4 flex flex-col gap-2">
      {anchors.map((anchor) => {
        const selected = anchor.id === selectedId;
        return (
          <div
            key={anchor.id}
            className={`rounded-xl border p-3 ${
              selected ? "border-blush-400 bg-blush-50" : "border-blush-200"
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-sm font-medium text-ink">{anchor.name}</p>
                <p className="mt-0.5 text-xs text-dim">{anchorSummary(anchor)}</p>
              </div>
              <Button
                variant={selected ? "primary" : "secondary"}
                aria-pressed={selected}
                onClick={() => onSelect(anchor.id)}
                disabled={disabled}
              >
                {selected ? "Selected" : "Choose"}
              </Button>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {anchor.practice && <Badge tone="blush">Practice anchor</Badge>}
              {anchor.network === "testnet" && <Badge tone="neutral">Testnet only</Badge>}
              {anchorCapabilities(anchor).sep38 && (
                <Badge tone="neutral">SEP-38 quotes (draft)</Badge>
              )}
              {!anchorCapabilities(anchor).sep24 && anchorCapabilities(anchor).sep6 && (
                <Badge tone="neutral">API flow only</Badge>
              )}
            </div>
          </div>
        );
      })}
      <p className="text-xs text-dim">
        Anchors are listed without ranking or endorsement. Nyx never holds your funds or
        runs an anchor; each anchor runs its own site and handles its own identity checks.
      </p>
    </div>
  );
}
