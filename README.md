# Anonymous Instagram Research

A research project exploring which Instagram data can be obtained **fully
anonymously** — without login, without a sessionid, without a logged-in
account and without third-party APIs. Only public `instagram.com` web endpoints
are used: guest cookies, the LSD token and GraphQL document ids of the web
client.

## What can be obtained anonymously

| Data | Notes |
|---|---|
| Profile | username, id (pk), **posts count**, followers, following, biography, avatar, private flag |
| Similar accounts | 50 accounts in one request |
| Posts and Reels | all items with like count, comment count and publication date; pagination until the end |
| Comments | all comments of any post or Reel with the like count of each comment and the author's username |
| Last story time | `latest_reel_media` (unix seconds) and `has_public_story` — tells whether the account has active stories today |
| Highlight folders | 10 folders with names and covers |
| Suggestions | an exact username is confirmed (the account exists and its basic fields are returned) |

### What is NOT available anonymously

- **Active stories** — closed on every channel (oEmbed, GraphQL, SSR, mobile
  API). Only the timestamp of the last story is visible, not the stories
  themselves.
- **Highlight content** — Instagram blocked anonymous access to highlight
  data after my actions (see below; as of December 2026). The folder list with
  names and covers is still returned by the profile query.
- **Prefix suggestions** while typing — require a logged-in session; only an
  exact username can be confirmed anonymously.
- Followers / following lists, tagged and reposts tabs, view counts.

## Highlights: Instagram blocked access after my actions

During the research, highlight folders were **fully accessible anonymously**
through the GraphQL operation `29292672877070829` (see `src/instagram.js`).
Folder content included items with images, videos and dates.

After my actions — the anonymous highlight requests made during this research —
Instagram blocked anonymous access to highlight data: the same requests now
return an empty connection (`{"reels":{}}`, `edges: []`) and the SSR highlight
page returns an error page. The folder list (names, covers) still comes from
the profile query. The highlight code is kept in this repository as part of the
research record.

## Code

| File | Contents |
|---|---|
| `src/transport.js` | HTTP, JSON helpers, shortcode conversion, item normalisers |
| `src/instagram.js` | anonymous client: guest session, GraphQL, profile, profile embed, highlight content, similar accounts |
| `src/api.js` | high-level API: profile, posts, reels, comments, related accounts, highlight folders/content, suggestions |
| `index.js` | package entry point |

No site or web interface is included — the repository contains only the
methods (library code).

## Disclaimer

This is a research project, not affiliated with Meta or Instagram. It uses
only public web endpoints without authentication. Automated access may violate
Instagram's Terms of Use — use at your own risk. The code does not store
anything; it only returns data to the caller. Do not use it for spam, mass
collection or processing of personal data without a legal basis.
