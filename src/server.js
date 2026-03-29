const express = require('express');
const path = require('path');
const config = require('./config');
const Store = require('./engine/store');
const Downsampler = require('./engine/downsampler');
const NLQueryEngine = require('./engine/nlquery');

async function startServer() {
  const store = new Store(config);
  await store.init();

  const downsampler = new Downsampler(store, config);
  downsampler.start();

  const nlEngine = new NLQueryEngine(config.OPENAI_API_KEY);

  const app = express();
  app.use(express.json());

  // ── Serve the React UI ────────────────────────────────────────────────────
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // ── POST /api/write ───────────────────────────────────────────────────────
  app.post('/api/write', async (req, res) => {
    try {
      if (!req.body) {
        return res.status(400).json({ error: 'Missing body' });
      }

      const _normalize = (pt) => ({
        ts: pt.ts || Date.now(),
        val: typeof pt.val === 'number' ? pt.val : 0,
        tags: pt.tags || {},
      });

      const points = Array.isArray(req.body)
        ? req.body.map(_normalize)
        : [_normalize(req.body)];

      await store.insert(points);
      res.status(204).send();
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'Internal error writing data' });
    }
  });

  // ── GET /api/query ────────────────────────────────────────────────────────
  app.get('/api/query', async (req, res) => {
    try {
      const start = req.query.start ? parseInt(req.query.start, 10) : 0;
      const end = req.query.end ? parseInt(req.query.end, 10) : Date.now();
      let tags = {};
      if (req.query.tags) {
        try {
          tags = JSON.parse(req.query.tags);
        } catch (e) {}
      }

      const results = await store.query({ start, end, tags });
      res.json(results);
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'Internal query error' });
    }
  });

  // ── GET /api/aggregate ────────────────────────────────────────────────────
  app.get('/api/aggregate', async (req, res) => {
    try {
      const start = req.query.start ? parseInt(req.query.start, 10) : 0;
      const end = req.query.end ? parseInt(req.query.end, 10) : Date.now();
      const func = req.query.func || 'avg';

      let tags = {};
      if (req.query.tags) {
        try {
          tags = JSON.parse(req.query.tags);
        } catch (e) {}
      }

      const value = await store.aggregate({ start, end, tags, func });
      res.json({ func, value });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'Internal aggregation error' });
    }
  });

  // ── POST /api/query/natural — AI-Powered Natural Language Queries ────────
  app.post('/api/query/natural', async (req, res) => {
    const totalStart = performance.now();
    try {
      const { query: userQuery } = req.body;
      if (!userQuery || typeof userQuery !== 'string') {
        return res.status(400).json({ error: 'Missing "query" field in request body.' });
      }

      if (!nlEngine.isAvailable) {
        return res.status(503).json({
          error: 'Natural language queries are unavailable. OPENAI_API_KEY is not configured.',
        });
      }

      // 1. Parse NL → function call via OpenAI
      const { functionName, args, openaiLatencyMs } = await nlEngine.parse(userQuery);

      // 2. Execute the structured query against ChronoStore
      const { result, storeLatencyMs, interpretedQuery } = await nlEngine.execute(
        store,
        functionName,
        args
      );

      const totalLatencyMs = Math.round(performance.now() - totalStart);

      console.log(
        `[NLQuery] "${userQuery}" → ${functionName} | OpenAI: ${openaiLatencyMs}ms | Store: ${storeLatencyMs}ms | Total: ${totalLatencyMs}ms`
      );

      res.json({
        naturalQuery: userQuery,
        interpretedQuery,
        functionCalled: functionName,
        result,
        performance: {
          openaiLatencyMs,
          storeLatencyMs,
          totalLatencyMs,
        },
      });
    } catch (e) {
      const totalLatencyMs = Math.round(performance.now() - totalStart);
      console.error('[NLQuery] Error:', e.message);
      res.status(500).json({
        error: e.message || 'Failed to process natural language query.',
        performance: { totalLatencyMs },
      });
    }
  });

  // ── Health ────────────────────────────────────────────────────────────────
  app.get('/api/health', (req, res) => {
    res.json({
      status: 'healthy',
      engine: 'ChronoStore',
      nlQueryAvailable: nlEngine.isAvailable,
      indexBlocks: store.index.length,
      memTableSize: store.memTable.length,
    });
  });

  const server = app.listen(config.PORT, () => {
    console.log(`[Server] ChronoStore listening on port ${config.PORT}`);
    console.log(`[Server] Data Directory: ${config.DATA_DIR}`);
    console.log(`[Server] NL Query UI: http://localhost:${config.PORT}`);
  });

  // Graceful shutdown
  const shutdown = async () => {
    console.log('\n[Server] Shutting down gracefully...');
    server.close();
    downsampler.stop();
    await store.flush();
    store.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

startServer().catch(console.error);
