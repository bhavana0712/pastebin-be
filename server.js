import express from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { Pool } from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

// Require Neon connection string in production deployments
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('DATABASE_URL is not set. Please configure Neon Postgres connection string.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false }, // Neon requires SSL
});

// Trust Proxy for Cloud/Deployment environments (Render, etc.)
app.set('trust proxy', 1);

// Middleware
app.use(cors());
app.use(express.json());

// Initialize DB schema
const initDb = async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pastes (
      id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ttl_seconds INTEGER,
      max_views INTEGER,
      view_count INTEGER NOT NULL DEFAULT 0,
      expire_at TIMESTAMPTZ,
      title TEXT,
      language TEXT DEFAULT 'plaintext',
      password TEXT
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS pastes_expire_at_idx ON pastes(expire_at);`);
};

// Helper: Get Current Time (supporting x-test-now-ms header)
const getNow = (req) => {
  const testTime = req.headers['x-test-now-ms'];
  if (testTime) {
    const timestamp = parseInt(testTime, 10);
    if (!isNaN(timestamp)) {
      console.log(`[Server] Using Test Time: ${new Date(timestamp).toISOString()}`);
      return new Date(timestamp);
    }
  }
  return new Date();
};

// API Routes

// Health Check
app.get('/api/healthz', (req, res) => {
  pool.query('SELECT 1 AS ok')
    .then(() => res.json({ ok: true, storage: 'ready' }))
    .catch(() => res.status(500).json({ ok: false }));
});

// Create Paste
app.post('/api/pastes', (req, res) => {
  try {
    const { content, ttl_seconds, max_views, title, language, password } = req.body;

    if (!content || typeof content !== 'string' || !content.trim()) {
      return res.status(400).json({ error: 'Content is required' });
    }

    const id = Math.random().toString(36).substring(2, 10);
    const now = getNow(req);

    let expireAt = null;
    if (ttl_seconds && ttl_seconds > 0) {
      expireAt = new Date(now.getTime() + ttl_seconds * 1000).toISOString();
    }

    if (max_views && max_views < 1) {
      return res.status(400).json({ error: 'max_views must be >= 1' });
    }

    // Persist to Neon
    pool.query(
      `INSERT INTO pastes (id, content, created_at, ttl_seconds, max_views, view_count, expire_at, title, language, password)
       VALUES ($1, $2, $3, $4, $5, 0, $6, $7, $8, $9)`,
      [
        id,
        content,
        now.toISOString(),
        ttl_seconds ?? null,
        max_views ?? null,
        expireAt,
        title ?? null,
        language ?? 'plaintext',
        password ?? null,
      ]
    ).catch((e) => {
      console.error('Create Paste DB Error:', e);
      return res.status(500).json({ error: 'Internal Server Error' });
    });

    const protocol = req.protocol;
    const host = req.get('host');
    const url = `${protocol}://${host}/p/${id}`;

    res.status(201).json({ id, url });
  } catch (error) {
    console.error('Create Paste Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Get Paste
app.get('/api/pastes/:id', (req, res) => {
  try {
    const { id } = req.params;
    const password = req.query.password;
    const now = getNow(req);
    (async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query('SELECT * FROM pastes WHERE id=$1 FOR UPDATE', [id]);
        if (rows.length === 0) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: 'Paste not found' });
        }

        const p = rows[0];
        if (p.expire_at && new Date(p.expire_at) <= now) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: 'Paste expired' });
        }

        if (p.max_views !== null && p.view_count >= p.max_views) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: 'View limit reached' });
        }

        if (p.password && p.password !== password) {
          await client.query('ROLLBACK');
          return res.status(403).json({ error: 'Password required', requires_password: true });
        }

        await client.query('UPDATE pastes SET view_count = view_count + 1 WHERE id=$1', [id]);
        await client.query('COMMIT');

        const remaining_views = p.max_views !== null
          ? Math.max(0, p.max_views - (p.view_count + 1))
          : null;

        return res.json({
          content: p.content,
          remaining_views,
          expires_at: p.expire_at,
          created_at: p.created_at,
          title: p.title,
          language: p.language,
          is_password_protected: !!p.password,
        });
      } catch (e) {
        await pool.query('ROLLBACK').catch(() => {});
        console.error('Get Paste DB Error:', e);
        return res.status(500).json({ error: 'Internal Server Error' });
      } finally {
        client.release();
      }
    })();
  } catch (error) {
    console.error('Get Paste Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Serve Static Frontend (must be after API routes)
if (process.env.STATIC_DIR) {
  const staticDir = process.env.STATIC_DIR;
  app.use(express.static(staticDir));
}

// Fallback for SPA routing
app.get('*', (req, res) => {
  if (!req.path.startsWith('/api') && process.env.STATIC_DIR) {
    const indexPath = path.join(process.env.STATIC_DIR, 'index.html');
    if (fs.existsSync(indexPath)) {
      res.sendFile(indexPath);
    } else {
      res.status(404).send('Frontend build not found in STATIC_DIR.');
    }
  } else if (!req.path.startsWith('/api')) {
    res.status(404).send('Frontend not served by this service.');
  }
});

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Server running at http://localhost:${PORT}`);
    });
  })
  .catch((e) => {
    console.error('Failed to initialize database:', e);
    process.exit(1);
  });
