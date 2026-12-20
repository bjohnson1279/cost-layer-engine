import {
  listPolicyDescriptors,
  type PolicyDescriptor
} from '../domain/services/PolicyRegistry.js';
import { ValuationEngine } from '../domain/services/ValuationEngine.js';
import type {
  ValuationDiffResult,
  ValuationInput,
  ValuationLedger
} from '../domain/types.js';

export interface BatchValuationItemResult {
  readonly index: number;
  readonly correlationId: string;
  readonly statementId: string;
  readonly ledger: ValuationLedger;
}

export class CalculateValuationUseCase {
  private readonly engine: ValuationEngine;

  constructor(engine: ValuationEngine = new ValuationEngine()) {
    this.engine = engine;
  }

  public execute(input: ValuationInput): ValuationLedger {
    return this.engine.calculate(input);
  }

  public executeBatch(inputs: readonly ValuationInput[]): readonly BatchValuationItemResult[] {
    return inputs.map((input, index) => {
      const ledger = this.engine.calculate(input);
      return {
        index,
        correlationId: ledger.correlationId,
        statementId: ledger.statementId,
        ledger
      };
    });
  }

  public diff(baseline: ValuationInput, revised: ValuationInput): ValuationDiffResult {
    return this.engine.diff(baseline, revised);
  }

  public listPolicies(): readonly PolicyDescriptor[] {
    return listPolicyDescriptors();
  }
}
