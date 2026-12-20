# Accounting & Engineering Notes

> **Disclaimer:** The valuation models implemented in `cost-layer-engine` (`FIFO`, `LIFO`, `FEFO`, `WEIGHTED_AVERAGE`, kit/assembly cost roll-ups, return restocking, and rounding rules) are **illustrative software engineering implementations** designed for deterministic inventory cost-layer modeling. They do **not** constitute GAAP, IFRS, tax, audit, or professional accounting advice. Consult a qualified accountant or financial controller before adopting any valuation policy for statutory financial reporting or tax filings.

## 1. Valuation Methods Implemented

All allocation policies are dispatched through a data-driven `POLICY_REGISTRY` rather than scattered conditional branches:

| Method | Ordering / Pooling Rule | Typical Use Case | Statutory Notes |
| --- | --- | --- | --- |
| `FIFO` | Oldest `receivedAt` (UTC) first, tie-broken by `layerId` ascending. | General merchandise, retail, manufacturing. | Permitted under both US GAAP (ASC 330) and IFRS (IAS 2). |
| `LIFO` | Most recent `receivedAt` (UTC) first, tie-broken by `layerId` descending. | Inflationary cost-flow modeling and comparison. | Permitted under US GAAP (subject to LIFO conformity rules); **prohibited under IFRS (IAS 2)**. |
| `FEFO` | Earliest `expiresAt` (UTC) first, falling back to `FIFO` order. Missing expiry behavior is configurable (`LAST`, `FIRST`, `REJECT`). | Perishables, pharmaceuticals, food & beverage. | Physical lot-flow heuristic; verify compatibility with financial reporting policy. |
| `WEIGHTED_AVERAGE` | Moving weighted average across active pool layers. | Homogeneous bulk commodities and high-volume SKUs. | Permitted under both US GAAP and IFRS (IAS 2). |

## 2. Monetary Precision & Rounding Conservation

- All monetary values are represented as **safe integer minor units** (`minorUnits`, e.g., cents for `USD`) paired with an explicit 3-letter ISO-4217 currency code.
- Intermediate fractional calculations use `decimal.js` with explicit rounding mode configuration:
  - `HALF_EVEN` (banker's rounding — reduces cumulative rounding bias).
  - `HALF_UP` (commercial half-up rounding).
- **Zero Penny Drift on Full Depletion:** Each `CostLayer` tracks both `unitCostMinorUnits` and exact `remainingValueMinorUnits`. When a layer (or weighted-average pool) is fully depleted, the engine consumes the exact `remainingValueMinorUnits`, ensuring:
  $$\text{Opening Value} + \text{Receipts} + \text{Returns} + \text{Net Adjustments} = \text{COGS} + \text{Ending Inventory Value}$$

## 3. Returns & Restocks

- `RETURN_TO_LAYER`: Restores returned units back into the original cost layer (`targetLayerId`), preserving its original receipt timestamp and unit cost.
- `NEW_LAYER`: Creates a new cost layer at the return's UTC timestamp using the explicit `unitCostMinorUnits` (or the most recently depleted unit cost if omitted).

## 4. Kit / Assembly Cost Roll-Up

`KIT_BUILD` events deplete component SKUs according to the active valuation policy, sum component COGS plus optional `assemblyOverheadMinorUnits`, and capitalize the total into a new finished-goods cost layer.

## 5. Timestamps & Determinism

- All event and layer timestamps must be ISO-8601 UTC (`...Z`) accompanied by an explicit IANA timezone identifier (e.g., `America/Denver`, `UTC`).
- Every calculation produces deterministic SHA-256 `correlationId` and `statementId` digests over canonicalized JSON payloads, enabling idempotent recalculation and auditable retroactive diffs (`POST /api/v1/valuations/diff`).
