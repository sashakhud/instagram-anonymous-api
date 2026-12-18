'use strict';

/**
 * Anonymous Instagram client.
 *
 * Uses only public instagram.com web endpoints:
 *   - guest cookies + LSD token from the home page;
 *   - POST /api/graphql with a string doc_id and the web app id.
 *
 * No login, no sessionid, no third-party APIs.
 */
const { req, safeParse, mediaItem, UA } = require('./transport');

/** GraphQL document ids used by the anonymous client. */
const DOC = {
  PROFILE: '27981003384861049',       // PolarisProfileLoggedOutWWWQuery
  HIGHLIGHTS: '29292672877070829',    // PolarisStoriesV3HighlightsLoggedOutPageQuery
  COMMENTS: '29066632289630283',      // PolarisLoggedOutDesktopWWWPostCommentsPaginationQuery
  RELATED: '35442080455438903',       // PolarisAYMLFollowChainingListLoggedOutWWWQuery
};

/**
 * Guest session: cookie jar + LSD token from instagram.com. Valid for one hour.
 * /api/graphql needs csrftoken and lsd, otherwise it answers with HTML.
 */
class Session {
  constructor() { this.jar = {}; this.lsd = null; this.at = 0; }

  async ensure() {
    if (this.lsd && Date.now() - this.at < 3600_000) return true;
    const home = await req('www.instagram.com', '/', { 'User-Agent': UA, accept: 'text/html,application/xhtml+xml' });
    if (home.status !== 200) return false;
    (home.headers['set-cookie'] || []).forEach((c) => {
      const pair = c.split(';')[0];
      const i = pair.indexOf('=');
      if (i > 0) this.jar[pair.slice(0, i)] = pair.slice(i + 1);
    });
    const m = home.body.match(/"LSD",\[\],\{"token":"([^"]+)"/);
    this.lsd = m ? m[1] : null;
    this.at = Date.now();
    return !!this.lsd;
  }

  cookie() { return Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; '); }

  headers(extra = {}) {
    return {
      'User-Agent': UA,
      accept: '*/*',
      'X-IG-App-ID': '936619743392459',
      'X-ASBD-ID': '129477',
      'X-IG-WWW-Claim': '0',
      'X-Requested-With': 'XMLHttpRequest',
      cookie: this.cookie(),
      'X-CSRFToken': this.jar.csrftoken || '',
      'X-FB-LSD': this.lsd || '',
      origin: 'https://www.instagram.com',
      referer: 'https://www.instagram.com/',
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
      ...extra,
    };
  }
}

/**
 * Soft rate limiter: at most `perSec` requests per second per process.
 * A slot is reserved before waiting so concurrent callers cannot wake up
 * together (the TOCTOU race of a naive "read last, wait, write" limiter).
 */
class Limiter {
  constructor(perSec) { this.gap = 1000 / perSec; this.next = 0; }

  async wait() {
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + this.gap;
    const delay = at - now;
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
  }
}

class IGError extends Error {
  constructor(kind, message, detail) {
    super(message);
    this.kind = kind; // rate_limit | unauthorized | not_found | network | malformed
    this.detail = detail;
  }
}

class Instagram {
  constructor({ ratePerSec = 2 } = {}) {
    this.sess = new Session();
    this.limiter = new Limiter(ratePerSec);
  }

  async gql(docId, variables, referer) {
    await this.limiter.wait();
    if (!(await this.sess.ensure())) throw new IGError('network', 'Could not open an instagram.com guest session');

    // doc_id must be a string: 17 digits exceed 2^53.
    const body =
      'lsd=' + encodeURIComponent(this.sess.lsd) +
      '&variables=' + encodeURIComponent(JSON.stringify(variables)) +
      '&doc_id=' + String(docId) +
      '&av=0&dpr=1&__a=1&__ccg=UNKNOWN&__comet_req=7&server_timestamps=true';

    const r = await req('www.instagram.com', '/api/graphql',
      this.sess.headers({ 'content-type': 'application/x-www-form-urlencoded', referer: referer || 'https://www.instagram.com/' }),
      'POST', body);

    if (!r.body) throw new IGError('network', 'Empty response from instagram.com');
    if (r.status === 429) throw new IGError('rate_limit', 'Instagram rate limit reached');

    let json;
    try { json = safeParse(r.body); } catch { throw new IGError('malformed', 'Response is not JSON', r.body.slice(0, 200)); }

    // GraphQL errors arrive inside HTTP 200 — inspect the body.
    if (json.errors && json.errors.length) {
      const code = json.errors[0].code;
      if (code === 1675004) throw new IGError('rate_limit', 'Instagram request limit');
      if (code === 1675002) throw new IGError('unauthorized', 'Instagram closed this query for anonymous access');
      throw new IGError('malformed', json.errors[0].message || 'GraphQL error', json.errors[0]);
    }
    return json.data;
  }

  // ── profile ───────────────────────────────────────────────────────────────
  /**
   * Profile fields available anonymously: pk, username, full name, biography,
   * avatar, private flag, followers, following, latest story timestamp and
   * the highlight folders (id, title, cover).
   *
   * `postsCount` is normally null here: the anonymous GraphQL profile does not
   * return media_count. Use profileEmbed() for the exact posts_count.
   */
  async profile(username) {
    const data = await this.gql(DOC.PROFILE,
      { username, __relay_internal__pv__PolarisSEOIsCrawlerrelayprovider: false },
      `https://www.instagram.com/${username}/`);

    // The anonymous answer puts the user under xig_user_by_username, not user.
    const u = data && (data.user || data.xig_user_by_username);
    if (!u) return null;

    const hl = (u.lox_highlights_connection && u.lox_highlights_connection.edges) || [];
    return {
      pk: u.pk,
      username: u.username,
      fullName: u.full_name || '',
      biography: u.biography || '',
      profilePic: u.profile_pic_url,
      isPrivate: !!u.is_private,
      isVerified: !!u.is_verified,
      followers: u.follower_count ?? null,
      following: u.following_count ?? null,
      postsCount: u.media_count ?? null,
      latestReelMedia: u.latest_reel_media || 0,
      hasPublicStory: typeof u.has_public_story === 'boolean' ? u.has_public_story : null,
      hasClips: !!u.has_any_clips,
      pronouns: Array.isArray(u.pronouns) ? u.pronouns : [],
      bioLinks: (u.bio_links || []).map((b) => b.url).filter(Boolean),
      highlights: hl.map((e) => ({
        id: e.node.id,
        title: e.node.title || '',
        cover: e.node.cover_media_cropped_thumbnail_url || '',
      })),
    };
  }

  // ── profile embed ─────────────────────────────────────────────────────────
  /**
   * The /<username>/embed/ page carries contextJSON with the exact posts_count
   * and has_public_story. The anonymous GraphQL profile returns media_count
   * as null, so this is the source for the exact number of posts.
   *
   * @returns {Promise<{postsCount:number|null, followers:number|null, hasPublicStory:boolean, ownerId:string|null}|null>}
   */
  async profileEmbed(username) {
    const r = await req('www.instagram.com', `/${encodeURIComponent(username)}/embed/`, {
      'User-Agent': UA,
      accept: 'text/html,application/xhtml+xml',
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'iframe',
    });
    if (r.status !== 200) return null;
    const m = r.body.match(/contextJSON["']?\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (!m) return null;
    try {
      const ctx = JSON.parse(JSON.parse('"' + m[1] + '"'));
      const d = ctx.context || ctx;
      return {
        postsCount: typeof d.posts_count === 'number' ? d.posts_count : null,
        followers: typeof d.followers_count === 'number' ? d.followers_count : null,
        hasPublicStory: d.has_public_story === true,
        ownerId: d.owner_id ? String(d.owner_id) : null,
      };
    } catch { return null; }
  }

  // ── highlight content ─────────────────────────────────────────────────────
  /**
   * Full content of one highlight folder.
   *
   * All five variables are required — otherwise the server silently returns
   * an empty connection. The items arrive under
   * xdt_api__v1__feed__reels_media__connection, not reels_media.
   *
   * Note: during the research this returned the complete folder. After the
   * findings were documented Instagram changed behaviour and closed anonymous
   * access to highlight content: the connection now comes back empty
   * (edges: []). The code is kept as part of the research record.
   */
  async highlightItems(highlightId) {
    const rid = String(highlightId).startsWith('highlight:') ? String(highlightId) : `highlight:${highlightId}`;
    const data = await this.gql(DOC.HIGHLIGHTS, {
      apply_new_highlights_filter: false,
      first: 100,
      initial_reel_id: rid,
      reel_ids: [rid],
      __relay_internal__pv__PolarisCommunityNoteStoriesLabelEnabledrelayprovider: true,
    }, 'https://www.instagram.com/');

    const conn = data && (data.xdt_api__v1__feed__reels_media__connection || data.reels_media);
    const reels = Array.isArray(conn) ? conn : ((conn && conn.edges) || []).map((e) => e && e.node).filter(Boolean);
    const items = [];
    reels.forEach((reel) => { (reel.items || []).forEach((it) => items.push(it)); });
    return items.map(mediaItem).filter(Boolean);
  }

  // ── similar accounts ──────────────────────────────────────────────────────
  /**
   * 50 similar accounts for a profile, in one anonymous request (no cursor).
   * Verified: 50/50 with pk, username, full_name, is_verified, profile_pic_url.
   */
  async relatedAccounts(pk) {
    const data = await this.gql(DOC.RELATED, { id: String(pk) }, 'https://www.instagram.com/');
    const root = data && data.xig_user_by_igid_v2;
    const list = (root && root.ayml_logged_out) || [];
    return list.map((u) => ({
      pk: String(u.pk || ''),
      igid: u.id ? String(u.id) : null,
      username: u.username || '',
      fullName: u.full_name || '',
      isVerified: !!u.is_verified,
      profilePic: u.profile_pic_url || '',
    })).filter((u) => u.username);
  }
}

module.exports = { Instagram, IGError, Session, Limiter, DOC };
