import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { Actor, log } from 'apify';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createSubstackMcpServer } from './mcpServer.js';
import { fetchSubstackPublicationPosts } from './substack.js';

const ActorInputSchema = z.object({
  publications: z.array(z.string().min(2)).min(1).max(100),
  sort: z.enum(['new', 'top']).optional().default('new'),
  maxPostsPerPublication: z.number().int().min(1).max(100).optional().default(10),
  timeoutMs: z.number().int().min(1000).max(30000).optional().default(10000),
});

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > 1024 * 1024) throw new Error('Request payload exceeds 1MB limit');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : undefined;
}

/**
 * Starts the Apify Standby Server Actor HTTP listener at /mcp with multi-tenant PPE billing.
 */
export async function startStandbySubstackMcpServer(options?: {
  port?: number;
  allowPrivateHosts?: boolean;
  chargeFn?: (count: number, requestId?: string) => Promise<{ chargedCount: number; reason?: string }>;
}): Promise<{ httpServer: http.Server; port: number; close: () => Promise<void> }> {
  const envPort = Number(process.env.PORT || process.env.ACTOR_WEB_SERVER_PORT || 0) || undefined;
  const targetPort = options?.port ?? envPort ?? (Actor.config.get('standbyPort') || 8080);
  const chargeFn =
    options?.chargeFn ??
    (async (count: number, requestId?: string) => {
      const pricingInfo = Actor.getChargingManager().getPricingInfo();
      if (!pricingInfo.isPayPerEvent) return { chargedCount: count };
      const res = await Actor.charge({
        eventName: 'post-extracted',
        count,
        requestId,
        idempotencyKey: requestId ? `req-${requestId}-${crypto.randomUUID()}` : crypto.randomUUID(),
      });
      return {
        chargedCount: res.chargedCount,
        reason: res.chargedCount < 1 ? 'Pay-per-event budget limit reached.' : undefined,
      };
    });

  const httpServer = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.headers['x-apify-container-server-readiness-probe']) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('Readiness probe OK\n');
      return;
    }
    const reqUrl = new URL(req.url ?? '/', 'http://localhost');
    if (reqUrl.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', mode: 'standby-mcp' }));
      return;
    }
    if (reqUrl.pathname !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found', expectedMcpPath: '/mcp' }));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'method_not_allowed', message: 'Standby /mcp expects POST JSON-RPC.' }));
      return;
    }

    const reqIdHdr = req.headers['x-actor-request-id'] ?? req.headers['x-apify-request-id'];
    const apifyRequestId = Array.isArray(reqIdHdr) ? reqIdHdr[0] : reqIdHdr;

    try {
      const parsedBody = await readJsonBody(req);
      const server = createSubstackMcpServer({
        allowPrivateHosts: options?.allowPrivateHosts ?? process.env.ALLOW_PRIVATE_FETCH === 'true',
        onBillablePosts: (count) => chargeFn(count, apifyRequestId),
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (err) {
      log.error('Standby Substack MCP request failed', { error: err instanceof Error ? err.message : String(err) });
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal_error' }));
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(targetPort, () => {
      httpServer.removeListener('error', reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  return {
    httpServer,
    port: typeof addr === 'object' && addr ? addr.port : targetPort,
    close: () => new Promise<void>((resolve, reject) => httpServer.close((e) => (e ? reject(e) : resolve()))),
  };
}

/**
 * Executes batch Substack archive extraction with PPE billing and SUMMARY record.
 */
export async function runBatchSubstack(
  rawInput: unknown,
  allowPrivateHosts = false
): Promise<{ publicationsScanned: number; postsExtracted: number; stoppedByBudget: boolean }> {
  const inputObj = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {};
  const parsed = ActorInputSchema.parse({
    ...inputObj,
    publications:
      Array.isArray(inputObj.publications) && inputObj.publications.length > 0
        ? inputObj.publications
        : ['https://www.lennysnewsletter.com'],
  });

  const isPayPerEvent = Actor.getChargingManager().getPricingInfo().isPayPerEvent;
  let publicationsScanned = 0;
  let postsExtracted = 0;
  let stoppedByBudget = false;

  for (const publication of parsed.publications) {
    const res = await fetchSubstackPublicationPosts({
      publication,
      sort: parsed.sort,
      maxPosts: parsed.maxPostsPerPublication,
      timeoutMs: parsed.timeoutMs,
      allowPrivateHosts,
    });
    publicationsScanned += 1;

    let toPush = res.posts;
    if (isPayPerEvent && toPush.length > 0) {
      const charge = await Actor.charge({
        eventName: 'post-extracted',
        count: toPush.length,
        idempotencyKey: `sub-${crypto.createHash('sha256').update(publication).digest('hex').slice(0, 12)}-${publicationsScanned}`,
      });
      if (charge.chargedCount < toPush.length) {
        stoppedByBudget = true;
        toPush = toPush.slice(0, Math.max(0, charge.chargedCount));
      }
    }
    if (toPush.length > 0) {
      await Actor.pushData(toPush);
      postsExtracted += toPush.length;
    }
    if (stoppedByBudget) break;
  }

  const summary = { publicationsScanned, postsExtracted, stoppedByBudget };
  await Actor.setValue('SUMMARY', summary);
  return summary;
}

/**
 * Starts the local stdio MCP transport (default for Glama, Claude Desktop, Cursor, and self-hosted CLI).
 */
export async function startStdioMcpServer(options?: { allowPrivateHosts?: boolean }): Promise<void> {
  const server = createSubstackMcpServer({ allowPrivateHosts: options?.allowPrivateHosts ?? process.env.ALLOW_PRIVATE_FETCH === 'true' });
  const transport = new StdioServerTransport();
  const shutdown = async () => {
    try { await transport.close(); } catch {}
    try { await server.close(); } catch {}
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  await server.connect(transport);
}

async function main(): Promise<void> {
  const isExplicitStdio = process.argv.includes('--stdio') || process.env.MCP_TRANSPORT === 'stdio';
  const isExplicitHttp =
    process.argv.includes('--http') ||
    process.env.APIFY_META_ORIGIN === 'STANDBY' ||
    process.env.MCP_STANDBY_MODE === 'true' ||
    process.env.MCP_TRANSPORT === 'http';
  const isApifyBatch =
    process.argv.includes('--batch') ||
    process.env.APIFY_IS_AT_HOME === '1' ||
    Boolean(process.env.APIFY_ACTOR_RUN_ID);

  const useStdio = isExplicitStdio || (!isExplicitHttp && !isApifyBatch);
  if (useStdio) {
    await startStdioMcpServer();
    return;
  }

  const inApifyCloud = process.env.APIFY_IS_AT_HOME === '1' || process.env.APIFY_META_ORIGIN === 'STANDBY';
  if (inApifyCloud || isApifyBatch) {
    await Actor.init();
  }

  if (isExplicitHttp) {
    const standby = await startStandbySubstackMcpServer();
    log.info('Standby Streamable HTTP MCP server listening', { port: standby.port, path: '/mcp' });
    const shutdown = async () => {
      await standby.close();
      if (inApifyCloud) await Actor.exit();
    };
    process.once('SIGINT', () => void shutdown());
    process.once('SIGTERM', () => void shutdown());
    return;
  }

  try {
    const rawInput = await Actor.getInput();
    const summary = await runBatchSubstack(rawInput ?? {}, process.env.ALLOW_PRIVATE_FETCH === 'true');
    log.info('Batch run finished', summary);
  } finally {
    await Actor.exit();
  }
}

const isEntrypoint = Boolean(
  process.argv[1] && (process.argv[1].endsWith('main.js') || process.argv[1].endsWith('main.ts'))
);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
