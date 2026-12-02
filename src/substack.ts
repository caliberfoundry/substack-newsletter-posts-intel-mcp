import { assertSafePublicPublicationUrl } from './ssrf.js';

export interface SubstackPostRecord {
  publicationUrl: string;
  postId: string | number | null;
  title: string;
  subtitle: string | null;
  slug: string | null;
  canonicalUrl: string;
  postType: string | null;
  audience: string | null;
  isPaidOnly: boolean;
  reactionCount: number | null;
  commentCount: number | null;
  restacks: number | null;
  wordcount: number | null;
  publishedAt: string;
  extractedAt: string;
}

export interface PublicationAnalyticsSummary {
  publicationUrl: string;
  postsAnalyzed: number;
  paidOnlyCount: number;
  freeCount: number;
  paywallRatioPercent: number;
  avgReactions: number;
  avgComments: number;
  avgWordcount: number;
  error: string | null;
}

const USER_AGENT = 'CaliberFoundrySubstackIntelBot/1.0 (+https://caliberfoundry.com)';

function stripTags(val: string | undefined | null): string {
  return (val ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalizes Substack archive JSON payloads (supports both `{ posts: [...] }` and bare array responses).
 */
export function normalizeSubstackArchivePayload(
  payload: unknown,
  origin: string,
  extractedAt: string
): SubstackPostRecord[] {
  const arr = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object' && Array.isArray((payload as { posts?: unknown }).posts)
      ? ((payload as { posts: unknown[] }).posts)
      : [];

  return arr
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((p) => {
      const audience = typeof p.audience === 'string' ? p.audience : null;
      const slug = typeof p.slug === 'string' ? p.slug : null;
      const canonicalUrl =
        typeof p.canonical_url === 'string' && p.canonical_url
          ? p.canonical_url
          : slug
            ? `${origin}/p/${slug}`
            : origin;

      return {
        publicationUrl: origin,
        postId: typeof p.id === 'number' || typeof p.id === 'string' ? p.id : null,
        title: String(p.title ?? 'Untitled'),
        subtitle: typeof p.subtitle === 'string' && p.subtitle.trim() ? p.subtitle.trim() : null,
        slug,
        canonicalUrl,
        postType: typeof p.type === 'string' ? p.type : null,
        audience,
        isPaidOnly: audience === 'only_paid',
        reactionCount: typeof p.reaction_count === 'number' ? p.reaction_count : null,
        commentCount: typeof p.comment_count === 'number' ? p.comment_count : null,
        restacks: typeof p.restacks === 'number' ? p.restacks : null,
        wordcount: typeof p.wordcount === 'number' ? p.wordcount : null,
        publishedAt: typeof p.post_date === 'string' ? p.post_date : extractedAt,
        extractedAt,
      };
    });
}

/**
 * Parses RSS XML fallback into normalized Substack post records when archive JSON is unavailable.
 */
export function parseSubstackRssFallback(xml: string, origin: string, extractedAt: string): SubstackPostRecord[] {
  const out: SubstackPostRecord[] = [];
  const tagVal = (block: string, tag: string): string =>
    stripTags(block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'))?.[1] ?? '');

  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const b = m[1];
    const title = tagVal(b, 'title');
    const link = tagVal(b, 'link');
    if (!title || !link) continue;
    const pubDate = tagVal(b, 'pubDate');
    out.push({
      publicationUrl: origin,
      postId: tagVal(b, 'guid') || null,
      title,
      subtitle: tagVal(b, 'description').slice(0, 220) || null,
      slug: null,
      canonicalUrl: link,
      postType: 'newsletter',
      audience: null,
      isPaidOnly: false,
      reactionCount: null,
      commentCount: null,
      restacks: null,
      wordcount: null,
      publishedAt: pubDate && Number.isFinite(Date.parse(pubDate)) ? new Date(pubDate).toISOString() : extractedAt,
      extractedAt,
    });
  }
  return out;
}

/**
 * Computes paywall ratio and average engagement metrics for a publication's extracted posts.
 */
export function summarizePublicationAnalytics(
  publicationUrl: string,
  posts: SubstackPostRecord[],
  error: string | null = null
): PublicationAnalyticsSummary {
  const n = posts.length;
  const paidOnlyCount = posts.filter((p) => p.isPaidOnly).length;
  const freeCount = n - paidOnlyCount;
  const avg = (vals: Array<number | null>): number => {
    const nums = vals.filter((v): v is number => typeof v === 'number');
    return nums.length ? Math.round(nums.reduce((a, b) => a + b, 0) / nums.length) : 0;
  };
  return {
    publicationUrl,
    postsAnalyzed: n,
    paidOnlyCount,
    freeCount,
    paywallRatioPercent: n ? Math.round((paidOnlyCount / n) * 100) : 0,
    avgReactions: avg(posts.map((p) => p.reactionCount)),
    avgComments: avg(posts.map((p) => p.commentCount)),
    avgWordcount: avg(posts.map((p) => p.wordcount)),
    error,
  };
}

/**
 * Fetches archive JSON (or /feed RSS fallback) from a Substack publication.
 */
export async function fetchSubstackPublicationPosts(options: {
  publication: string;
  sort?: 'new' | 'top';
  maxPosts?: number;
  timeoutMs?: number;
  allowPrivateHosts?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<{ summary: PublicationAnalyticsSummary; posts: SubstackPostRecord[] }> {
  const extractedAt = new Date().toISOString();
  const maxPosts = Math.max(1, Math.min(options.maxPosts ?? 10, 100));
  const timeoutMs = options.timeoutMs ?? 10000;
  const fetchImpl = options.fetchImpl ?? fetch;

  let parsedUrl: URL;
  try {
    parsedUrl = await assertSafePublicPublicationUrl(options.publication, options.allowPrivateHosts ?? false);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { summary: summarizePublicationAnalytics(options.publication, [], msg), posts: [] };
  }

  const origin = parsedUrl.origin;
  const sort = options.sort ?? 'new';

  try {
    const res = await fetchImpl(`${origin}/api/v1/archive?sort=${sort}&limit=${maxPosts}`, {
      headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      const json = await res.json();
      const posts = normalizeSubstackArchivePayload(json, origin, extractedAt).slice(0, maxPosts);
      if (posts.length > 0) {
        return { summary: summarizePublicationAnalytics(origin, posts), posts };
      }
    }
  } catch {
    // Fallback to RSS feed below
  }

  try {
    const rssRes = await fetchImpl(`${origin}/feed`, {
      headers: { 'user-agent': USER_AGENT, accept: 'application/rss+xml, application/xml, text/xml' },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!rssRes.ok) throw new Error(`HTTP ${rssRes.status} from ${origin}/feed`);
    const posts = parseSubstackRssFallback(await rssRes.text(), origin, extractedAt).slice(0, maxPosts);
    return { summary: summarizePublicationAnalytics(origin, posts), posts };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { summary: summarizePublicationAnalytics(origin, [], msg), posts: [] };
  }
}
