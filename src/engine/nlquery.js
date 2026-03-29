const OpenAI = require('openai');

// ─── OpenAI Tool Definitions (Function Calling) ────────────────────────────

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'range_query',
      description:
        'Query raw time-series data points within a time range, optionally filtered by a tag. ' +
        'Use this when the user wants to "show", "list", "get", or "fetch" data points.',
      parameters: {
        type: 'object',
        properties: {
          start_timestamp: {
            type: 'number',
            description: 'Start of the time range as a Unix epoch millisecond timestamp.',
          },
          end_timestamp: {
            type: 'number',
            description: 'End of the time range as a Unix epoch millisecond timestamp.',
          },
          tag_key: {
            type: 'string',
            description: 'Optional tag key to filter by, e.g. "sensor", "location", "device".',
          },
          tag_value: {
            type: 'string',
            description: 'Optional tag value to filter by, e.g. "temp-1", "garage".',
          },
        },
        required: ['start_timestamp', 'end_timestamp'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'aggregation_query',
      description:
        'Compute an aggregation (avg, min, max, count) over data points in a time range. ' +
        'Use this when the user asks for "average", "mean", "minimum", "maximum", "count", ' +
        '"total number of", "how many", "peak", "lowest", or "highest".',
      parameters: {
        type: 'object',
        properties: {
          start_timestamp: {
            type: 'number',
            description: 'Start of the time range as a Unix epoch millisecond timestamp.',
          },
          end_timestamp: {
            type: 'number',
            description: 'End of the time range as a Unix epoch millisecond timestamp.',
          },
          aggregation_type: {
            type: 'string',
            enum: ['avg', 'min', 'max', 'count'],
            description: 'The aggregation function to apply.',
          },
          tag_key: {
            type: 'string',
            description: 'Optional tag key to filter by.',
          },
          tag_value: {
            type: 'string',
            description: 'Optional tag value to filter by.',
          },
        },
        required: ['start_timestamp', 'end_timestamp', 'aggregation_type'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'latest_query',
      description:
        'Get the N most recent data points, optionally filtered by a tag. ' +
        'Use this when the user asks for "latest", "most recent", "last N points", "current".',
      parameters: {
        type: 'object',
        properties: {
          n_points: {
            type: 'integer',
            description: 'Number of most recent points to return. Defaults to 10.',
          },
          tag_key: {
            type: 'string',
            description: 'Optional tag key to filter by.',
          },
          tag_value: {
            type: 'string',
            description: 'Optional tag value to filter by.',
          },
        },
        required: ['n_points'],
      },
    },
  },
];

// ─── System Prompt ──────────────────────────────────────────────────────────

const SYSTEM_PROMPT = `You are a query translator for ChronoStore, a time-series database.
Your job is to convert natural language questions into structured function calls.

Important rules:
- The current time is provided in each user message. Use it to resolve relative time references like "last hour", "past 30 minutes", "today", "yesterday".
- All timestamps must be Unix epoch MILLISECONDS (not seconds).
- If the user mentions a sensor, device, or location name, use it as tag_key/tag_value.
- Common tag keys: "sensor", "device", "location", "type", "region".
- For "temperature" queries, assume tag_key="sensor" unless specified otherwise.
- If no specific count is mentioned for latest queries, default to 10 points.
- Always prefer aggregation_query when the user asks for averages, min, max, or counts.
- Always prefer range_query when the user wants raw data points.
- Always prefer latest_query when the user wants the most recent readings.`;

// ─── NLQuery Engine ─────────────────────────────────────────────────────────

class NLQueryEngine {
  constructor(apiKey) {
    if (!apiKey) {
      this.client = null;
      console.warn('[NLQuery] No OPENAI_API_KEY set — natural language queries disabled.');
      return;
    }
    this.client = new OpenAI({ apiKey });
    console.log('[NLQuery] OpenAI function-calling engine initialized.');
  }

  get isAvailable() {
    return this.client !== null;
  }

  /**
   * Parse a natural language query into a structured function call via OpenAI.
   * @param {string} userQuery - The natural language question.
   * @returns {{ functionName: string, args: object, openaiLatencyMs: number }}
   */
  async parse(userQuery) {
    if (!this.client) {
      throw new Error('OpenAI is not configured. Set OPENAI_API_KEY in your environment.');
    }

    const now = Date.now();
    const nowISO = new Date(now).toISOString();

    const t0 = performance.now();

    const response = await this.client.chat.completions.create({
      model: 'gpt-4o-mini',
      temperature: 0,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: `Current time: ${nowISO} (epoch ms: ${now})\n\nUser question: ${userQuery}`,
        },
      ],
      tools: TOOLS,
      tool_choice: 'required', // force a function call
    });

    const openaiLatencyMs = Math.round(performance.now() - t0);

    const toolCall = response.choices?.[0]?.message?.tool_calls?.[0];
    if (!toolCall) {
      throw new Error('OpenAI did not return a function call. Try rephrasing your query.');
    }

    const functionName = toolCall.function.name;
    let args;
    try {
      args = JSON.parse(toolCall.function.arguments);
    } catch {
      throw new Error('Failed to parse function arguments from OpenAI response.');
    }

    return { functionName, args, openaiLatencyMs };
  }

  /**
   * Execute a parsed function call against the ChronoStore.
   * @param {Store} store
   * @param {string} functionName
   * @param {object} args
   * @returns {{ result: any, storeLatencyMs: number, interpretedQuery: object }}
   */
  async execute(store, functionName, args) {
    const t0 = performance.now();
    let result;
    let interpretedQuery;

    const tags = {};
    if (args.tag_key && args.tag_value) {
      tags[args.tag_key] = args.tag_value;
    }

    switch (functionName) {
      case 'range_query': {
        interpretedQuery = {
          type: 'range_query',
          start: args.start_timestamp,
          end: args.end_timestamp,
          startHuman: new Date(args.start_timestamp).toISOString(),
          endHuman: new Date(args.end_timestamp).toISOString(),
          tags: Object.keys(tags).length > 0 ? tags : undefined,
        };
        result = await store.query({
          start: args.start_timestamp,
          end: args.end_timestamp,
          tags,
        });
        break;
      }

      case 'aggregation_query': {
        interpretedQuery = {
          type: 'aggregation_query',
          aggregation: args.aggregation_type,
          start: args.start_timestamp,
          end: args.end_timestamp,
          startHuman: new Date(args.start_timestamp).toISOString(),
          endHuman: new Date(args.end_timestamp).toISOString(),
          tags: Object.keys(tags).length > 0 ? tags : undefined,
        };
        const value = await store.aggregate({
          start: args.start_timestamp,
          end: args.end_timestamp,
          tags,
          func: args.aggregation_type,
        });
        result = {
          aggregation: args.aggregation_type,
          value,
          pointsInRange: (
            await store.query({
              start: args.start_timestamp,
              end: args.end_timestamp,
              tags,
            })
          ).length,
        };
        break;
      }

      case 'latest_query': {
        const n = args.n_points || 10;
        interpretedQuery = {
          type: 'latest_query',
          n_points: n,
          tags: Object.keys(tags).length > 0 ? tags : undefined,
        };
        // Query the last 24 hours as a reasonable window to find "latest" points
        const end = Date.now();
        const start = end - 24 * 60 * 60 * 1000;
        const allPoints = await store.query({ start, end, tags });
        // Take the last N
        result = allPoints.slice(-n);
        break;
      }

      default:
        throw new Error(`Unknown function: ${functionName}`);
    }

    const storeLatencyMs = Math.round(performance.now() - t0);
    return { result, storeLatencyMs, interpretedQuery };
  }
}

module.exports = NLQueryEngine;
