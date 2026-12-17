// POST /api/interview: one interviewer turn. The rules and the caps live in _interview.js.
import Anthropic from '@anthropic-ai/sdk'
import { Redis } from '@upstash/redis'
import { handle } from './_interview.js'

// Vercel's Upstash connection names its settings KV_*; a database added by hand uses UPSTASH_*.
const redisUrl = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL
const redisToken = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN
const store = redisUrl && redisToken ? new Redis({ url: redisUrl, token: redisToken }) : null

// Reads ANTHROPIC_API_KEY. One retry at most, so a bad minute can't turn into a pile of calls.
const client = process.env.ANTHROPIC_API_KEY ? new Anthropic({ maxRetries: 1, timeout: 45_000 }) : null

const errors = { RateLimitError: Anthropic.RateLimitError, AuthenticationError: Anthropic.AuthenticationError }

export async function POST(request) {
  const text = await request.text()
  if (text.length > 200_000) {
    return Response.json({ error: "That's too much text for one interview. Start a new one." }, { status: 413 })
  }
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return Response.json({ error: 'Something went wrong sending that. Try again.' }, { status: 400 })
  }
  try {
    const { status, json } = await handle(body, { client, store, errors, capSetting: process.env.DAILY_CAP_USD })
    return Response.json(json, { status })
  } catch {
    // Most likely the counter can't be reached. Without it there's no daily stop, so say no.
    return Response.json({ error: "The interviewer isn't working right now. Try again later." }, { status: 503 })
  }
}
