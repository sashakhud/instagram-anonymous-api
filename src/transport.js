'use strict';

/**
 * Transport helpers for the anonymous Instagram client.
 *
 * Only public web endpoints of instagram.com are used: no login, no
 * sessionid, no third-party services.
 */
const https = require('https');
const zlib = require('zlib');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

/**
 * Plain HTTPS request. Always resolves (never rejects): network failures and
 * timeouts are reported as status 0 with an empty body.
 *
 * @param {string} host
 * @param {string} path
 * @param {object} headers
 * @param {string} [method]
 * @param {string|null} [body]
 * @returns {Promise<{status:number, headers:object, body:string}>}
 */
function req(host, path, headers, method = 'GET', body = null) {
  return new Promise((resolve) => {
    const r = https.request({ hostname: host, path, method, headers, timeout: 15000, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        try {
          const enc = String(res.headers['content-encoding'] || '');
          if (enc.includes('br')) buf = zlib.brotliDecompressSync(buf);
          else if (enc.includes('gzip')) buf = zlib.gunzipSync(buf);
        } catch { /* plain body */ }
        resolve({ status: res.statusCode, headers: res.headers, body: buf.toString('utf8') });
      });
    });
    r.on('error', () => resolve({ status: 0, headers: {}, body: '' }));
    r.on('timeout', () => { r.destroy(); resolve({ status: 0, headers: {}, body: '' }); });
    if (body) r.write(body);
    r.end();
  });
}

/**
 * Big integers (pk, media_id) arrive unquoted in JSON — JSON.parse would lose
 * precision above 2^53. Quote long numbers before parsing.
 */
function safeParse(text) {
  return JSON.parse(text.replace(/([:\[,]\s*)(-?\d{16,})(\s*[,\]}])/g, '$1"$2"$3'));
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** shortcode -> media_id. Pure arithmetic, no network. */
function shortcodeToId(code) {
  if (!code || code.length > 20) return null;
  let id = 0n;
  for (const ch of code) {
    const v = B64.indexOf(ch);
    if (v < 0) return null;
    id = id * 64n + BigInt(v);
  }
  return id > 0n ? id.toString() : null;
}

/** media_id -> shortcode (base64url with the Instagram alphabet). */
function shortcodeFromId(id) {
  let n = BigInt(id);
  let out = '';
  do {
    out = B64[Number(n & 63n)] + out;
    n >>= 6n;
  } while (n > 0n);
  return out;
}

/** Normalise a timeline / reels / highlight item. */
function mediaItem(n) {
  if (!n) return null;
  const imgs = (n.image_versions2 && n.image_versions2.candidates) || [];
  const vids = n.video_versions || [];
  const pt = n.product_type || 'feed';
  const carousel = (n.carousel_media || []).map((c) => {
    const ci = (c.image_versions2 && c.image_versions2.candidates) || [];
    const cv = c.video_versions || [];
    return { image: ci.length ? ci[0].url : null, video: cv.length ? cv[0].url : null };
  });
  return {
    id: String(n.pk || n.id || ''),
    code: n.code || null,
    kind: pt === 'clips' ? 'reel' : pt === 'carousel_container' ? 'carousel' : pt === 'story' ? 'story' : 'post',
    isVideo: n.media_type === 2 || vids.length > 0,
    takenAt: n.taken_at ?? n.taken_at_timestamp ?? null,
    caption: (n.caption && n.caption.text) || '',
    likeCount: n.like_count ?? null,
    commentCount: n.comment_count ?? null,
    image: imgs.length ? imgs[0].url : null,
    video: vids.length ? vids[0].url : null,
    width: n.original_width || (imgs[0] && imgs[0].width) || null,
    height: n.original_height || (imgs[0] && imgs[0].height) || null,
    carousel,
    carouselCount: carousel.length,
  };
}

/** Normalise a comment: text, like count, author username. */
function commentItem(n) {
  return {
    id: String(n.pk || ''),
    text: n.text || '',
    createdAt: n.created_at ?? null,
    likeCount: n.comment_like_count ?? 0,
    replyCount: n.child_comment_count ?? 0,
    parentId: n.parent_comment_id ? String(n.parent_comment_id) : null,
    user: n.user ? {
      pk: String(n.user.pk),
      username: n.user.username,
      profilePic: n.user.profile_pic_url || '',
    } : null,
  };
}

/** Normalise a short account entry (similar accounts, suggestions). */
function accountItem(u) {
  return {
    pk: String(u.pk || ''),
    username: u.username || '',
    fullName: u.full_name || '',
    isVerified: !!u.is_verified,
    profilePic: u.profile_pic_url || '',
  };
}

module.exports = {
  req, safeParse, shortcodeToId, shortcodeFromId,
  mediaItem, commentItem, accountItem, UA,
};
