const fs = require('fs');
const path = require('path');
const Store = require('./src/engine/store');

async function runBenchmark() {
  const TEST_DIR = path.resolve(__dirname, './bench_data');
  const benchConfig = {
    PORT: 0,
    DATA_DIR: TEST_DIR,
    WAL_FLUSH_THRESHOLD: 10000,
    DOWNSAMPLE_INTERVAL_MS: 99999999
  };

  const levels = [10_000, 100_000, 1_000_000];

  console.log("==========================================");
  console.log("       ChronoStore Benchmark Suite        ");
  console.log("==========================================\n");

  for (const n of levels) {
    // Reset test dir
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    const store = new Store(benchConfig);
    await store.init();

    console.log(`[+] Testing N = ${n.toLocaleString()} Points`);
    
    // 1. Generate points (simulating repeating RLE values for 70% compression scenario)
    const points = [];
    const baseTs = 1714521600000; // arbitrary timestamp
    let val = 20.0;
    
    for (let i = 0; i < n; i++) {
       // change value slightly every 50 points to simulate RLE scenarios
       if (i % 50 === 0) val += (Math.random() > 0.5 ? 0.1 : -0.1);
       points.push({
           ts: baseTs + i * 100, // 100ms apart
           val: Number(val.toFixed(2)),
           tags: { sensor: 'bench-sensor' }
       });
    }

    const rawJsonSize = JSON.stringify(points).length;

    // 2. Measure Write latency (batched)
    const startTimeWrite = Date.now();
    
    // Write in chunks to not explode engine RAM in single tick
    const chunkSize = 20_000;
    for (let c = 0; c < points.length; c += chunkSize) {
       await store.insert(points.slice(c, c + chunkSize));
    }
    await store.flush(); // Ensure all is on disk
    
    const writeTime = Date.now() - startTimeWrite;
    const writeTPS = Math.floor(n / (writeTime / 1000));
    
    const dbSize = fs.existsSync(path.join(TEST_DIR, 'data.db')) ? fs.statSync(path.join(TEST_DIR, 'data.db')).size : 0;
    const compressionRatio = (1 - (dbSize / rawJsonSize)) * 100;

    console.log(`  - Writes: ${writeTime}ms (${writeTPS.toLocaleString()} pts/sec)`);
    console.log(`  - Storage: Raw JSON ~${(rawJsonSize/1024).toFixed(1)}KB -> DB ${dbSize} bytes`);
    console.log(`  - Compression: ${compressionRatio.toFixed(2)}% reduction`);

    // 3. Measure Query latency
    // random 10% range lookups
    const numQueries = 10;
    let querySum = 0;
    for (let q = 0; q < numQueries; q++) {
        const offset = Math.floor(Math.random() * (n * 0.9));
        const qStartTs = baseTs + offset * 100;
        const qEndTs = qStartTs + Math.floor(n * 0.1) * 100; // query 10% chunk

        const qStart = process.hrtime.bigint();
        await store.query({ start: qStartTs, end: qEndTs, tags: { sensor: 'bench-sensor' }});
        const qEnd = process.hrtime.bigint();
        
        querySum += Number(qEnd - qStart) / 1e6; // to ms
    }
    const avgQueryTime = (querySum / numQueries).toFixed(3);
    console.log(`  - Avg Query Latency: ${avgQueryTime}ms`);

    // Cleanup
    store.close();
    console.log("");
  }

  // Final cleanup
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
}

runBenchmark().catch(console.error);
