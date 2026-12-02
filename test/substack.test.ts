import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Actor, Dataset } from 'apify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { runBatchSubstack, startStandbySubstackMcpServer } from '../src/main.js';
import { fetchSubstackPublicationPosts, normalizeSubstackArchivePayload, summarizePublicationAnalytics } from '../src/substack.js';

function textOf(res: { content?: unknown; toolResult?: unknown }): string {
  const items = (res.content ?? []) as Array<{ type: string; text?: string }>;
  return items[0]?.text ?? '';
}

test('normalizeSubstackArchivePayload and summarizePublicationAnalytics compute paywall ratios', () => {
  const posts = normalizeSubstackArchivePayload(
    {
      posts: [
        { id: 1, title: 'Free Post', slug: 'free-post', audience: 'everyone', reaction_count: 100, comment_count: 10, wordcount: 1200 },
        { id: 2, title: 'Paid Post', slug: 'paid-post', audience: 'only_paid', reaction_count: 200, comment_count: 30, wordcount: 2400 },
      ],
    },
    'https://example.substack.com',
    '2026-12-02T00:00:00Z'
  );
  assert.equal(posts.length, 2);
  assert.equal(posts[1].isPaidOnly, true);

  const summary = summarizePublicationAnalytics('https://example.substack.com', posts);
  assert.equal(summary.paywallRatioPercent, 50);
  assert.equal(summary.avgReactions, 150);
  assert.equal(summary.avgWordcount, 1800);
});

test('fetchSubstackPublicationPosts blocks private/SSRF targets when allowPrivateHosts is false', async () => {
  const res = await fetchSubstackPublicationPosts({
    publication: 'http://127.0.0.1:9000',
    allowPrivateHosts: false,
  });
  assert.match(res.summary.error ?? '', /Blocked private IP/);
  assert.equal(res.posts.length, 0);
});

test('Standby Server Actor (/mcp) handles readiness probe, billing, and budget cutoff', async () => {
  const mockSubstack = http.createServer((req, res) => {
    if (req.url?.startsWith('/api/v1/archive')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ posts: [{ id: 10, title: 'Mock Issue', slug: 'mock-issue', audience: 'everyone', reaction_count: 42 }] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => mockSubstack.listen(0, '127.0.0.1', resolve));
  const addr = mockSubstack.address() as AddressInfo;

  let allow = true;
  const standby = await startStandbySubstackMcpServer({
    port: 0,
    allowPrivateHosts: true,
    chargeFn: async (count) => (!allow ? { chargedCount: 0, reason: 'Budget exhausted' } : { chargedCount: count }),
  });

  try {
    const probe = await fetch(`http://127.0.0.1:${standby.port}/`, {
      headers: { 'x-apify-container-server-readiness-probe': '1' },
    });
    assert.equal(probe.status, 200);

    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${standby.port}/mcp`));
    const client = new Client({ name: 'substack-standby-test', version: '1.0.0' });
    await client.connect(transport);

    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map((t) => t.name).sort(), ['analyze_substack_publication', 'extract_substack_posts']);

    const okRes = await client.callTool({
      name: 'analyze_substack_publication',
      arguments: { publication: `http://127.0.0.1:${addr.port}`, sampleSize: 5 },
    });
    const parsed = JSON.parse(textOf(okRes));
    assert.equal(parsed.summary.postsAnalyzed, 1);

    allow = false;
    const blocked = await client.callTool({
      name: 'extract_substack_posts',
      arguments: { publication: `http://127.0.0.1:${addr.port}`, maxPosts: 5 },
    });
    assert.equal(blocked.isError, true);
    assert.match(textOf(blocked), /charge_limit_reached/);
    await transport.close();
  } finally {
    await standby.close();
    await new Promise<void>((resolve) => mockSubstack.close(() => resolve()));
  }
});

test('Live integration + Batch Dataset & SUMMARY KVS test on lennysnewsletter.com', async () => {
  const tmpStorage = await fs.mkdtemp(path.join(os.tmpdir(), 'apify-substack-test-'));
  process.env.CRAWLEE_STORAGE_DIR = tmpStorage;
  process.env.APIFY_LOCAL_STORAGE_DIR = tmpStorage;

  try {
    await Actor.init({ gracefulShutdown: false });
    const summary = await runBatchSubstack({
      publications: ['https://www.lennysnewsletter.com'],
      sort: 'new',
      maxPostsPerPublication: 3,
      timeoutMs: 10000,
    });
    assert.equal(summary.publicationsScanned, 1);
    assert.equal(summary.postsExtracted, 3);

    const dataset = await Dataset.open();
    const { items } = await dataset.getData();
    assert.equal(items.length, 3);
    assert.ok(typeof items[0].title === 'string' && items[0].title.length > 0);

    const kvsSummary = await Actor.getValue<Record<string, unknown>>('SUMMARY');
    assert.deepEqual(kvsSummary, summary);
  } finally {
    await Actor.exit({ exit: false });
    delete process.env.CRAWLEE_STORAGE_DIR;
    delete process.env.APIFY_LOCAL_STORAGE_DIR;
    await fs.rm(tmpStorage, { recursive: true, force: true });
  }
});
