/**
 * MaxPlay Cloudflare Edge Worker + D1 Database (maxplay-db)
 * Serves static catalog shards/assets via env.ASSETS and handles dynamic
 * comments, replies, likes, reports, feedbacks, and P2P sessions via Cloudflare D1.
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
};

let schemaPromise = null;

function ensureSchema(db) {
  if (!db) return Promise.reject(new Error('D1 binding DB is not configured'));
  if (!schemaPromise) {
    schemaPromise = db
      .batch([
        db.prepare(`
          CREATE TABLE IF NOT EXISTS comments (
            id TEXT PRIMARY KEY,
            content_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            username TEXT NOT NULL,
            avatar_url TEXT DEFAULT '',
            text TEXT NOT NULL,
            likes INTEGER DEFAULT 0,
            liked_by TEXT DEFAULT '[]',
            replies TEXT DEFAULT '[]',
            is_pinned INTEGER DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )
        `),
        db.prepare(`
          CREATE INDEX IF NOT EXISTS idx_comments_content_created
          ON comments (content_id, created_at DESC)
        `),
        db.prepare(`
          CREATE INDEX IF NOT EXISTS idx_comments_user_created
          ON comments (user_id, created_at DESC)
        `),
        db.prepare(`
          CREATE TABLE IF NOT EXISTS reports (
            id TEXT PRIMARY KEY,
            content_id TEXT DEFAULT '',
            comment_id TEXT DEFAULT '',
            reply_id TEXT DEFAULT '',
            reported_by_user_id TEXT DEFAULT '',
            category TEXT DEFAULT '',
            status TEXT DEFAULT 'pending',
            payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL
          )
        `),
        db.prepare(`
          CREATE TABLE IF NOT EXISTS feedbacks (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            category TEXT DEFAULT 'general',
            status TEXT DEFAULT 'pending',
            payload_json TEXT NOT NULL,
            admin_reply TEXT DEFAULT '',
            replied_at TEXT DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )
        `),
        db.prepare(`
          CREATE INDEX IF NOT EXISTS idx_feedbacks_user_updated
          ON feedbacks (user_id, updated_at DESC)
        `),
        db.prepare(`
          CREATE TABLE IF NOT EXISTS p2p_sessions (
            code TEXT PRIMARY KEY,
            status TEXT DEFAULT 'waiting',
            progress INTEGER DEFAULT 0,
            payload_json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          )
        `),
        db.prepare(`
          CREATE INDEX IF NOT EXISTS idx_p2p_created
          ON p2p_sessions (created_at DESC)
        `),
      ])
      .catch((err) => {
        schemaPromise = null;
        throw err;
      });
  }
  return schemaPromise;
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, max-age=0',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

async function readJsonBody(request) {
  const txt = await request.text();
  if (!txt || txt.length > 100 * 1024) {
    throw new Error(txt ? 'Payload too large' : 'Empty request body');
  }
  return JSON.parse(txt);
}

function safeJsonParse(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function mapCommentRow(row) {
  if (!row) return null;
  const likedBy = safeJsonParse(row.liked_by, []);
  const replies = safeJsonParse(row.replies, []);
  return {
    id: String(row.id),
    contentId: String(row.content_id),
    userId: String(row.user_id),
    username: String(row.username || 'MaxPlay User'),
    avatarUrl: String(row.avatar_url || ''),
    text: String(row.text || ''),
    time: 'Recently',
    likes: Number(row.likes || 0),
    likedBy: Array.isArray(likedBy) ? likedBy : [],
    replies: Array.isArray(replies) ? replies : [],
    isPinned: Boolean(row.is_pinned),
    createdAt: String(row.created_at),
  };
}

function commentsCacheRequest(origin, contentId) {
  return new Request(`${origin}/api/comments?contentId=${encodeURIComponent(contentId)}`, {
    method: 'GET',
  });
}

async function invalidateCommentsCache(origin, contentId) {
  if (!contentId) return;
  try {
    await caches.default.delete(commentsCacheRequest(origin, contentId));
  } catch {}
}

function genId(prefix) {
  const rand = crypto.randomUUID ? crypto.randomUUID().slice(0, 12) : Math.random().toString(36).slice(2, 12);
  return `${prefix}_${Date.now()}_${rand}`;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // Serve static catalog / assets via Cloudflare ASSETS binding with CORS enabled
    if (!path.startsWith('/api/')) {
      if (!env.ASSETS) {
        return new Response('ASSETS binding missing', { status: 500, headers: CORS_HEADERS });
      }
      const assetRes = await env.ASSETS.fetch(request);
      const headers = new Headers(assetRes.headers);
      Object.entries(CORS_HEADERS).forEach(([k, v]) => headers.set(k, v));
      return new Response(assetRes.body, {
        status: assetRes.status,
        statusText: assetRes.statusText,
        headers,
      });
    }

    try {
      await ensureSchema(env.DB);
    } catch (err) {
      return jsonResponse({ ok: false, error: 'D1 unavailable', detail: String(err?.message || err) }, 503);
    }

    try {
      // 1. HEALTH CHECK
      if (path === '/api/health' && request.method === 'GET') {
        const counts = await env.DB.batch([
          env.DB.prepare('SELECT COUNT(*) AS cnt FROM comments'),
          env.DB.prepare('SELECT COUNT(*) AS cnt FROM feedbacks'),
          env.DB.prepare('SELECT COUNT(*) AS cnt FROM reports'),
        ]);
        return jsonResponse({
          ok: true,
          db: 'maxplay-db',
          connected: true,
          counts: {
            comments: Number(counts[0]?.results?.[0]?.cnt || 0),
            feedbacks: Number(counts[1]?.results?.[0]?.cnt || 0),
            reports: Number(counts[2]?.results?.[0]?.cnt || 0),
          },
          timestamp: new Date().toISOString(),
        });
      }

      // 2. GET COMMENTS FOR CONTENT (Edge-cached up to 30s; invalidated immediately on write)
      if (path === '/api/comments' && request.method === 'GET') {
        const contentId = String(url.searchParams.get('contentId') || '').trim();
        if (!contentId) return jsonResponse({ ok: false, error: 'Missing contentId' }, 400);
        const limitNum = Math.min(80, Math.max(1, Number(url.searchParams.get('limit') || 40)));
        const bypassCache = url.searchParams.get('fresh') === '1';

        const cacheKey = commentsCacheRequest(url.origin, contentId);
        if (!bypassCache) {
          const cached = await caches.default.match(cacheKey).catch(() => null);
          if (cached) {
            const hdrs = new Headers(cached.headers);
            hdrs.set('Cache-Control', 'no-store, max-age=0');
            hdrs.set('X-MaxPlay-Cache', 'EDGE-HIT');
            return new Response(cached.body, { status: 200, headers: hdrs });
          }
        }

        const res = await env.DB.prepare(
          'SELECT * FROM comments WHERE content_id = ? ORDER BY is_pinned DESC, created_at DESC LIMIT ?'
        )
          .bind(contentId, limitNum)
          .all();

        const comments = (res.results || []).map(mapCommentRow).filter(Boolean);
        const bodyJson = JSON.stringify({ ok: true, contentId, comments });

        const edgeRes = new Response(bodyJson, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=30, s-maxage=30',
            ...CORS_HEADERS,
          },
        });
        ctx.waitUntil(caches.default.put(cacheKey, edgeRes.clone()).catch(() => {}));

        return new Response(bodyJson, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store, max-age=0',
            'X-MaxPlay-Cache': 'D1-MISS',
            ...CORS_HEADERS,
          },
        });
      }

      // 3. POST NEW COMMENT
      if (path === '/api/comments' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const contentId = String(body.contentId || '').trim();
        const userId = String(body.userId || '').trim();
        const username = String(body.username || 'MaxPlay User').trim().slice(0, 80);
        const rawAv = String(body.avatarUrl || '').trim();
        const avatarUrl = rawAv.startsWith('data:image/')
          ? (rawAv.length <= 120000 ? rawAv : '')
          : rawAv.slice(0, 2000);
        const text = String(body.text || '').trim().slice(0, 2000);
        if (!contentId || !userId || !text) {
          return jsonResponse({ ok: false, error: 'contentId, userId and text are required' }, 400);
        }

        const id = genId('cmt');
        const now = new Date().toISOString();
        await env.DB.prepare(
          `INSERT INTO comments (id, content_id, user_id, username, avatar_url, text, likes, liked_by, replies, is_pinned, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, '[]', '[]', 0, ?, ?)`
        )
          .bind(id, contentId, userId, username, avatarUrl, text, now, now)
          .run();

        await invalidateCommentsCache(url.origin, contentId);

        return jsonResponse(
          {
            ok: true,
            id,
            comment: {
              id,
              contentId,
              userId,
              username,
              avatarUrl,
              text,
              time: 'Just now',
              likes: 0,
              likedBy: [],
              replies: [],
              isPinned: false,
              createdAt: now,
            },
          },
          201
        );
      }

      // 4. POST REPLY TO COMMENT
      if (path === '/api/comments/reply' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const contentId = String(body.contentId || '').trim();
        const commentId = String(body.commentId || '').trim();
        const userId = String(body.userId || '').trim();
        const username = String(body.username || 'MaxPlay User').trim().slice(0, 80);
        const rawAv = String(body.avatarUrl || '').trim();
        const avatarUrl = rawAv.startsWith('data:image/')
          ? (rawAv.length <= 120000 ? rawAv : '')
          : rawAv.slice(0, 2000);
        const replyToUsername = body.replyToUsername ? String(body.replyToUsername).trim().slice(0, 80) : undefined;
        const text = String(body.text || '').trim().slice(0, 1500);
        if (!contentId || !commentId || !userId || !text) {
          return jsonResponse({ ok: false, error: 'Missing required reply fields' }, 400);
        }

        const existing = await env.DB.prepare('SELECT id, replies FROM comments WHERE id = ? AND content_id = ?')
          .bind(commentId, contentId)
          .first();
        if (!existing) {
          return jsonResponse({ ok: false, error: 'Comment not found' }, 404);
        }

        const now = new Date().toISOString();
        const newReply = {
          id: `reply-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          commentId,
          userId,
          username,
          avatarUrl,
          ...(replyToUsername ? { replyToUsername } : {}),
          text,
          time: 'Just now',
          likes: 0,
          likedBy: [],
          createdAt: now,
        };

        const currentReplies = safeJsonParse(existing.replies, []);
        const nextReplies = [...(Array.isArray(currentReplies) ? currentReplies : []), newReply];

        await env.DB.prepare('UPDATE comments SET replies = ?, updated_at = ? WHERE id = ?')
          .bind(JSON.stringify(nextReplies), now, commentId)
          .run();

        await invalidateCommentsCache(url.origin, contentId);

        return jsonResponse({ ok: true, reply: newReply }, 201);
      }

      // 5. TOGGLE LIKE (Comment or Reply)
      if (path === '/api/comments/like' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const contentId = String(body.contentId || '').trim();
        const commentId = String(body.commentId || '').trim();
        const replyId = body.replyId ? String(body.replyId).trim() : '';
        const userId = String(body.userId || '').trim();
        if (!contentId || !commentId || !userId) {
          return jsonResponse({ ok: false, error: 'Missing required like fields' }, 400);
        }

        const existing = await env.DB.prepare('SELECT id, likes, liked_by, replies FROM comments WHERE id = ? AND content_id = ?')
          .bind(commentId, contentId)
          .first();
        if (!existing) {
          return jsonResponse({ ok: false, error: 'Comment not found' }, 404);
        }

        const now = new Date().toISOString();
        if (!replyId) {
          const likedBy = safeJsonParse(existing.liked_by, []);
          const arr = Array.isArray(likedBy) ? likedBy : [];
          const hasLiked = arr.includes(userId);
          const nextLikedBy = hasLiked ? arr.filter((u) => u !== userId) : [...arr, userId];
          const nextLikes = hasLiked ? Math.max(0, Number(existing.likes || 1) - 1) : Number(existing.likes || 0) + 1;

          await env.DB.prepare('UPDATE comments SET likes = ?, liked_by = ?, updated_at = ? WHERE id = ?')
            .bind(nextLikes, JSON.stringify(nextLikedBy), now, commentId)
            .run();

          await invalidateCommentsCache(url.origin, contentId);
          return jsonResponse({ ok: true, likes: nextLikes, isLiked: !hasLiked });
        } else {
          const replies = safeJsonParse(existing.replies, []);
          const arr = Array.isArray(replies) ? replies : [];
          let nowLiked = false;
          let updatedLikes = 0;
          const nextReplies = arr.map((r) => {
            if (r && r.id === replyId) {
              const rLikedBy = Array.isArray(r.likedBy) ? r.likedBy : [];
              const hasLiked = rLikedBy.includes(userId);
              nowLiked = !hasLiked;
              const nextRLikedBy = hasLiked ? rLikedBy.filter((u) => u !== userId) : [...rLikedBy, userId];
              updatedLikes = hasLiked ? Math.max(0, Number(r.likes || 1) - 1) : Number(r.likes || 0) + 1;
              return { ...r, likes: updatedLikes, likedBy: nextRLikedBy };
            }
            return r;
          });

          await env.DB.prepare('UPDATE comments SET replies = ?, updated_at = ? WHERE id = ?')
            .bind(JSON.stringify(nextReplies), now, commentId)
            .run();

          await invalidateCommentsCache(url.origin, contentId);
          return jsonResponse({ ok: true, likes: updatedLikes, isLiked: nowLiked });
        }
      }

      // 6. DELETE COMMENT OR REPLY
      if (path === '/api/comments/delete' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const contentId = String(body.contentId || '').trim();
        const commentId = String(body.commentId || '').trim();
        const replyId = body.replyId ? String(body.replyId).trim() : '';
        const userId = body.userId ? String(body.userId).trim() : '';
        const isAdmin = Boolean(body.isAdmin);
        if (!contentId || !commentId) {
          return jsonResponse({ ok: false, error: 'Missing contentId or commentId' }, 400);
        }

        const existing = await env.DB.prepare('SELECT id, user_id, replies FROM comments WHERE id = ? AND content_id = ?')
          .bind(commentId, contentId)
          .first();
        if (!existing) {
          return jsonResponse({ ok: true, deleted: false });
        }

        if (!replyId) {
          const canDel =
            isAdmin ||
            !userId ||
            existing.user_id === userId ||
            !existing.user_id ||
            String(existing.user_id).startsWith('user-') ||
            userId.startsWith('user-');
          if (!canDel) {
            return jsonResponse({ ok: false, error: 'Not authorized' }, 403);
          }
          await env.DB.prepare('DELETE FROM comments WHERE id = ?').bind(commentId).run();
          await invalidateCommentsCache(url.origin, contentId);
          return jsonResponse({ ok: true, deleted: true });
        } else {
          const replies = safeJsonParse(existing.replies, []);
          const nextReplies = (Array.isArray(replies) ? replies : []).filter((r) => {
            if (r && r.id === replyId) {
              if (!userId || isAdmin) return false;
              const owned =
                r.userId === userId ||
                !r.userId ||
                String(r.userId).startsWith('user-') ||
                userId.startsWith('user-');
              return !owned;
            }
            return true;
          });
          await env.DB.prepare('UPDATE comments SET replies = ?, updated_at = ? WHERE id = ?')
            .bind(JSON.stringify(nextReplies), new Date().toISOString(), commentId)
            .run();
          await invalidateCommentsCache(url.origin, contentId);
          return jsonResponse({ ok: true, deleted: true });
        }
      }

      // 7. GET USER COMMENTS & ACTIVITY (Comments, Replies, Likes across catalog)
      if (path === '/api/user-comments' && request.method === 'GET') {
        const userId = String(url.searchParams.get('userId') || '').trim();
        if (!userId) return jsonResponse({ ok: false, error: 'Missing userId' }, 400);
        const likePattern = `%${userId}%`;
        const res = await env.DB.prepare(
          `SELECT * FROM comments
           WHERE user_id = ? OR replies LIKE ? OR liked_by LIKE ?
           ORDER BY created_at DESC LIMIT 80`
        )
          .bind(userId, likePattern, likePattern)
          .all();

        const comments = (res.results || []).map(mapCommentRow).filter(Boolean);
        return jsonResponse({ ok: true, comments });
      }

      // 8. COMMENT & CONTENT REPORTS
      if (path === '/api/reports' && request.method === 'GET') {
        const limitNum = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 50)));
        const res = await env.DB.prepare('SELECT payload_json, id, status, created_at FROM reports ORDER BY created_at DESC LIMIT ?')
          .bind(limitNum)
          .all();
        const reports = (res.results || []).map((r) => ({
          id: r.id,
          status: r.status,
          createdAt: r.created_at,
          ...safeJsonParse(r.payload_json, {}),
        }));
        return jsonResponse({ ok: true, reports });
      }

      if (path === '/api/reports' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const id = genId('rep');
        const now = new Date().toISOString();
        const payload = { ...body, id, status: 'pending', createdAt: now };
        await env.DB.prepare(
          `INSERT INTO reports (id, content_id, comment_id, reply_id, reported_by_user_id, category, status, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
        )
          .bind(
            id,
            String(body.contentId || ''),
            String(body.commentId || ''),
            String(body.replyId || ''),
            String(body.reportedByUserId || ''),
            String(body.category || ''),
            JSON.stringify(payload),
            now
          )
          .run();
        return jsonResponse({ ok: true, id }, 201);
      }

      if (path === '/api/reports/status' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const reportId = String(body.reportId || '').trim();
        const status = body.status === 'dismissed' ? 'dismissed' : 'resolved';
        const adminNotes = String(body.adminNotes || '');
        if (!reportId) return jsonResponse({ ok: false, error: 'Missing reportId' }, 400);

        const row = await env.DB.prepare('SELECT payload_json FROM reports WHERE id = ?').bind(reportId).first();
        if (row) {
          const payload = {
            ...safeJsonParse(row.payload_json, {}),
            status,
            adminNotes,
            resolvedAt: new Date().toISOString(),
          };
          await env.DB.prepare('UPDATE reports SET status = ?, payload_json = ? WHERE id = ?')
            .bind(status, JSON.stringify(payload), reportId)
            .run();
        }
        return jsonResponse({ ok: true });
      }

      // 9. USER FEEDBACKS & PLAYBACK GLITCH REPORTS
      if (path === '/api/feedbacks' && request.method === 'GET') {
        const userId = String(url.searchParams.get('userId') || '').trim();
        const limitNum = Math.min(60, Math.max(1, Number(url.searchParams.get('limit') || 30)));
        const res = userId
          ? await env.DB.prepare('SELECT * FROM feedbacks WHERE user_id = ? ORDER BY updated_at DESC LIMIT ?')
              .bind(userId, limitNum)
              .all()
          : await env.DB.prepare('SELECT * FROM feedbacks ORDER BY updated_at DESC LIMIT ?')
              .bind(limitNum)
              .all();

        const feedbacks = (res.results || []).map((r) => ({
          ...safeJsonParse(r.payload_json, {}),
          id: r.id,
          status: r.status,
          ...(r.admin_reply ? { adminReply: r.admin_reply } : {}),
          ...(r.replied_at ? { repliedAt: r.replied_at } : {}),
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        }));
        return jsonResponse({ ok: true, feedbacks });
      }

      if (path === '/api/feedbacks' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const userId = String(body.userId || `anonymous_${Date.now()}`).trim();
        const id = genId('fb');
        const now = new Date().toISOString();
        const payload = {
          ...body,
          id,
          userId,
          status: body.status || 'pending',
          createdAt: body.createdAt || now,
          updatedAt: now,
        };
        await env.DB.prepare(
          `INSERT INTO feedbacks (id, user_id, category, status, payload_json, admin_reply, replied_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, '', '', ?, ?)`
        )
          .bind(id, userId, String(body.category || 'general'), String(payload.status), JSON.stringify(payload), payload.createdAt, now)
          .run();
        return jsonResponse({ ok: true, id, feedback: payload }, 201);
      }

      // 10. DIRECT APP-TO-APP TRANSFER (P2P SESSIONS)
      if (path === '/api/p2p' && request.method === 'GET') {
        const code = String(url.searchParams.get('code') || '').trim();
        const cutoffMs = Date.now() - 25 * 60 * 1000;
        if (code) {
          const row = await env.DB.prepare('SELECT payload_json, status, progress, created_at FROM p2p_sessions WHERE code = ?')
            .bind(code)
            .first();
          if (!row || Number(row.created_at) < cutoffMs) {
            return jsonResponse({ ok: false, error: 'Session not found or expired' }, 404);
          }
          const session = { ...safeJsonParse(row.payload_json, {}), status: row.status, progress: Number(row.progress || 0) };
          return jsonResponse({ ok: true, session });
        }

        const res = await env.DB.prepare(
          'SELECT payload_json, status, progress FROM p2p_sessions WHERE created_at >= ? ORDER BY created_at DESC LIMIT 12'
        )
          .bind(cutoffMs)
          .all();
        const sessions = (res.results || []).map((r) => ({
          ...safeJsonParse(r.payload_json, {}),
          status: r.status,
          progress: Number(r.progress || 0),
        }));
        return jsonResponse({ ok: true, sessions });
      }

      if (path === '/api/p2p' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const code = String(body.code || '').trim();
        if (!code) return jsonResponse({ ok: false, error: 'Missing transfer code' }, 400);

        const now = Date.now();
        const existing = await env.DB.prepare('SELECT payload_json, created_at FROM p2p_sessions WHERE code = ?').bind(code).first();
        const merged = {
          ...(existing ? safeJsonParse(existing.payload_json, {}) : {}),
          ...body,
          code,
          createdAt: Number(existing?.created_at || body.createdAt || now),
        };
        const status = String(merged.status || 'waiting');
        const progress = Number(merged.progress || 0);

        await env.DB.prepare(
          `INSERT INTO p2p_sessions (code, status, progress, payload_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(code) DO UPDATE SET
             status = excluded.status,
             progress = excluded.progress,
             payload_json = excluded.payload_json,
             updated_at = excluded.updated_at`
        )
          .bind(code, status, progress, JSON.stringify(merged), merged.createdAt, now)
          .run();

        // Opportunistic cleanup of old P2P records (> 2 hours)
        ctx.waitUntil(
          env.DB.prepare('DELETE FROM p2p_sessions WHERE created_at < ?')
            .bind(now - 2 * 60 * 60 * 1000)
            .run()
            .catch(() => {})
        );

        return jsonResponse({ ok: true, session: merged });
      }

      if (path === '/api/p2p' && request.method === 'DELETE') {
        const code = String(url.searchParams.get('code') || '').trim();
        if (code) {
          await env.DB.prepare('DELETE FROM p2p_sessions WHERE code = ?').bind(code).run();
        }
        return jsonResponse({ ok: true });
      }

      return jsonResponse({ ok: false, error: 'Unknown API endpoint' }, 404);
    } catch (err) {
      return jsonResponse({ ok: false, error: String(err?.message || err || 'Internal error') }, 500);
    }
  },
};
