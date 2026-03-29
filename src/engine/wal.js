const fs = require('fs');
const path = require('path');
const readline = require('readline');

class WAL {
  constructor(filePath) {
    this.filePath = filePath;
    this.stream = null;
    this.init();
  }

  init() {
    // Ensure dir exists
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this._openStream();
  }

  _openStream() {
    this.stream = fs.createWriteStream(this.filePath, { flags: 'a' });
  }

  /**
   * Appends a point to the Write-Ahead Log.
   * Format is just a stringified JSON on a new line.
   */
  write(point) {
    this.stream.write(JSON.stringify(point) + '\n');
  }

  /**
   * Reads the WAL file and recovers all uncommitted points.
   * Typically called on engine startup.
   */
  async recover() {
    if (!fs.existsSync(this.filePath)) return [];
    
    const points = [];
    const fileStream = fs.createReadStream(this.filePath);
    
    const rl = readline.createInterface({
      input: fileStream,
      crlfDelay: Infinity
    });

    for await (const line of rl) {
      if (!line.trim()) continue;
      try {
        points.push(JSON.parse(line));
      } catch (e) {
        console.error("WAL recovery skipped corrupted line:", line);
      }
    }
    return points;
  }

  /**
   * Clears the WAL after points have been flushed to the main data store.
   */
  clear() {
    this.stream.end();
    fs.writeFileSync(this.filePath, ''); // truncate
    this._openStream();
  }

  close() {
    if (this.stream) {
      this.stream.end();
    }
  }
}

module.exports = WAL;
