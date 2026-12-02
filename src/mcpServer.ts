import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { fetchSubstackPublicationPosts } from './substack.js';

export interface McpServerOptions {
  allowPrivateHosts?: boolean;
  onBillablePosts?: (count: number) => Promise<{ chargedCount: number; reason?: string }>;
}

/**
 * Builds an MCP server exposing read-only Substack publication analytics and archive post extraction tools.
 */
export function createSubstackMcpServer(options?: McpServerOptions): McpServer {
  const server = new McpServer({
    name: 'caliberfoundry-substack-newsletter-intel',
    version: '1.0.0',
  });

  server.registerTool(
    'analyze_substack_publication',
    {
      title: 'Analyze Substack Publication Paywall & Engagement',
      description: 'Computes paywall ratio, average likes, comments, and wordcount for any custom or *.substack.com publication.',
      inputSchema: {
        publication: z.string().min(2).describe('Publication URL or slug (e.g. https://www.lennysnewsletter.com).'),
        sampleSize: z.number().int().min(3).max(50).optional().default(15).describe('Recent posts to sample.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ publication, sampleSize }) => {
      if (options?.onBillablePosts) {
        const charge = await options.onBillablePosts(1);
        if (charge.chargedCount < 1) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: 'charge_limit_reached', reason: charge.reason }) }] };
        }
      }
      const res = await fetchSubstackPublicationPosts({
        publication,
        sort: 'new',
        maxPosts: sampleSize,
        allowPrivateHosts: options?.allowPrivateHosts ?? false,
      });
      return { content: [{ type: 'text', text: JSON.stringify({ summary: res.summary, latestTitles: res.posts.slice(0, 5).map((p) => p.title) }, null, 2) }] };
    }
  );

  server.registerTool(
    'extract_substack_posts',
    {
      title: 'Extract Substack Archive Posts & Engagement',
      description: 'Extracts Substack archive posts with audience/paywall tier, likes, comments, restacks, wordcount, and canonical URLs.',
      inputSchema: {
        publication: z.string().min(2).describe('Publication URL or slug.'),
        sort: z.enum(['new', 'top']).optional().default('new').describe('Sort order (new or top).'),
        maxPosts: z.number().int().min(1).max(50).optional().default(10).describe('Max posts to extract.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ publication, sort, maxPosts }) => {
      const res = await fetchSubstackPublicationPosts({
        publication,
        sort,
        maxPosts,
        allowPrivateHosts: options?.allowPrivateHosts ?? false,
      });
      if (options?.onBillablePosts && res.posts.length > 0) {
        const charge = await options.onBillablePosts(res.posts.length);
        if (charge.chargedCount < 1) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: 'charge_limit_reached', reason: charge.reason }) }] };
        }
        res.posts = res.posts.slice(0, charge.chargedCount);
      }
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
  );

  return server;
}
