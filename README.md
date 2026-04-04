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
* **AI-Powered Natural Language Queries**: Ask questions in plain English — the system uses OpenAI function calling to translate them into structured ChronoStore queries.

---

## AI-Powered Natural Language Queries

ChronoStore includes a natural language query interface powered by **OpenAI function calling**. Instead of manually constructing time ranges and tag filters, you can ask questions in plain English.

### How It Works:

```
┌──────────────────┐     ┌────────────────────┐     ┌────────────────────┐
│   User Query     │────▸│  OpenAI GPT-4o-mini│────▸│   ChronoStore      │
│ "avg temp last   │     │  Function Calling   │     │   Storage Engine   │
│  hour"           │     │                     │     │                    │
└──────────────────┘     └────────────────────┘     └────────────────────┘
                               │                           │
                               ▼                           ▼
                         Structured call:            Execute query,
                         aggregation_query(          return results
                           start=...,
                           end=...,
                           func='avg',
                           tag_key='sensor'
                         )
```

1. **User sends natural language** to `POST /api/query/natural`
2. **OpenAI receives the user question** along with 3 tool definitions (function schemas) describing what ChronoStore can do
3. **GPT-4o-mini selects the right function** and produces structured arguments (timestamps, tags, aggregation type) — it does NOT generate SQL or free-form text
4. **ChronoStore executes the structured query** against its storage engine
5. **Response includes**: the original query, the interpreted structured query (transparency), results, and latency breakdown

### Defined Functions (Tools)

| Function | Purpose | Parameters |
|---|---|---|
| `range_query` | Fetch raw data points in a time window | `start_timestamp`, `end_timestamp`, `tag_key?`, `tag_value?` |
| `aggregation_query` | Compute avg/min/max/count over a range | `start_timestamp`, `end_timestamp`, `aggregation_type`, `tag_key?`, `tag_value?` |
| `latest_query` | Get the N most recent data points | `n_points`, `tag_key?`, `tag_value?` |

### Example Queries

| Natural Language | Interpreted As | Function Called |
|---|---|---|
| "Show me average temperature last hour" | `aggregation_query(start=now-1h, end=now, func='avg', tag='sensor')` | `aggregation_query` |
| "What's the max value from sensor temp-1 today?" | `aggregation_query(start=midnight, end=now, func='max', tag_key='sensor', tag_value='temp-1')` | `aggregation_query` |
| "Get the latest 20 readings" | `latest_query(n_points=20)` | `latest_query` |
| "How many data points in the last 30 minutes?" | `aggregation_query(start=now-30m, end=now, func='count')` | `aggregation_query` |
| "All pressure readings yesterday" | `range_query(start=yesterday_midnight, end=today_midnight, tag_key='sensor', tag_value='pressure')` | `range_query` |

### Why Function Calling (Not Free-Form LLM Output)?

Traditional approaches send the question to an LLM and ask it to generate a query string (e.g., SQL). This is fragile — the model can hallucinate column names, invent syntax, or produce injection-vulnerable output.

**OpenAI function calling** works differently:
- The model is given a strict JSON schema of what functions exist and what parameters they accept
- It can ONLY produce a structured JSON object matching one of those schemas  
- No free-form query generation = no injection, no hallucination of query syntax
- The application controls all data access — the LLM only selects which function to call and with what parameters

This is the same pattern used by InfluxDB's new natural language features and Grafana's AI assistant.

---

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

### Delta Encoding — How It Works

Instead of storing absolute timestamps, we store the **difference** between consecutive values:

```
Raw timestamps:     [1714521600000, 1714521600100, 1714521600200, 1714521600350]
Delta-encoded:      [1714521600000,           100,           100,           150]
                     ↑ base (stored as Float64)   ↑ VarInt (1 byte each!)
```

A raw timestamp takes 8 bytes. A delta of 100ms fits in a single VarInt byte. **8x compression on timestamps alone.**

### Run-Length Encoding (RLE) — How It Works

Sensor data often repeats. Instead of storing every value, we store `[value, count]` pairs:

```
Raw values:     [22.5, 22.5, 22.5, 22.5, 22.5, 23.0, 23.0, 23.0]
RLE-encoded:    [(22.5, 5), (23.0, 3)]   ← 2 pairs instead of 8 values
```

Each pair = 12 bytes (8 Float64 + 4 UInt32). Eight raw Float64s = 64 bytes → 2 RLE pairs = 24 bytes. **62.5% reduction.**

### WAL Recovery Flow

```
1. Server starts → reads data.db → rebuilds in-memory index
2. Reads wal.log → finds uncommitted entries
3. Replays WAL entries into memtable
4. Flushes memtable → writes blocks to data.db
5. Clears wal.log → ready for new writes

During normal operation:
  write() → append to wal.log + memtable → flush when threshold hit → clear WAL
  
If crash happens between WAL write and flush:
  On restart → WAL replay recovers all "lost" data
```

---

## Benchmarks

### Storage Engine Performance

Evaluating write and query latencies targeting an arbitrary simulated "sensor" string fetching 10% bounds. _(Tested natively via `benchmark.js` in Node.js on local SSD)_.

| Injected Points | Write Durations | Insert Operations / Sec | Query Latency | Storage Reduction |
|-----------------|-----------------|--------------------|---------------|-------------------|
| **10,000**      | 23 ms           | ~434K pts/s        | 0.618 ms      | ~98.07%           |
| **100,000**     | 73 ms           | ~1.3M pts/s        | 0.844 ms      | ~98.08%           |
| **1,000,000**   | 609 ms          | ~1.6M pts/s        | 4.258 ms      | ~98.07%           |

> Note: Storage reduction calculates theoretical JSON representation vs actual bytes committed to ChronoStore `data.db`. High variance workloads without strict identical consecutive values will perform at closer to 60-75% footprint reduction.

### NL Query Performance

End-to-end latency for natural language queries (including OpenAI API round-trip):

| Component | Typical Latency |
|---|---|
| OpenAI function calling (GPT-4o-mini) | 300–600ms |
| ChronoStore query execution | < 5ms |
| Total end-to-end | ~350–650ms |

> The OpenAI API round-trip dominates total latency. ChronoStore's internal query execution remains sub-5ms regardless of the NL layer.

---

## Local Setup & API

```bash
# 1. Install dependencies
npm install

# 2. Configure environment variables
cp .env.example .env  # or edit .env directly
# Set OPENAI_API_KEY=sk-... for natural language queries

# 3. Start the server
npm start

# 4. Open the AI Query Console
# → http://localhost:3000

# 5. Run benchmarks
npm run benchmark
```

### Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP server port |
| `DATA_DIR` | `./data` | Directory for data.db and wal.log |
| `WAL_FLUSH_THRESHOLD` | `10000` | Points in memtable before flushing to disk |
| `DOWNSAMPLE_INTERVAL_MS` | `300000` | Downsampling worker interval (ms) |
| `OPENAI_API_KEY` | _(empty)_ | OpenAI API key for NL queries |

### REST API

#### Write Point
```bash
curl -X POST http://localhost:3000/api/write \
     -H 'Content-Type: application/json' \
     -d '{"ts": 1714521600000, "val": 22.5, "tags": {"sensor": "temp-1"}}'
```

#### Query Range
```bash
curl -G http://localhost:3000/api/query \
     --data-urlencode 'start=1714521600000' \
     --data-urlencode 'end=1714521700000' \
     --data-urlencode 'tags={"sensor":"temp-1"}'
```

#### Aggregate Data
```bash
curl -G http://localhost:3000/api/aggregate \
     --data-urlencode 'start=1714521600000' \
     --data-urlencode 'end=1714521700000' \
     --data-urlencode 'func=avg'
```

#### Natural Language Query
```bash
curl -X POST http://localhost:3000/api/query/natural \
     -H 'Content-Type: application/json' \
     -d '{"query": "show me average temperature last hour"}'
```

Response:
```json
{
  "naturalQuery": "show me average temperature last hour",
  "interpretedQuery": {
    "type": "aggregation_query",
    "aggregation": "avg",
    "start": 1714518000000,
    "end": 1714521600000,
    "startHuman": "2024-05-01T03:00:00.000Z",
    "endHuman": "2024-05-01T04:00:00.000Z",
    "tags": { "sensor": "temperature" }
  },
  "functionCalled": "aggregation_query",
  "result": { "aggregation": "avg", "value": 22.47, "pointsInRange": 3600 },
  "performance": {
    "openaiLatencyMs": 423,
    "storeLatencyMs": 2,
    "totalLatencyMs": 428
  }
}
```

#### Health Check
```bash
curl http://localhost:3000/api/health
```
