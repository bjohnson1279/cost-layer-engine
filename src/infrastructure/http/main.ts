import { buildServer } from './server.js';

async function main(): Promise<void> {
  const host = process.env.HOST ?? '0.0.0.0';
  const port = Number(process.env.PORT ?? 3000);
  const server = await buildServer({ logger: true });

  try {
    await server.listen({ host, port });
  } catch (err) {
    server.log.error(err);
    process.exit(1);
  }
}

void main();
