const MAGIC_BYTES = Buffer.from([0x43, 0x53]); // 'CS'
const VERSION = 1;

/**
 * Encodes an unsigned integer as an LEB128 varint
 */
function encodeVarInt(num) {
  const bytes = [];
  while (num >= 128) {
    bytes.push((num & 0x7f) | 0x80);
    num >>>= 7;
  }
  bytes.push(num & 0x7f);
  return Buffer.from(bytes);
}

/**
 * Decodes an LEB128 varint from a buffer, returning [value, bytesRead]
 */
function decodeVarInt(buffer, offset) {
  let num = 0;
  let shift = 0;
  let bytesRead = 0;
  while (true) {
    const byte = buffer[offset + bytesRead];
    bytesRead++;
    num |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  return [num, bytesRead];
}

/**
 * Encodes an array of points into a compressed binary block.
 * Uses Delta Encoding for timestamps and RLE (Run-Length Encoding) for values.
 * All points in the block MUST share the exact same tags string.
 * @param {string} tagsKey - Serialized tags string
 * @param {Array<{ts: number, val: number}>} points - Ascending sorted points
 * @returns {Buffer}
 */
function encodeBlock(tagsKey, points) {
  if (points.length === 0) return Buffer.alloc(0);

  const tagsBuffer = Buffer.from(tagsKey, 'utf8');
  const baseTs = points[0].ts;
  const endTs = points[points.length - 1].ts;

  // 1. Delta Encode Timestamps
  const deltaBuffers = [];
  let prevTs = baseTs;
  for (let i = 0; i < points.length; i++) {
    const delta = points[i].ts - prevTs;
    deltaBuffers.push(encodeVarInt(delta));
    prevTs = points[i].ts;
  }
  const deltaPayload = Buffer.concat(deltaBuffers);

  // 2. RLE Encode Values
  const rleBuffers = [];
  let currentVal = points[0].val;
  let currentCount = 1;

  for (let i = 1; i < points.length; i++) {
    if (points[i].val === currentVal) {
      currentCount++;
    } else {
      const b = Buffer.alloc(12); // 8 bytes for double, 4 bytes for count (Uint32)
      b.writeDoubleLE(currentVal, 0);
      b.writeUInt32LE(currentCount, 8);
      rleBuffers.push(b);
      currentVal = points[i].val;
      currentCount = 1;
    }
  }
  // push the last run
  const lastB = Buffer.alloc(12);
  lastB.writeDoubleLE(currentVal, 0);
  lastB.writeUInt32LE(currentCount, 8);
  rleBuffers.push(lastB);

  const rlePayload = Buffer.concat(rleBuffers);

  // 3. Assemble the Block
  // Header sizes:
  // Magic (2) + Version (1) + BlockSize (4) + TagsLen (2) + Tags payload (...) + BaseTs (8) + EndTs (8) + NumPoints (4) + DeltaLen (4) + Delta payload (...) + RLELen (4) + RLE payload (...)
  const headerBaseSize = 2 + 1 + 4 + 2 + tagsBuffer.length + 8 + 8 + 4 + 4 + 4;
  const totalBlockSize = headerBaseSize + deltaPayload.length + rlePayload.length;

  const block = Buffer.alloc(totalBlockSize);
  let offset = 0;

  MAGIC_BYTES.copy(block, offset); offset += 2;
  block.writeUInt8(VERSION, offset); offset += 1;
  block.writeUInt32LE(totalBlockSize, offset); offset += 4;
  
  block.writeUInt16LE(tagsBuffer.length, offset); offset += 2;
  tagsBuffer.copy(block, offset); offset += tagsBuffer.length;
  
  block.writeDoubleLE(baseTs, offset); offset += 8;
  block.writeDoubleLE(endTs, offset); offset += 8;
  block.writeUInt32LE(points.length, offset); offset += 4;
  
  block.writeUInt32LE(deltaPayload.length, offset); offset += 4;
  deltaPayload.copy(block, offset); offset += deltaPayload.length;
  
  block.writeUInt32LE(rlePayload.length, offset); offset += 4;
  rlePayload.copy(block, offset); offset += rlePayload.length;

  return block;
}

/**
 * Quickly reads the header metadata of a block without full decoding.
 * Useful for building the index on startup.
 * @param {Buffer} block
 * @returns {Object} meta 
 */
function readBlockHeader(block) {
  let offset = 0;
  
  const magic = block.slice(0, 2);
  if (!magic.equals(MAGIC_BYTES)) {
    throw new Error('Invalid magic bytes');
  }
  offset += 2;
  
  const version = block.readUInt8(offset); offset += 1;
  const blockSize = block.readUInt32LE(offset); offset += 4;
  
  const tagsLen = block.readUInt16LE(offset); offset += 2;
  const tagsStr = block.toString('utf8', offset, offset + tagsLen); offset += tagsLen;
  
  const baseTs = block.readDoubleLE(offset); offset += 8;
  const endTs = block.readDoubleLE(offset); offset += 8;
  const numPoints = block.readUInt32LE(offset); offset += 4;

  return {
    version,
    blockSize,
    tagsKey: tagsStr,
    baseTs,
    endTs,
    numPoints
  };
}

/**
 * Decodes an entire block back into points.
 */
function decodeBlock(block) {
  let offset = 0;
  
  const magic = block.slice(0, 2);
  if (!magic.equals(MAGIC_BYTES)) throw new Error('Invalid magic bytes');
  offset += 2;
  
  const version = block.readUInt8(offset); offset += 1;
  const blockSize = block.readUInt32LE(offset); offset += 4;
  
  const tagsLen = block.readUInt16LE(offset); offset += 2;
  const tagsKey = block.toString('utf8', offset, offset + tagsLen); offset += tagsLen;
  
  const baseTs = block.readDoubleLE(offset); offset += 8;
  const endTs = block.readDoubleLE(offset); offset += 8;
  const numPoints = block.readUInt32LE(offset); offset += 4;

  const deltaPayloadLen = block.readUInt32LE(offset); offset += 4;
  const deltaOffset = offset;
  offset += deltaPayloadLen;

  const rlePayloadLen = block.readUInt32LE(offset); offset += 4;
  const rleOffset = offset;

  // Decode points
  const points = new Array(numPoints);
  let currentTs = baseTs;
  let dOff = deltaOffset;
  
  let rOff = rleOffset;
  let currentValue = block.readDoubleLE(rOff); rOff += 8;
  let currentCount = block.readUInt32LE(rOff); rOff += 4;

  for (let i = 0; i < numPoints; i++) {
    const [delta, bytesRead] = decodeVarInt(block, dOff);
    dOff += bytesRead;
    currentTs += delta;

    points[i] = {
      ts: currentTs,
      val: currentValue
    };

    currentCount--;
    if (currentCount === 0 && i < numPoints - 1) {
      currentValue = block.readDoubleLE(rOff); rOff += 8;
      currentCount = block.readUInt32LE(rOff); rOff += 4;
    }
  }

  return {
    tagsKey,
    points
  };
}

module.exports = {
  encodeBlock,
  decodeBlock,
  readBlockHeader
};
