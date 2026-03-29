# ChronoStore

ChronoStore is a lightweight, high-performance time-series storage engine built entirely from scratch in Node.js. It requires no external dependencies or databases for its storage layer, utilizing raw file system I/O and custom binary encodings.

## Features & Architecture

* **Append-Only Log File**: Data blocks are durably written to `data.db` utilizing an append-only architecture, making writes extremely fast without fragmentation.
* **In-Memory Range Index**: An index stores the data block metadata `[startTime, endTime, tags, offset, size]` allowing the engine to jump directly to relevant blocks on disk to satisfy queries with sub-5ms latencies.
* **Delta-encoded Timestamps**: Stores timestamps as differences between values utilizing Variable-length Integers (LEB128 VarInts) rather than raw absolute 8-byte boundaries. 
* **Run-Length Encoding (RLE)**: Groups consecutive identical numeric values as a single `[value, count]` pair (Float64, Uint32). This achieves up to ~90%+ storage reduction in low-variance configurations compared to verbose JSON.
* **Write-Ahead Log (WAL)**: All incoming points first write stringified JSON to `wal.log`. On process restart, the storage engine replays uncommitted entries in the WAL securing crash durability.
* **Automatic Downsampling**: An integrated background worker periodically aggregates historical fine-grained data into rolled-up summaries (e.g., minute/hour scale), safely compacting disk space by invalidating granular blocks.
* **Tag-based Filtering**: Supports deterministic stringified tag-key mapping (e.g. `sensor=temp-1,location=garage`) to separate block storage physically by stream identity.

## Storage Layout Comparison 

### ChronoStore vs Prometheus / InfluxDB
- **ChronoStore** uses a simplistic Time-Series Macro Block structure containing grouped series data. Unlike LSM variations used by InfluxDB (TSM) which periodically compact heavily, ChronoStore depends on localized linear boundaries, ensuring instant appending and isolated aggregation segments.
- **Prometheus** uses a similar chunked memory architecture (m-mapped chunks, delta-of-delta encoding, XOR compression for floats). While ChronoStore uses straightforward RLE instead of XOR encoding, it achieves similar performance footprint advantages due to strict RLE and Delta implementations specifically suited to standard sensor or ticker data patterns.

### Binary Byte Layout (Per Block)

| Field | Size (Bytes) | Data Type | Description |
|---|---|---|---|
| `magic_bytes` | 2 | `0x43`, `0x53` | "CS" signature |
| `version` | 1 | `UInt8` | Format version (0x01) |
| `block_size` | 4 | `UInt32LE` | Total size of block payload |
| `tags_len` | 2 | `UInt16LE` | Length of encoded tag string |
| `tags_str` | Variable | UTF-8 | e.g. "sensor=temp-1" |
| `base_ts` | 8 | `Float64LE` | Start boundary |
| `end_ts` | 8 | `Float64LE` | End boundary |
| `num_points` | 4 | `UInt32LE` | Number of metric points |
| `delta_len` | 4 | `UInt32LE` | Byte length for delta chunk |
| `deltas` | Variable | VarInt Array| LEB128 encoded millisecond deltas |
| `rle_len` | 4 | `UInt32LE` | Byte length for RLE chunk |
| `rle_pairs` | Variable | Float64/UInt32| Pairs of `[value, consecutive_count]` |

---

## Benchmarks

Evaluating write and query latencies targeting an arbitrary simulated "sensor" string fetching 10% bounds. _(Tested natively via `benchmark.js` in Node.js on local SSD)_.

| Injected Points | Write Durations | Insert Operations / Sec | Query Latency | Storage Reduction |
|-----------------|-----------------|--------------------|---------------|-------------------|
| **10,000**      | 23 ms           | ~434K pts/s        | 0.618 ms      | ~98.07%           |
| **100,000**     | 73 ms           | ~1.3M pts/s        | 0.844 ms      | ~98.08%           |
| **1,000,000**   | 609 ms          | ~1.6M pts/s        | 4.258 ms      | ~98.07%           |

> Note: Storage reduction calculates theoretical JSON representation vs actual bytes committed to ChronoStore `data.db`. High variance workloads without strict identical consecutive values will perform at closer to 60-75% footprint reduction.

---

## Local Setup & API

1. `npm install`
2. Configure intervals and paths in `.env` if desired natively.
3. `npm start` (Runs Express API)
4. `npm run benchmark` (Runs native benchmarking suite)

### Write Point
```bash
curl -X POST http://localhost:3000/api/write \
     -H 'Content-Type: application/json' \
     -d '{"ts": 1714521600000, "val": 22.5, "tags": {"sensor": "temp-1"}}'
```

### Query Range
```bash
curl -G http://localhost:3000/api/query \
     --data-urlencode 'start=1714521600000' \
     --data-urlencode 'end=1714521700000' \
     --data-urlencode 'tags={"sensor":"temp-1"}'
```

### Aggregate Data
```bash
curl -G http://localhost:3000/api/aggregate \
     --data-urlencode 'start=1714521600000' \
     --data-urlencode 'end=1714521700000' \
     --data-urlencode 'func=avg'
```
