require('dotenv').config();
const path = require('path');

module.exports = {
  PORT: process.env.PORT || 3000,
  DATA_DIR: path.resolve(process.cwd(), process.env.DATA_DIR || './data'),
  WAL_FLUSH_THRESHOLD: parseInt(process.env.WAL_FLUSH_THRESHOLD, 10) || 10000,
  DOWNSAMPLE_INTERVAL_MS: parseInt(process.env.DOWNSAMPLE_INTERVAL_MS, 10) || 5 * 60 * 1000,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY || '',
};
