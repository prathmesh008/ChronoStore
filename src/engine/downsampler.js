const fsPromises = require('fs/promises');
const encoder = require('./encoder');

class Downsampler {
  constructor(store, config) {
    this.store = store;
    this.config = config;
    this.downsampleIntervalMs = config.DOWNSAMPLE_INTERVAL_MS || 5 * 60 * 1000;
    this.targetResolutionMs = 60 * 1000; // 1-minute rollup
    this.isRunning = false;
  }

  start() {
    this.timer = setInterval(() => this.run(), this.downsampleIntervalMs);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async run() {
    if (this.isRunning) return;
    this.isRunning = true;

    try {
      const now = Date.now();
      // Downsample blocks older than 1 hour (just for demonstration logic vs interval)
      const thresholdTs = now - (60 * 60 * 1000); 
      
      const blocksToDownsample = this.store.index.filter(entry => 
        entry.endTime < thresholdTs && !entry.isDownsampled
      );

      if (blocksToDownsample.length === 0) return;

      console.log(`[Downsampler] Downsampling ${blocksToDownsample.length} blocks...`);

      // Group blocks by tagsKey, then by the 1-minute boundary
      const fd = await fsPromises.open(this.store.dataLogPath, 'r');
      
      const groupedData = {};

      for (const blockMeta of blocksToDownsample) {
        // Read the full block
        const blockBuf = Buffer.alloc(blockMeta.size);
        await fd.read(blockBuf, 0, blockMeta.size, blockMeta.offset);
        
        const decoded = encoder.decodeBlock(blockBuf);
        
        if (!groupedData[decoded.tagsKey]) {
          groupedData[decoded.tagsKey] = [];
        }

        groupedData[decoded.tagsKey].push(...decoded.points);
        // Mark the block as conceptually obsolete (we could remove from memory entirely, but tracking is safer)
        blockMeta.isDead = true; 
      }
      
      await fd.close();

      const newIndexEntries = [];
      const appendBuffers = [];

      for (const tagsKey of Object.keys(groupedData)) {
        // Sort points
        const points = groupedData[tagsKey].sort((a,b) => a.ts - b.ts);
        
        // Group by target resolution boundary
        const folded = [];
        let curBucket = null;
        let runningSum = 0;
        let runningCount = 0;

        for (const pt of points) {
          const bucketTs = Math.floor(pt.ts / this.targetResolutionMs) * this.targetResolutionMs;
          if (bucketTs !== curBucket) {
             if (curBucket !== null) {
               folded.push({ ts: curBucket, val: runningSum / runningCount });
             }
             curBucket = bucketTs;
             runningSum = pt.val;
             runningCount = 1;
          } else {
             runningSum += pt.val;
             runningCount++;
          }
        }
        if (curBucket !== null) {
           folded.push({ ts: curBucket, val: runningSum / runningCount });
        }

        // Encode the folded points into a new block
        if (folded.length > 0) {
          const blockBuf = encoder.encodeBlock(tagsKey, folded);
          appendBuffers.push({ tagsKey, points: folded, buf: blockBuf });
        }
      }

      // Write newly downsampled blocks to disk and update index atomically
      if (appendBuffers.length > 0) {
        const totalBuf = Buffer.concat(appendBuffers.map(a => a.buf));
        const outFd = await fsPromises.open(this.store.dataLogPath, 'a');
        await outFd.appendFile(totalBuf);
        await outFd.close();

        let offset = this.store.logOffset;
        for (const item of appendBuffers) {
          newIndexEntries.push({
             tagsKey: item.tagsKey,
             startTime: item.points[0].ts,
             endTime: item.points[item.points.length - 1].ts,
             size: item.buf.length,
             offset: offset,
             isDownsampled: true // prevent re-downsampling
          });
          offset += item.buf.length;
        }

        this.store.logOffset = offset;
        
        // Atomically replace old blocks with new blocks in index
        this.store.index = this.store.index.filter(entry => !entry.isDead);
        this.store.index.push(...newIndexEntries);

        console.log(`[Downsampler] Replaced ${blocksToDownsample.length} blocks with ${newIndexEntries.length} aggregated blocks.`);
      }

    } catch (e) {
      console.error('[Downsampler] Error:', e);
    } finally {
      this.isRunning = false;
    }
  }
}

module.exports = Downsampler;
