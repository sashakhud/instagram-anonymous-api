'use strict';

/**
 * High-level anonymous API.
 *
 * Everything here works without a login and without a sessionid:
 *   - profile (name, pk, posts count, followers, following, bio, avatar,
 *     private flag);
 *   - 50 similar accounts;
 *   - all posts and Reels with like/comment counts and publication date;
 *   - all comments of any post or Reel with likes and author username;
 *   - last story timestamp (latest_reel_media / has_public_story);
 *   - 10 highlight folders with titles and covers;
 *   - exact username confirmation (suggestions).
 */
const { mediaItem, commentItem, accountItem, shortcodeToId } = require('./transport');

const POSTS_DOC = '29418770094481428'; // PolarisOwnerToTimelineMediaLoggedOutQuery
const COMMENTS_DOC = '29066632289630283'; // PolarisLoggedOutDesktopWWWPostCommentsPaginationQuery

const POSTS_PV = {
  __relay_internal__pv__PolarisShortDramaEnabledrelayprovider: false,
  __relay_internal__pv__PolarisProductTagIndicatorEnabledrelayprovider: false,
  __relay_internal__pv__PolarisLinksInMediaEnabledrelayprovider: false,
  __relay_internal__pv__PolarisThreadsStyleCommentsEnabledrelayprovider: false,
};

const PAGE_DEFAULT = 12;
const PAGE_MAX = 50;

function clampFirst(n, dflt = PAGE_DEFAULT) {
  const v = Number.parseInt(n, 10);
  if (!Number.isFinite(v) || v <= 0) return dflt;
  return Math.min(v, PAGE_MAX);
}

class Api {
  constructor(ig) {
    this.ig = ig;
    this.pkCache = new Map(); // username -> { pk, at }
  }

  /** Resolve username to pk with a 30-minute cache. */
  async resolvePk(username) {
    const key = String(username || '').toLowerCase();
    const hit = this.pkCache.get(key);
    if (hit && Date.now() - hit.at < 30 * 60_000) return hit.pk;
    const p = await this.ig.profile(username);
    if (!p) return null;
    this.pkCache.set(key, { pk: p.pk, at: Date.now() });
    return p.pk;
  }

  // ── profile ───────────────────────────────────────────────────────────────
  /**
   * Profile data. postsCount comes from the profile embed page (the anonymous
   * GraphQL profile returns media_count = null); hasPublicStory comes from the
   * same embed.
   */
  async profile(username) {
    const p = await this.ig.profile(username);
    if (!p) return null;

    let embed = null;
    try { embed = await this.ig.profileEmbed(username); } catch { /* optional */ }

    return {
      pk: String(p.pk),
      username: p.username,
      fullName: p.fullName,
      biography: p.biography,
      profilePic: p.profilePic,
      isPrivate: p.isPrivate,
      isVerified: p.isVerified,
      postsCount: (embed && embed.postsCount != null) ? embed.postsCount : (p.postsCount ?? null),
      followers: p.followers,
      following: p.following,
      hasClips: p.hasClips,
      highlightFolders: p.highlights.length,
      latestReelMedia: p.latestReelMedia || null,
      hasPublicStory: embed ? embed.hasPublicStory : p.hasPublicStory,
    };
  }

  // ── posts and Reels ───────────────────────────────────────────────────────
  /**
   * One page of the timeline. The Instagram timeline mixes Reels and regular
   * posts; `only: 'reels'` keeps only clips, `only: 'posts'` drops them.
   *
   * @param {string} username
   * @param {{first?:number, after?:string|null, only?:'reels'|'posts'}} [opts]
   * @returns {Promise<{items:object[], hasNext:boolean, endCursor:string|null, pageSize:number, scanned:number}|null>}
   */
  async posts(username, { first, after, only } = {}) {
    const pk = await this.resolvePk(username);
    if (!pk) return null;
    const n = clampFirst(first);

    // For Reels only one page usually yields fewer than n items (the timeline
    // is mixed), so keep pulling pages until n items are collected.
    const wantReels = only === 'reels';
    const maxPages = wantReels ? 6 : 1;

    const collected = [];
    const seenIds = new Set(); // pages can overlap at the cursor boundary
    let cursor = after || null;
    let pages = 0;
    let hasNext = false;
    let endCursor = null;
    let mediaSeen = 0;

    do {
      const vars = { ...POSTS_PV, additional_media_to_fetch: null, after: cursor, first: n, media_id_to_filter: null, owner_id: pk };
      const data = await this.ig.gql(POSTS_DOC, vars, `https://www.instagram.com/${username}/`);
      const conn = (data && data.xdt_get_owner_to_timeline_media_logged_out) || {};
      const edges = conn.edges || [];

      let items = edges.map((e) => mediaItem(e.node)).filter(Boolean);
      mediaSeen += items.length;

      if (wantReels) items = items.filter((i) => i.kind === 'reel');
      else if (only === 'posts') items = items.filter((i) => i.kind !== 'reel');
      items = items.filter((i) => !seenIds.has(i.id) && seenIds.add(i.id));

      collected.push(...items);

      const pi = conn.page_info || {};
      hasNext = !!pi.has_next_page;
      endCursor = pi.end_cursor || null;

      if (!wantReels || collected.length >= n || !hasNext || !endCursor) break;
      cursor = endCursor;
      pages++;
    } while (pages < maxPages);

    return {
      // For Reels several pages may have been pulled: return everything so the
      // next request after endCursor does not skip the overflow items.
      items: wantReels ? collected : collected.slice(0, n),
      hasNext: hasNext || (!wantReels && collected.length > n),
      endCursor,
      pageSize: n,
      scanned: mediaSeen,
    };
  }

  /** One page of Reels (posts filtered by kind === 'reel'). */
  async reels(username, { first, after } = {}) {
    const r = await this.posts(username, { first, after, only: 'reels' });
    if (!r) return null;
    return { items: r.items, total: r.items.length, hasNext: r.hasNext, endCursor: r.endCursor };
  }

  /**
   * Page through the whole timeline (posts + Reels, or only one kind) until
   * Instagram reports has_next_page = false.
   */
  async allPosts(username, { only, pageSize = 50, maxPages = 100 } = {}) {
    const items = [];
    const seen = new Set();
    let after = null;
    for (let page = 0; page < maxPages; page++) {
      const r = await this.posts(username, { first: pageSize, after, only });
      if (!r) return null;
      for (const it of r.items) {
        if (!seen.has(it.id)) { seen.add(it.id); items.push(it); }
      }
      if (!r.hasNext || !r.endCursor) break;
      after = r.endCursor;
    }
    return items;
  }

  // ── comments ──────────────────────────────────────────────────────────────
  /**
   * One page of comments for a post or Reel.
   * Accepts a numeric media_id or a shortcode (shortcode is decoded locally).
   * Each comment carries its like count and the author's username.
   */
  async comments(mediaIdOrCode, { first, after } = {}) {
    const raw = String(mediaIdOrCode || '').trim();
    const mediaId = /^\d+$/.test(raw) ? raw : shortcodeToId(raw);
    if (!mediaId) return null;

    const vars = { media_id: String(mediaId), first: clampFirst(first, 20) };
    if (after) vars.after = after;
    const data = await this.ig.gql(COMMENTS_DOC, vars, 'https://www.instagram.com/');
    const conn = ((data && data.xig_polaris_media) || {}).comments_connection || {};
    const pi = conn.page_info || {};
    return {
      items: (conn.edges || []).map((e) => commentItem(e.node || {})),
      hasNext: !!pi.has_next_page,
      endCursor: pi.end_cursor || null,
    };
  }

  // ── similar accounts ──────────────────────────────────────────────────────
  /** 50 similar accounts for the profile. */
  async related(username) {
    const pk = await this.resolvePk(username);
    if (!pk) return null;
    const data = await this.ig.gql('35442080455438903', { id: String(pk) }, `https://www.instagram.com/${username}/`);
    const root = (data && data.xig_user_by_igid_v2) || {};
    return (root.ayml_logged_out || []).map(accountItem).filter((a) => a.username);
  }

  // ── highlights ────────────────────────────────────────────────────────────
  /**
   * Highlight folders from the profile query: up to 10 folders with id, title
   * and cover. The anonymous document caps the list at 10.
   */
  async highlightFolders(username) {
    const p = await this.ig.profile(username);
    if (!p) return null;
    return p.highlights.map((h) => ({ id: h.id, title: h.title, cover: h.cover }));
  }

  /**
   * Full content of one highlight folder.
   * Note: Instagram closed anonymous access to highlight content after the
   * research findings — this now returns an empty list (see README).
   */
  async highlightContent(folderId) {
    return this.ig.highlightItems(folderId);
  }

  // ── suggestions ───────────────────────────────────────────────────────────
  /**
   * Exact username confirmation: if the whole username is typed, the anonymous
   * profile query confirms the account exists and returns its basic fields.
   * Prefix suggestions need a logged-in session and are not part of this
   * anonymous client.
   */
  async exactUsername(name) {
    if (!/^[a-zA-Z0-9._]{1,30}$/.test(name)) return null;
    try {
      const p = await this.ig.profile(name);
      if (!p || !p.username) return null;
      return {
        pk: String(p.pk || ''),
        username: p.username,
        fullName: p.fullName || '',
        isVerified: !!p.isVerified,
        profilePic: p.profilePic || '',
      };
    } catch { return null; }
  }

  /** Search-as-you-type: only the exact username can be confirmed anonymously. */
  async search(query) {
    const q = String(query || '').trim();
    if (!q) return { available: false, items: [], exact: false, reason: 'empty query' };
    const exact = await this.exactUsername(q);
    if (exact) return { available: true, items: [exact], exact: true, reason: null };
    return { available: false, items: [], exact: false, reason: 'prefix suggestions require a session' };
  }
}

module.exports = { Api, clampFirst, PAGE_DEFAULT, PAGE_MAX, POSTS_DOC, COMMENTS_DOC };
