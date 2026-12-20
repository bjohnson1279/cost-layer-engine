import Fastify, { type FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { ZodError } from 'zod';
import { CalculateValuationUseCase } from '../../application/CalculateValuationUseCase.js';
import {
  BatchValuationRequestSchema,
  CalculateValuationRequestSchema,
  DiffValuationRequestSchema
} from '../../application/schemas.js';
import { DomainError } from '../../domain/errors.js';
import {
  buildDomainProblem,
  buildInternalProblem,
  buildValidationProblem
} from './problemDetails.js';

export interface ServerOptions {
  readonly logger?: boolean;
  readonly useCase?: CalculateValuationUseCase;
}

export async function buildServer(options: ServerOptions = {}): Promise<FastifyInstance> {
  const useCase = options.useCase ?? new CalculateValuationUseCase();
  const app = Fastify({
    logger: options.logger ?? false
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Cost Layer Engine API',
        description:
          'Stateless, deterministic FIFO / LIFO / FEFO / Weighted Average inventory cost-layer valuation engine.',
        version: '1.0.0'
      },
      tags: [
        { name: 'System', description: 'Health and policy metadata endpoints' },
        { name: 'Valuations', description: 'Stateless cost-layer valuation and diff endpoints' }
      ]
    }
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: false
    }
  });

  app.setErrorHandler((error, request, reply) => {
    const instance = request.url;

    if (error instanceof ZodError) {
      const problem = buildValidationProblem(
        instance,
        'Request payload failed schema validation',
        error.issues
      );
      return reply.status(400).header('content-type', 'application/problem+json').send(problem);
    }

    if (error instanceof DomainError) {
      const problem = buildDomainProblem(instance, error.code, error.message, error.details);
      return reply.status(422).header('content-type', 'application/problem+json').send(problem);
    }

    if (
      typeof error === 'object' &&
      error !== null &&
      'statusCode' in error &&
      (error as { statusCode?: number }).statusCode === 400
    ) {
      const message =
        'message' in error && typeof (error as { message?: unknown }).message === 'string'
          ? (error as { message: string }).message
          : 'Malformed request payload';
      const problem = buildValidationProblem(instance, message);
      return reply.status(400).header('content-type', 'application/problem+json').send(problem);
    }

    const problem = buildInternalProblem(instance, 'An unexpected internal error occurred');
    return reply.status(500).header('content-type', 'application/problem+json').send(problem);
  });

  app.register(
    async (v1) => {
      v1.get(
        '/health',
        {
          schema: {
            tags: ['System'],
            summary: 'Service health check'
          }
        },
        async () => ({
          status: 'ok',
          service: 'cost-layer-engine',
          version: '1.0.0',
          timestampUtc: new Date().toISOString()
        })
      );

      v1.get(
        '/policies',
        {
          schema: {
            tags: ['System'],
            summary: 'List supported valuation policies and strategies'
          }
        },
        async () => ({
          policies: useCase.listPolicies(),
          roundingModes: ['HALF_EVEN', 'HALF_UP'],
          returnRestockStrategies: ['RETURN_TO_LAYER', 'NEW_LAYER'],
          fefoMissingExpiryBehaviors: ['LAST', 'FIRST', 'REJECT']
        })
      );

      v1.post(
        '/valuations/calculate',
        {
          schema: {
            tags: ['Valuations'],
            summary: 'Calculate deterministic cost-layer valuation ledger'
          }
        },
        async (request) => {
          const parsed = CalculateValuationRequestSchema.parse(request.body);
          return useCase.execute(parsed);
        }
      );

      v1.post(
        '/valuations/batch',
        {
          schema: {
            tags: ['Valuations'],
            summary: 'Calculate a batch of independent cost-layer valuations'
          }
        },
        async (request) => {
          const parsed = BatchValuationRequestSchema.parse(request.body);
          return {
            results: useCase.executeBatch(parsed.requests)
          };
        }
      );

      v1.post(
        '/valuations/diff',
        {
          schema: {
            tags: ['Valuations'],
            summary: 'Diff two valuation scenarios (retroactive movement edits or policy changes)'
          }
        },
        async (request) => {
          const parsed = DiffValuationRequestSchema.parse(request.body);
          return useCase.diff(parsed.baseline, parsed.revised);
        }
      );
    },
    { prefix: '/api/v1' }
  );

  return app;
}
