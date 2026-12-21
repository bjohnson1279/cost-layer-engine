# Accounting & Engineering Notes

> **Disclaimer:** The valuation models implemented in `cost-layer-engine` (`FIFO`, `LIFO`, `FEFO`, `WEIGHTED_AVERAGE`, kit/assembly cost roll-ups, return restocking, and rounding rules) are **illustrative software engineering implementations** designed for deterministic inventory cost-layer modeling. They do **not** constitute GAAP, IFRS, tax, audit, or professional accounting advice. Consult a qualified accountant or financial controller before adopting any valuation policy for statutory financial reporting or tax filings.

## 1. Valuation Methods Implemented

All allocation policies are dispatched through a data-driven `POLICY_REGISTRY` rather than scattered conditional branches:

| Method | Ordering / Pooling Rule | Typical Use Case | Statutory Notes |
| --- | --- | --- | --- |
| `FIFO` | Oldest `receivedAt` (UTC) first, tie-broken by `layerId` ascending. | General merchandise, retail, manufacturing. | Permitted under both US GAAP (ASC 330) and IFRS (IAS 2). |
| `LIFO` | Most recent `receivedAt` (UTC) first, tie-broken by `layerId` descending. | Inflationary cost-flow modeling and comparison. | Permitted under US GAAP (subject to LIFO conformity rules); **prohibited under IFRS (IAS 2)**. |
| `FEFO` | Earliest `expiresAt` (UTC) first, falling back to `FIFO` order. Missing expiry behavior is configurable (`LAST`, `FIRST`, `REJECT`). | Perishables, pharmaceuticals, food & beverage. | Physical lot-flow heuristic; verify compatibility with financial reporting policy. |
| `WEIGHTED_AVERAGE` | Moving weighted average across all active layers. Quantity is drawn from the oldest layers first, and the remaining value is re-spread so every remaining unit carries the average cost. Receipt layers (ids, lot, expiry) are kept. | Homogeneous bulk commodities and high-volume SKUs. | Permitted under both US GAAP and IFRS (IAS 2). |

## 2. Monetary Precision & Rounding Conservation

- All monetary values are represented as **safe integer minor units** (`minorUnits`, e.g., cents for `USD`) paired with an explicit 3-letter ISO-4217 currency code.
- **Unit costs** (`unitCostMinorUnits`, `weightedAverageUnitCostMinorUnits`) may be fractional minor units with up to 6 decimal places, e.g. `0.3` for a screw costing 0.3 cents. Extended amounts (unit cost × quantity, layer values, COGS, totals) are always whole minor units. Derived unit costs (averages, kit unit cost) are rounded to 6 places with the policy's rounding mode.
- **Receipt totals:** when a `RECEIPT` gives both `unitCostMinorUnits` and `totalCostMinorUnits`, the total is used as the layer value, and it must divide back to the unit cost within half of the unit cost's last decimal place (e.g. 3 units for 100 may be quoted as `33` or `33.3333`, but not `33.4`). Otherwise the receipt is rejected with `RECEIPT_COST_MISMATCH`.
- **Positive adjustments without a cost** use the SKU's last depleted unit cost, else the cost of the last layer received. If the SKU has no cost history the adjustment is rejected with `MISSING_ADJUSTMENT_UNIT_COST`; pass `unitCostMinorUnits: 0` to add stock at no cost deliberately.
- Intermediate fractional calculations use `decimal.js` with explicit rounding mode configuration:
  - `HALF_EVEN` (banker's rounding — reduces cumulative rounding bias).
  - `HALF_UP` (commercial half-up rounding).
- **Zero Penny Drift on Full Depletion:** Each `CostLayer` tracks both `unitCostMinorUnits` and exact `remainingValueMinorUnits`. When a layer (or weighted-average pool) is fully depleted, the engine consumes the exact `remainingValueMinorUnits`, ensuring:
  $$\text{Opening Value} + \text{Receipts} + \text{Returns} + \text{Net Adjustments} = \text{COGS} + \text{Ending Inventory Value}$$

### How each movement feeds the totals

| Movement | `totals` field | Notes |
| --- | --- | --- |
| `RECEIPT` | `totalReceiptsMinorUnits` | Full receipt value. |
| `ISSUE` | `totalCogsMinorUnits` | Depleted layer value. |
| `RETURN` | `totalReturnsMinorUnits` | Restored or new-layer value. |
| `ADJUSTMENT` | `totalAdjustmentsMinorUnits` | Net: positive adjustments add value, negative adjustments (shrink) subtract it. Shrink is **not** included in `totalCogsMinorUnits`. On the line item, removed value still appears in `cogsMinorUnits`. |
| `KIT_BUILD` | `totalReceiptsMinorUnits` | **Assembly overhead only.** Component cost moves from the component SKUs into the kit layer and is not new value. The line item's `receiptValueMinorUnits` still shows the full rolled-up kit value. |
| Negative-balance settlement variance | `totalCogsMinorUnits` (or `totalAdjustmentsMinorUnits` when the settling movement is an `ADJUSTMENT`) | See section 6. |

`totals` has no opening-value field; compute it from the `openingLayers` you supplied (sum of `remainingValueMinorUnits`).

## 3. Returns & Restocks

Under `WEIGHTED_AVERAGE`, a layer's `unitCostMinorUnits` stays its original receipt cost. Value belongs to the pool: in ending balances the pool value is spread across the active layers by quantity, so every unit on hand carries the current moving-average cost. `RETURN_TO_LAYER` restores at the layer's original receipt cost unless the return supplies `unitCostMinorUnits`.

- `RETURN_TO_LAYER`: Restores returned units back into the original cost layer (`targetLayerId`), preserving its original receipt timestamp and unit cost.
- `NEW_LAYER`: Creates a new cost layer at the return's UTC timestamp using the explicit `unitCostMinorUnits` (or the most recently depleted unit cost if omitted).

## 4. Kit / Assembly Cost Roll-Up

`KIT_BUILD` events deplete component SKUs according to the active valuation policy, sum component COGS plus optional `assemblyOverheadMinorUnits`, and capitalize the total into a new finished-goods cost layer.

## 5. Timestamps & Determinism

- Every movement event must have a unique `eventId` (`DUPLICATE_EVENT_ID`), and a layer id may be used only once per `(tenantId, sku)`, including by opening and depleted layers (`DUPLICATE_LAYER_ID`). Restoring a return into an existing layer reuses that layer and is not a duplicate.

- All event and layer timestamps must be ISO-8601 UTC (`...Z`) accompanied by an explicit IANA timezone identifier (e.g., `America/Denver`, `UTC`).
- Every calculation produces deterministic SHA-256 `correlationId` and `statementId` digests over canonicalized JSON payloads, enabling idempotent recalculation and auditable retroactive diffs (`POST /api/v1/valuations/diff`).

## 6. Negative Inventory (`allowNegativeInventory`)

Off by default: an `ISSUE`, negative `ADJUSTMENT`, or kit component that needs more than is on hand throws `INSUFFICIENT_STOCK`.

When `allowNegativeInventory: true`:

- All on-hand layers are depleted by the active policy first. The remaining **shortfall** is issued at a provisional unit cost: the last cost depleted in the same movement, otherwise the SKU's last depleted cost, otherwise the cost of the last layer that entered the SKU. If the SKU has no cost history at all, the movement is rejected with `NEGATIVE_INVENTORY_NO_COST_BASIS`.
- The shortfall appears as a depletion from the synthetic layer `NEGATIVE:<tenantId>:<sku>` and is carried as a negative balance. The SKU's ending `quantityOnHand` and `totalValueMinorUnits` are negative; its `layers` list is empty.
- The next inflow for that SKU (`RECEIPT`, `RETURN`, positive `ADJUSTMENT`, or `KIT_BUILD` of that SKU) settles the negative balance first, at the inflow layer's own cost. The difference between that actual cost and the provisional cost is a **variance**, reported in the settling line's `cogsMinorUnits` and in `totalCogsMinorUnits` (or net adjustments, for an `ADJUSTMENT`). Any units left over stay in the inflow layer. A `NEGATIVE_BALANCE_SETTLED` audit entry records the quantities and amounts.
- Opening layers cannot express a negative balance; carry one forward by replaying the originating movements.

## 7. Performance

Each SKU's active layers are kept in the policy's draw order with running quantity and value totals. An issue touches only the layers it draws from, so processing time grows roughly linearly with the number of events even when a SKU has tens of thousands of open layers (40,000 events against ~20,000 open layers run in under a second on a laptop for every method).
