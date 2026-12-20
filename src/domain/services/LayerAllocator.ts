import { CostLayer } from '../value-objects/CostLayer.js';
import { Quantity } from '../value-objects/Quantity.js';
import { ValuationPolicyConfig } from '../value-objects/ValuationPolicyConfig.js';
import {
  type AllocationContext,
  type AllocationResult,
  getPolicyStrategy
} from './PolicyRegistry.js';

export class LayerAllocator {
  public allocate(
    activeLayers: readonly CostLayer[],
    requestedQuantity: Quantity,
    policy: ValuationPolicyConfig,
    context: AllocationContext
  ): AllocationResult {
    const strategy = getPolicyStrategy(policy.method);
    return strategy.allocate(activeLayers, requestedQuantity, policy, context);
  }
}
