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
  $$\text{Opening Value} + \text{Receipts} + \text{Returns} + \text{Net Adjustments} = \text{COGS} + \text{Write-Downs} + \text{Ending Inventory Value}$$

### How each movement feeds the totals

| Movement | `totals` field | Notes |
| --- | --- | --- |
| `RECEIPT` | `totalReceiptsMinorUnits` | Full receipt value. |
| `ISSUE` | `totalCogsMinorUnits` | Depleted layer value. |
| `RETURN` | `totalReturnsMinorUnits` | Restored or new-layer value. |
| `ADJUSTMENT` | `totalAdjustmentsMinorUnits` | Net: positive adjustments add value, negative adjustments (shrink) subtract it. Shrink is **not** included in `totalCogsMinorUnits`. On the line item, removed value still appears in `cogsMinorUnits`. |
| `KIT_BUILD` | `totalReceiptsMinorUnits` | **Assembly overhead only.** Component cost moves from the component SKUs into the kit layer and is not new value. The line item's `receiptValueMinorUnits` still shows the full rolled-up kit value. |
| `TRANSFER` | none | Value moves between warehouses. The line item's `transfer.transferredValueMinorUnits` shows how much. |
| `LANDED_COST` | `totalReceiptsMinorUnits` and `totalCogsMinorUnits` | The full charge counts as receipts. The share of units already gone also counts as COGS. See section 9. |
| `WRITE_DOWN` | `totalWriteDownsMinorUnits` | Value removed, **not** included in `totalCogsMinorUnits`. The field is omitted when nothing was written down. See section 10. |
| Negative-balance settlement variance | `totalCogsMinorUnits` (or `totalAdjustmentsMinorUnits` when the settling movement is an `ADJUSTMENT`) | See section 6. |

`totals` has no opening-value field; compute it from the `openingLayers` you supplied (sum of `remainingValueMinorUnits`), or close the period (section 11), whose totals include it.

## 3. Returns & Restocks

Under `WEIGHTED_AVERAGE`, a layer's `unitCostMinorUnits` stays its original receipt cost. Value belongs to the pool: in ending balances the pool value is spread across the active layers by quantity, so every unit on hand carries the current moving-average cost. `RETURN_TO_LAYER` restores at the layer's original receipt cost unless the return supplies `unitCostMinorUnits`.

- `RETURN_TO_LAYER`: Restores returned units back into the original cost layer (`targetLayerId`), preserving its original receipt timestamp and unit cost.
- `NEW_LAYER`: Creates a new cost layer at the return's UTC timestamp using the explicit `unitCostMinorUnits` (or the most recently depleted unit cost if omitted).

## 4. Kit / Assembly Cost Roll-Up

`KIT_BUILD` events deplete component SKUs according to the active valuation policy, sum component COGS plus optional `assemblyOverheadMinorUnits`, and capitalize the total into a new finished-goods cost layer.

## 5. Timestamps & Determinism

- Every movement event must have a unique `eventId` (`DUPLICATE_EVENT_ID`), and a layer id may be used only once per `(tenantId, sku)`, including by opening and depleted layers and across warehouses (`DUPLICATE_LAYER_ID`). Restoring a return into an existing layer reuses that layer and is not a duplicate.

- All event and layer timestamps must be ISO-8601 UTC (`...Z`) accompanied by an explicit IANA timezone identifier (e.g., `America/Denver`, `UTC`).
- Every calculation produces deterministic SHA-256 `correlationId` and `statementId` digests over canonicalized JSON payloads, enabling idempotent recalculation and auditable retroactive diffs (`POST /api/v1/valuations/diff`).

## 6. Negative Inventory (`allowNegativeInventory`)

Off by default: an `ISSUE`, negative `ADJUSTMENT`, or kit component that needs more than is on hand throws `INSUFFICIENT_STOCK`.

When `allowNegativeInventory: true`:

- All on-hand layers are depleted by the active policy first. The remaining **shortfall** is issued at a provisional unit cost: the last cost depleted in the same movement, otherwise the SKU's last depleted cost, otherwise the cost of the last layer that entered the SKU. If the SKU has no cost history at all, the movement is rejected with `NEGATIVE_INVENTORY_NO_COST_BASIS`.
- The shortfall appears as a depletion from the synthetic layer `NEGATIVE:<tenantId>:<sku>` (plus `:<warehouseId>` when there is one) and is carried as a negative balance. The SKU's ending `quantityOnHand` and `totalValueMinorUnits` are negative; its `layers` list is empty.
- The next inflow for that SKU (`RECEIPT`, `RETURN`, positive `ADJUSTMENT`, `KIT_BUILD` of that SKU, or an arriving `TRANSFER`) settles the negative balance first, at the inflow layer's own cost. The difference between that actual cost and the provisional cost is a **variance**, reported in the settling line's `cogsMinorUnits` and in `totalCogsMinorUnits` (or net adjustments, for an `ADJUSTMENT`). Any units left over stay in the inflow layer. A `NEGATIVE_BALANCE_SETTLED` audit entry records the quantities and amounts.
- Opening layers cannot express a negative balance. Close the period (section 11) to carry one forward, or replay the originating movements.

## 7. Performance

Each SKU's active layers are kept in the policy's draw order with running quantity and value totals. An issue touches only the layers it draws from, so processing time grows roughly linearly with the number of events even when a SKU has tens of thousands of open layers (40,000 events against ~20,000 open layers run in under a second on a laptop for every method).

## 8. Warehouses & Transfers

`warehouseId` is optional on every movement and opening layer. Stock without one is kept apart as unassigned stock, and results for it carry no `warehouseId`.

- **Costing is per warehouse.** Each `(tenantId, sku, warehouseId)` has its own layers, moving average, last known cost, and negative balance. An issue never draws from another warehouse; it fails with `INSUFFICIENT_STOCK`, or goes negative in its own warehouse if the policy allows that. A `KIT_BUILD` takes its components from, and puts the kit in, its own warehouse.
- **Transfers move stock at cost.** The policy picks which layers leave the source. Each one arrives with the same `layerId`, `receivedAt`, unit cost, lot, serial, and expiry, so stock keeps its age for FIFO, LIFO, and FEFO. Under `WEIGHTED_AVERAGE` it leaves at the source's average and is blended into the destination's average.
- **No profit effect.** A transfer adds nothing to receipts or COGS. The one exception is a destination with a negative balance: arriving stock settles it, and the variance goes to COGS as in section 6.
- **Stock on hand is required.** A transfer larger than the source's stock is rejected with `INSUFFICIENT_STOCK`, even with `allowNegativeInventory`, because the shortfall has no cost layer to move.
- **Split layers.** One `layerId` can be active in several warehouses after a transfer, and parts that meet again are merged. `originalQuantity` stays the size of the original layer. Opening layers may repeat an id across warehouses only if the received date, unit cost, lot, serial, and expiry match (`LAYER_ORIGIN_CONFLICT`).
- **Returns** go to the return's `warehouseId`. `RETURN_TO_LAYER` can restore a layer in a warehouse that never held it. `NEW_LAYER` without a unit cost uses that warehouse's own last depleted cost.
- **In transit.** A transfer is immediate. To show stock on the road, transfer it to a warehouse such as `IN-TRANSIT` when it ships and on to the destination when it arrives.
- Freight and other transfer charges are added with a separate `LANDED_COST` movement that targets the transfer (section 9).

## 9. Landed Cost

A `LANDED_COST` movement adds a charge such as freight, duty, or insurance to stock that was already received or transferred.

- **Targets.** `{ eventId }` names an earlier `RECEIPT` or `TRANSFER` in the same run. `{ sku, layerId }` names a whole layer, which is how to reach an opening layer when an invoice arrives in a later period. A target must already exist when the charge is processed; events with the same timestamp are processed in input order. Otherwise the charge is rejected with `LANDED_COST_TARGET_NOT_FOUND`. A layer that sold out in an earlier period is not in `endingBalances`, so it can be targeted only when the period was opened from a `previousClose` (section 11).
- **Splitting across targets.** By purchase value (`VALUE`, the default), by base quantity (`QUANTITY`, only when all targets share a base unit), or by a `weight` given on each target (`WEIGHT`; any measure works, such as kilograms or volume). Cents are split exactly. Within one transfer, every unit carries the same charge.
- **On hand or gone.** Units still on hand take their share into inventory, in whichever warehouse holds them now. The share of units that were sold, scrapped, or used in a kit before the charge goes to COGS. It is not pushed into kits already built; target the kit's own layer for that.
- **Transfers.** Only the units the transfer moved are charged, and they are followed through later transfers, so freight can target the first leg of a move through an `IN-TRANSIT` warehouse. Units of one layer are interchangeable: if a warehouse holds more of the layer than the transfer brought, sales are taken from each part in proportion. Units returned to the layer are not counted back into the transfer.
- **Unit costs.** A layer's `unitCostMinorUnits` stays the purchase cost, and `landedUnitCostMinorUnits` holds the landed cost per unit (omitted when zero). Depletions and `RETURN_TO_LAYER` use the sum of both. Pass both fields back when ending layers open the next period. Parts of one layer in different warehouses may have different landed costs; when they meet again, the landed cost is averaged by quantity.
- **Weighted average.** The on-hand share goes into the warehouse's pool and raises its average. On hand or gone is still decided by the layer's own remaining quantity (oldest drawn first).
- **Credits.** A negative `amountMinorUnits` is a credit or a downward correction and follows the same split. It is rejected with `LANDED_COST_CREDIT_EXCEEDS_VALUE` if it would take stock on hand below zero.
- **Earlier costs stay as booked.** A charge does not reprice earlier movements, nor the last known cost used to price returns without a target layer, positive adjustments without a unit cost, or negative inventory.
- **Line items.** A charge has one line item per layer it covers, all with the same `eventId`. `receiptValueMinorUnits` is the amount allocated, `cogsMinorUnits` is the part expensed, and `landedCost` shows where the rest went.

## 10. Write-Downs (Lower of Cost and Net Realizable Value)

A `WRITE_DOWN` movement gives the net realizable value (NRV) of one base unit of a SKU: selling price less the cost to complete and sell. Stock carried above that value is lowered to it. The engine does not estimate the NRV.

- **What is tested.** All stock of the SKU on hand in the movement's `warehouseId` (unassigned stock when omitted), or one layer when `layerId` is given, such as a damaged lot. Each warehouse needs its own movement.
- **FIFO, LIFO, FEFO: layer by layer.** A layer below the NRV does not offset one above it. With 5 units at 120 and 5 at 80, an NRV of 100 gives a write-down of 100, even though the average cost is 100. Policies that test an item's total cost instead would book nothing here.
- **Weighted average: the pool.** The average cost is tested, so the example above gives no write-down. With `layerId`, the loss is measured from the lower of the average and that layer's own unit cost, and it comes out of the pool, which lowers the average of every unit in that warehouse.
- **Never a write-up.** Stock at or below the NRV is left alone, so a repeated write-down has no further effect, and a later higher NRV does not restore value. This follows US GAAP (ASC 330), where the written-down amount is the new cost basis. **IFRS (IAS 2) requires reversals when NRV recovers; they are not implemented.** Under US GAAP, LIFO inventory is measured at the lower of cost or *market*, which has its own ceiling and floor; pass that market value if it applies.
- **Reporting.** The loss is in the line item's `writeDown.writeDownMinorUnits` and in `totals.totalWriteDownsMinorUnits`, separate from COGS. Add it to COGS if you present it there.
- **Unit costs.** `unitCostMinorUnits` and `landedUnitCostMinorUnits` stay as they were, and the layer gains `writeDownUnitCostMinorUnits` (omitted when zero). The unit cost used by depletions, transfers, kits, and `RETURN_TO_LAYER` is purchase cost plus landed cost less the write-down. Pass the field back when ending layers open the next period.
- **Only stock on hand.** Units already sold are not affected. Units returned to a warehouse that no longer holds, or never held, the written-down stock can come back at a higher cost, as can returns, adjustments, and negative inventory priced from the last known cost. Landed cost added later also raises the cost again. Book write-downs last in a period to catch these.
- **Nothing on hand.** If the stock has sold out or is negative, the movement records zero. A SKU and warehouse that never held stock in the run is rejected with `WRITE_DOWN_STOCK_NOT_FOUND`, and a `layerId` that is not on hand there with `WRITE_DOWN_LAYER_NOT_ON_HAND`.

## 11. Period Close

Give `period: { periodId, closesAt }` to close a period. The ledger gains a `periodClose`, which reports the period and opens the next one when passed back as `previousClose`. The engine stores nothing: keep the close yourself.

- **Boundaries.** `closesAt` is the first instant after the period, in UTC. For a month that ends at midnight local time, convert that midnight to UTC. A movement at or after `closesAt` belongs to the next period; giving it to this one is rejected with `EVENT_AFTER_PERIOD_END` rather than ignored.
- **Closed means closed.** With a `previousClose`, a movement dated before it is rejected with `PERIOD_CLOSED`. Book a late movement with a date in the open period, or reopen the closed period by running it again with the late movement, then rerun every period after it. `diff` shows what a reopening changes. The lock depends on `previousClose` being passed.
- **No effect on cost.** Periods closed one after another give the same line items and ending balances as one uninterrupted run over the same movements. To make that true, a close carries more than the open layers: sold-out layers, negative balances, and the last known costs used to price returns, adjustments, and negative inventory. `openingLayers` carries only the layers.
- **Roll-forward.** `rollForward` has one row per `(tenantId, sku, warehouseId)`: opening value + receipts + returns + adjustments + transfers in - transfers out + kit components in - kit components out - COGS - write-downs = ending value. Kit rows show assembly overhead as receipts. Landed cost appears as receipts in the warehouse that holds the stock, and its expensed share as both receipts and COGS in the warehouse of the target. `totals` adds up the rows; transfers and kit components cancel out there.
- **Late landed cost.** A freight bill for a receipt of a closed period can target the layer with `{ sku, layerId }`, sold out or not. The part of it for units sold in the closed period goes to COGS of the open one. A `TRANSFER` of a closed period cannot be targeted by `eventId`; accrue its freight before closing, or target the layer, which charges all of its units.
- **Negative balances** may be open at the close. The variance falls in the period of the inflow that settles them.
- **Write-downs.** Book them last, just before `closesAt`. A close does not check net realizable value.
- **Chain and checks.** `closeId` is a SHA-256 of the close, and `previousCloseId` links it to the one before. A close edited afterwards is rejected with `PERIOD_CLOSE_ALTERED`. This catches accidents; it is not a signature, since anyone can compute a new hash.
- **Consistency.** The method and currency must match the previous close (`PERIOD_METHOD_MISMATCH`, `CURRENCY_MISMATCH`). To change method deliberately, pass the closed layers as `openingLayers`; the first period under the new method then has no lock.
- **Size.** A close takes roughly 350 bytes per layer, and sold-out layers add up over time. `period.keepSoldOutLayersSince` drops those received before that instant, unless a warehouse still holds part of the layer. A dropped layer can no longer take a return or landed cost, and its id is no longer protected against reuse. The HTTP server accepts bodies up to 1 MB (about 3,000 layers), and the MCP tools count these layers against their opening-layer limit.
