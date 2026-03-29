const fs = require('fs');
const fsPromises = require('fs/promises');
const path = require('path');
const WAL = require('./wal');
const encoder = require('./encoder');

class Store {
  constructor(config) {
    this.config = config;
    this.dataDir = config.DATA_DIR;

    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }

    this.walPath = path.join(this.dataDir, 'wal.log');
    this.dataLogPath = path.join(this.dataDir, 'data.db');

    this.wal = new WAL(this.walPath);
    this.memTable = []; // Array of points yet to flush
    this.index = [];    // Array of {tagsKey, startTime, endTime, offset, size}
    
    // Create data file if it doesnt exist
    if (!fs.existsSync(this.dataLogPath)) {
      fs.writeFileSync(this.dataLogPath, Buffer.alloc(0));
    }
    
    this.logOffset = fs.statSync(this.dataLogPath).size;
    this.isFlushing = false;
  }

  async init() {
    console.log('[Store] Initializing engine...');
    // 1. Build Index from existing data.db
    this.buildIndex();
    
    // 2. Recover WAL
    const uncommittedPoints = await this.wal.recover();
    if (uncommittedPoints.length > 0) {
      console.log(`[Store] Recovered ${uncommittedPoints.length} uncommitted points from WAL.`);
      this.memTable = uncommittedPoints;
      // Truncate and flush them into main store safely
      await this.flush();
    }
  }

  buildIndex() {
    this.index = [];
    const fd = fs.openSync(this.dataLogPath, 'r');
    const fileSize = fs.fstatSync(fd).size;
    let offset = 0;

    let totalBlocks = 0;
    while (offset < fileSize) {
      // Read just enough to get the total block size
      const prefixBuf = Buffer.alloc(8); // 2(magic) + 1(ver) + 4(size)
      const bytesRead = fs.readSync(fd, prefixBuf, 0, 8, offset);
      if (bytesRead < 8) break;

      const blockSize = prefixBuf.readUInt32LE(3);
      
      const blockBuf = Buffer.alloc(blockSize);
      fs.readSync(fd, blockBuf, 0, blockSize, offset);

      try {
        const header = encoder.readBlockHeader(blockBuf);
        this.index.push({
          tagsKey: header.tagsKey,
          startTime: header.baseTs,
          endTime: header.endTs,
          offset: offset,
          size: blockSize
        });
        totalBlocks++;
      } catch (e) {
        console.error("Failed to read block header at offset", offset, e);
        break;
      }

      offset += blockSize;
    }
    
    fs.closeSync(fd);
    this.logOffset = offset;
    console.log(`[Store] Rebuilt index with ${totalBlocks} blocks (Total size: ${this.logOffset} bytes)`);
  }

  serializeTags(tagsObj) {
    if (!tagsObj) return '';
    return Object.keys(tagsObj).sort().map(k => `${k}=${tagsObj[k]}`).join(',');
  }

  /**
   * Insert point(s).
   * @param {Object|Array} pointOrPoints 
   */
  async insert(pointOrPoints) {
    const points = Array.isArray(pointOrPoints) ? pointOrPoints : [pointOrPoints];
    
    for (const point of points) {
      const tagsKey = point.tagsKey || this.serializeTags(point.tags);
      const data = { ts: point.ts, val: point.val, tagsKey };
      
      // We append WAL synchronously to avoid queuing bottlenecks in high-throughput reqs
      this.wal.write(data);
      this.memTable.push(data);
    }

    if (this.memTable.length >= this.config.WAL_FLUSH_THRESHOLD) {
      await this.flush();
    }
  }

  /**
   * Flush memtable to disk blocks.
   */
  async flush() {
    if (this.isFlushing || this.memTable.length === 0) return;
    this.isFlushing = true;

    try {
      const pointsToFlush = this.memTable;
      this.memTable = [];
      this.wal.clear();

      // Group by tagsKey
      const grouped = {};
      for (const pt of pointsToFlush) {
        if (!grouped[pt.tagsKey]) grouped[pt.tagsKey] = [];
        grouped[pt.tagsKey].push(pt);
      }

      const appendBuffers = [];
      const newIndexEntries = [];

      for (const tagsKey of Object.keys(grouped)) {
        const points = grouped[tagsKey].sort((a,b) => a.ts - b.ts);
        const blockBuf = encoder.encodeBlock(tagsKey, points);
        
        appendBuffers.push(blockBuf);
        newIndexEntries.push({
          tagsKey,
          startTime: points[0].ts,
          endTime: points[points.length - 1].ts,
          size: blockBuf.length,
          // offset added below
        });
      }

      const totalWriteBuf = Buffer.concat(appendBuffers);
      if (totalWriteBuf.length > 0) {
        // Appends single chunk atomically to fd
        const fd = await fsPromises.open(this.dataLogPath, 'a');
        await fd.appendFile(totalWriteBuf);
        await fd.close();
        
        let writeOffset = this.logOffset;
        for (const entry of newIndexEntries) {
          entry.offset = writeOffset;
          this.index.push(entry);
          writeOffset += entry.size;
        }
        this.logOffset = writeOffset;
      }
    } catch (e) {
      console.error("[Store] Flush error:", e);
    } finally {
      this.isFlushing = false;
      // If memtable filled up during flush, re-flush
      if (this.memTable.length >= this.config.WAL_FLUSH_THRESHOLD) {
        process.nextTick(() => this.flush());
      }
    }
  }

  /**
   * Query the underlying datastore.
   * @param {Object} query
   * @param {number} query.start
   * @param {number} query.end
   * @param {Object} query.tags
   */
  async query({ start, end, tags }) {
    const targetTagsKey = this.serializeTags(tags);
    
    // 1. Find overlapping blocks
    const matchingBlocks = this.index.filter(entry => {
      // Must match tags perfectly
      if (targetTagsKey && entry.tagsKey !== targetTagsKey) return false;
      
      // Must overlap in time bounds
      return (entry.startTime <= end && entry.endTime >= start);
    });

    let results = [];
    
    // 2. Read blocks from disk
    const fd = await fsPromises.open(this.dataLogPath, 'r');
    for (const blockMeta of matchingBlocks) {
      const blockBuf = Buffer.alloc(blockMeta.size);
      await fd.read(blockBuf, 0, blockMeta.size, blockMeta.offset);
      
      const decoded = encoder.decodeBlock(blockBuf);
      const filtered = decoded.points.filter(p => p.ts >= start && p.ts <= end);
      results = results.concat(filtered);
    }
    await fd.close();

    // 3. Include memTable points that match
    const memPoints = this.memTable.filter(p => {
      if (targetTagsKey && p.tagsKey !== targetTagsKey) return false;
      return (p.ts >= start && p.ts <= end);
    });

    results = results.concat(memPoints);

    // 4. Sort and return
    results.sort((a,b) => a.ts - b.ts);
    return results;
  }

  /**
   * Aggregations
   */
  async aggregate({ start, end, tags, func }) {
    const rawPoints = await this.query({ start, end, tags });
    if (rawPoints.length === 0) return null;

    let res = 0;
    if (func === 'count') return rawPoints.length;
    
    if (func === 'min') {
      res = rawPoints[0].val;
      for (const pt of rawPoints) if (pt.val < res) res = pt.val;
    } else if (func === 'max') {
      res = rawPoints[0].val;
      for (const pt of rawPoints) if (pt.val > res) res = pt.val;
    } else if (func === 'avg') {
      let sum = 0;
      for (const pt of rawPoints) sum += pt.val;
      res = sum / rawPoints.length;
    } else {
      throw new Error(`Unknown aggregate function: ${func}`);
    }

    return res;
  }

  close() {
    this.wal.close();
  }
}

module.exports = Store;
