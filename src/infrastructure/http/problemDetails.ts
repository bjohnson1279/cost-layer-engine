import type { ZodIssue } from 'zod';

export interface ProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail: string;
  readonly instance: string;
  readonly code?: string;
  readonly errors?: readonly Record<string, unknown>[];
  readonly details?: Readonly<Record<string, unknown>>;
}

export function buildValidationProblem(
  instance: string,
  detail: string,
  issues?: readonly ZodIssue[]
): ProblemDetails {
  return {
    type: 'https://cost-layer-engine.dev/problems/validation-error',
    title: 'Validation Error',
    status: 400,
    detail,
    instance,
    code: 'VALIDATION_ERROR',
    errors: issues?.map((issue) => ({
      path: issue.path.join('.'),
      code: issue.code,
      message: issue.message
    }))
  };
}

export function buildDomainProblem(
  instance: string,
  code: string,
  detail: string,
  details?: Readonly<Record<string, unknown>>
): ProblemDetails {
  return {
    type: `https://cost-layer-engine.dev/problems/${code.toLowerCase().replace(/_/g, '-')}`,
    title: 'Unprocessable Domain Rule',
    status: 422,
    detail,
    instance,
    code,
    details
  };
}

export function buildInternalProblem(instance: string, detail: string): ProblemDetails {
  return {
    type: 'https://cost-layer-engine.dev/problems/internal-error',
    title: 'Internal Server Error',
    status: 500,
    detail,
    instance,
    code: 'INTERNAL_SERVER_ERROR'
  };
}
