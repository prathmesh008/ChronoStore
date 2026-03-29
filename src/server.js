const express = require('express');
const config = require('./config');
const Store = require('./engine/store');
const Downsampler = require('./engine/downsampler');

async function startServer() {
  const store = new Store(config);
  await store.init();
  
  const downsampler = new Downsampler(store, config);
  downsampler.start();

  const app = express();
  app.use(express.json());

  // POST /api/write
  // Body: { ts: 123456789, val: 42.5, tags: { sensor: "temp-1" } } 
  //   or array of such objects
  app.post('/api/write', async (req, res) => {
    try {
      if (!req.body) {
        return res.status(400).json({ error: 'Missing body' });
      }
      
      // Default to current time if missing
      const _normalize = pt => ({
        ts: pt.ts || Date.now(),
        val: typeof pt.val === 'number' ? pt.val : 0,
        tags: pt.tags || {}
      });

      const points = Array.isArray(req.body) ? req.body.map(_normalize) : [_normalize(req.body)];
      
      await store.insert(points);
      res.status(204).send();
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'Internal error writing data' });
    }
  });

  // GET /api/query?start=T&end=T&tags={"sensor":"temp-1"}
  app.get('/api/query', async (req, res) => {
    try {
      const start = req.query.start ? parseInt(req.query.start, 10) : 0;
      const end = req.query.end ? parseInt(req.query.end, 10) : Date.now();
      let tags = {};
      if (req.query.tags) {
        try {
          tags = JSON.parse(req.query.tags);
        } catch(e) {}
      }

      const results = await store.query({ start, end, tags });
      res.json(results);
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'Internal query error' });
    }
  });

  // GET /api/aggregate?start=T&end=T&tags={...}&func=avg
  app.get('/api/aggregate', async (req, res) => {
    try {
      const start = req.query.start ? parseInt(req.query.start, 10) : 0;
      const end = req.query.end ? parseInt(req.query.end, 10) : Date.now();
      const func = req.query.func || 'avg';
      
      let tags = {};
      if (req.query.tags) {
        try { tags = JSON.parse(req.query.tags); } catch(e) {}
      }

      const value = await store.aggregate({ start, end, tags, func });
      res.json({ func, value });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'Internal aggregation error' });
    }
  });

  const server = app.listen(config.PORT, () => {
    console.log(`[Server] ChronoStore listening on port ${config.PORT}`);
    console.log(`[Server] Data Directory: ${config.DATA_DIR}`);
  });

  // Graceful shutdown
  const shutdown = async () => {
    console.log('\n[Server] Shutting down graciously...');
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
