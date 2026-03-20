/**
 * Snaptweet Backend — server.js
 * ─────────────────────────────────────────────────────
 * Stack: Node.js · Express · Twitter API v2 · Puppeteer
 *
 * Endpoints:
 *   POST /api/tweet      → fetch tweet data by URL
 *   POST /api/screenshot → render & return PNG image
 *   GET  /api/health     → uptime check
 *
 * Setup:
 *   npm install express cors dotenv axios puppeteer
 *   Add a .env file (see .env.example)
 *   node server.js
 */

require('dotenv').config();
const express    = require('express');
const cors       = require('cors');
const axios      = require('axios');
const puppeteer  = require('puppeteer');
const path       = require('path');
const fs         = require('fs');

const app  = express();
const PORT = process.env.PORT || 3001;

// ── MIDDLEWARE ──────────────────────────────────────────
app.use(cors({ origin: process.env.ALLOWED_ORIGIN || '*' }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));   // serves index.html

// ── HELPERS ─────────────────────────────────────────────

/**
 * Parse an X / Twitter URL.
 * Returns { type:'tweet'|'profile', username, id? } or null.
 */
function parseXUrl(rawUrl) {
  try {
    const url   = new URL(rawUrl.trim());
    const hosts = ['x.com', 'twitter.com', 'www.x.com', 'www.twitter.com'];
    if (!hosts.includes(url.hostname)) return null;

    const parts = url.pathname.replace(/^\/+/, '').split('/').filter(Boolean);
    if (parts[1] === 'status' && parts[2]) {
      return { type: 'tweet', username: parts[0], id: parts[2] };
    }
    if (parts[0]) {
      return { type: 'profile', username: parts[0] };
    }
    return null;
  } catch {
    return null;
  }
}

// Twitter API v2 base URL
const TWITTER_BASE = 'https://api.twitter.com/2';

// Auth header helper
function bearerHeader() {
  return { Authorization: `Bearer ${process.env.TWITTER_BEARER_TOKEN}` };
}

/**
 * Fetch a single tweet from Twitter API v2.
 * Returns normalised { name, username, verified, text, date, likes, retweets, replies, profileImageUrl }
 */
async function fetchTweet(tweetId) {
  const { data } = await axios.get(`${TWITTER_BASE}/tweets/${tweetId}`, {
    headers: bearerHeader(),
    params: {
      'tweet.fields':  'created_at,public_metrics,text',
      'expansions':    'author_id',
      'user.fields':   'name,username,verified,profile_image_url',
    },
  });

  const tweet  = data.data;
  const author = data.includes?.users?.[0] ?? {};
  const m      = tweet.public_metrics ?? {};

  return {
    type:            'tweet',
    id:              tweet.id,
    name:            author.name        ?? 'Unknown',
    username:        '@' + (author.username ?? 'unknown'),
    verified:        author.verified    ?? false,
    text:            tweet.text,
    date:            new Date(tweet.created_at).toLocaleDateString('en-US', { month:'short', day:'numeric', year:'numeric' }),
    likes:           formatNum(m.like_count    ?? 0),
    retweets:        formatNum(m.retweet_count ?? 0),
    replies:         formatNum(m.reply_count   ?? 0),
    profileImageUrl: (author.profile_image_url ?? '').replace('_normal', '_400x400'),
  };
}

/**
 * Fetch a user profile from Twitter API v2.
 */
async function fetchProfile(username) {
  const { data } = await axios.get(`${TWITTER_BASE}/users/by/username/${username}`, {
    headers: bearerHeader(),
    params: {
      'user.fields': 'name,username,verified,description,public_metrics,profile_image_url',
    },
  });

  const u = data.data;
  const m = u.public_metrics ?? {};

  return {
    type:            'profile',
    name:            u.name,
    username:        '@' + u.username,
    verified:        u.verified ?? false,
    text:            u.description ?? '',
    date:            new Date().toLocaleDateString('en-US', { month:'short', day:'numeric', year:'numeric' }),
    likes:           formatNum(m.listed_count     ?? 0),
    retweets:        formatNum(m.following_count  ?? 0),
    replies:         formatNum(m.followers_count  ?? 0),
    profileImageUrl: (u.profile_image_url ?? '').replace('_normal', '_400x400'),
  };
}

function formatNum(n) {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace('.0','') + 'M';
  if (n >= 1_000)     return (n / 1_000).toFixed(1).replace('.0','') + 'K';
  return String(n);
}

// ── ROUTES ──────────────────────────────────────────────

/** GET /api/health */
app.get('/api/health', (_req, res) => res.json({ status: 'ok', ts: Date.now() }));

/**
 * POST /api/tweet
 * Body: { url: "https://x.com/user/status/123" }
 * Returns: normalised tweet / profile data JSON
 */
app.post('/api/tweet', async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: 'url is required' });

  const parsed = parseXUrl(url);
  if (!parsed)  return res.status(400).json({ error: 'Invalid X/Twitter URL' });

  try {
    let data;
    if (parsed.type === 'tweet')   data = await fetchTweet(parsed.id);
    else                           data = await fetchProfile(parsed.username);
    res.json(data);
  } catch (err) {
    console.error('[/api/tweet]', err.response?.data ?? err.message);
    const status = err.response?.status ?? 500;
    res.status(status).json({ error: err.response?.data?.detail ?? 'Twitter API error' });
  }
});

/**
 * POST /api/screenshot
 * Body: { url, style }  →  Returns PNG binary
 *
 * Uses Puppeteer to open the local renderer page, inject tweet data,
 * render the canvas, and capture a screenshot of it.
 */
app.post('/api/screenshot', async (req, res) => {
  const { url, style = 'light' } = req.body;
  if (!url) return res.status(400).json({ error: 'url is required' });

  const parsed = parseXUrl(url);
  if (!parsed)  return res.status(400).json({ error: 'Invalid X/Twitter URL' });

  let tweetData;
  try {
    if (parsed.type === 'tweet') tweetData = await fetchTweet(parsed.id);
    else                         tweetData = await fetchProfile(parsed.username);
  } catch (err) {
    const status = err.response?.status ?? 500;
    return res.status(status).json({ error: 'Twitter API error' });
  }

  // ── Puppeteer render ──────────────────────────────────
  let browser;
  try {
    browser = await puppeteer.launch({
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
    const page = await browser.newPage();

    // Load the local renderer HTML file
    const rendererPath = path.join(__dirname, 'public', 'renderer.html');
    await page.goto(`file://${rendererPath}`);

    // Inject tweet data + style and trigger canvas render
    const pngDataUrl = await page.evaluate(
      (data, s) => {
        /* renderer.html must expose window.renderCanvas(data, style) → dataURL */
        return window.renderToDataURL(data, s);
      },
      tweetData,
      style
    );

    const base64 = pngDataUrl.replace(/^data:image\/png;base64,/, '');
    const buffer = Buffer.from(base64, 'base64');

    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Content-Disposition', 'attachment; filename="snaptweet.png"');
    res.send(buffer);
  } catch (err) {
    console.error('[/api/screenshot]', err.message);
    res.status(500).json({ error: 'Screenshot rendering failed' });
  } finally {
    if (browser) await browser.close();
  }
});

// ── START ────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n  🚀  Snaptweet server running on http://localhost:${PORT}\n`);
});

const https = require('https');

app.get('/api/proxy-image', (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).end();
  https.get(url, (stream) => {
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Access-Control-Allow-Origin', '*');
    stream.pipe(res);
  }).on('error', () => res.status(500).end());
});