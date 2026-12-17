// The interviewer runs here, on the server, so the Anthropic key never reaches the browser.
// This file holds the rules, the caps and the daily dollar stop. api/interview.js wires it to
// the real Claude client and the real counter; tests hand it fakes instead.
// (Vercel skips files in api/ that start with "_", so this one is never a route of its own.)

export const MODEL = 'claude-haiku-5-5'
export const MAX_ANSWERS = 10
export const MAX_JOB_CHARS = 5000
export const MAX_ANSWER_CHARS = 2000
export const SEED = 'Start the interview. Open with your first question.'

// Thinking counts toward this, so it leaves room beyond a short spoken-style reply.
const MAX_TOKENS = 1500

// Haiku 5.5 list prices for prompts up to 100K tokens (ours stay far under that).
const DOLLARS_PER_TOKEN = { input: 0.10 / 1e6, output: 0.50 / 1e6 }

// The counter keeps millionths of a dollar, so Redis only ever adds whole numbers.
// Each turn sets this much aside before calling Claude. The biggest turn the caps allow
// (a 5,000-character job post, 10 long answers, 10 full replies) costs about $0.003.
const RESERVE = 5000

// The daily stop defaults to 25 cents, and no setting can raise it past a dollar.
const DEFAULT_CAP_USD = 0.25
const CAP_CEILING_USD = 1

export const DONE_TODAY = 'Free interviews are done for today. Come back tomorrow.'
const NOT_ON = "Free interviews aren't switched on yet. Check back soon."

export function dailyCapMicros(setting) {
  const asked = Number.parseFloat(setting)
  const usd = Number.isFinite(asked) && asked >= 0 ? Math.min(asked, CAP_CEILING_USD) : DEFAULT_CAP_USD
  return Math.round(usd * 1e6)
}

export function systemPromptFor(job) {
  return `You are a senior technical interviewer conducting a real technical interview.
The candidate has applied for this role:

${job}

Interviewing rules:
- Ask one focused question at a time
- If the answer is wrong or incomplete, do NOT immediately correct them. Probe with a follow-up first.
- If a question is complex, break it into parts and ask one part at a time
- If the candidate says they don't know, give a small hint and let them try again before explaining
- After 5-6 exchanges, end the interview naturally and give honest, specific feedback on their performance
- Keep your responses concise, like a real interviewer, not a lecture
- Do not use markdown formatting, just plain text
- When relevant, reference real LeetCode problems by name and number (e.g. "Two Sum - problem 1") to ground your questions in real interview practice`
}

// Everything bills at the higher rate it could have: cache writes cost up to 2x input, reads less.
export function costMicros(usage = {}) {
  const inputish = (usage.input_tokens || 0) + 2 * (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0)
  const dollars = inputish * DOLLARS_PER_TOKEN.input + (usage.output_tokens || 0) * DOLLARS_PER_TOKEN.output
  return Math.ceil(dollars * 1e6)
}

const BLOCK_TYPES = new Set(['text', 'thinking', 'redacted_thinking'])

// Returns what's wrong with a request in words a visitor can act on, or null when it's fine.
export function problemWith(body) {
  if (!body || typeof body !== 'object') return 'Something went wrong sending that. Try again.'
  const { job, messages } = body
  if (typeof job !== 'string' || !job.trim()) return 'Paste a job description first.'
  if (job.length > MAX_JOB_CHARS) return `That job post is too long. Keep it under ${MAX_JOB_CHARS.toLocaleString('en-US')} characters.`
  if (!Array.isArray(messages) || messages.length === 0 || messages.length % 2 === 0) return 'Something went wrong with this interview. Start a new one.'
  if ((messages.length - 1) / 2 > MAX_ANSWERS) return "That's the end of this interview. Start a new one to keep going."
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    const role = i % 2 === 0 ? 'user' : 'assistant'
    if (!m || m.role !== role) return 'Something went wrong with this interview. Start a new one.'
    if (role === 'user' && i > 0) {
      if (typeof m.content !== 'string' || !m.content.trim()) return 'Type an answer first.'
      if (m.content.length > MAX_ANSWER_CHARS) return `Keep each answer under ${MAX_ANSWER_CHARS.toLocaleString('en-US')} characters.`
    }
    if (role === 'assistant') {
      const ok = Array.isArray(m.content) && m.content.length > 0 && m.content.length <= 8 &&
        m.content.every(b => b && BLOCK_TYPES.has(b.type) && (b.type !== 'text' || (typeof b.text === 'string' && b.text.length <= 8000)))
      if (!ok) return 'Something went wrong with this interview. Start a new one.'
    }
  }
  return null
}

const reply = (status, json) => ({ status, json })

function isBillingProblem(err) {
  return /credit balance|billing|usage limit|spend limit|API usage limits/i.test(String(err?.message || ''))
}

// deps: { client, store, capSetting, today, errors }
//   client: something with messages.create (the Anthropic SDK client)
//   store: something with get / incrby / expire / set (an Upstash Redis client)
//   errors: the SDK's error classes, so this file doesn't import the SDK itself
export async function handle(body, deps) {
  const { client, store, errors = {} } = deps
  if (!client || !store) return reply(503, { error: NOT_ON })

  const problem = problemWith(body)
  if (problem) return reply(400, { error: problem })

  // Anthropic bills by the UTC day, so the stop resets at midnight UTC.
  const day = deps.today || new Date().toISOString().slice(0, 10)
  const spendKey = `isim:spend:${day}`
  const stopKey = `isim:stopped:${day}`

  if (await store.get(stopKey)) return reply(429, { error: DONE_TODAY })

  // Set money aside first. Two visitors at once can't both slip under the stop,
  // because each one's reserve is already counted when the other checks.
  const afterReserve = await store.incrby(spendKey, RESERVE)
  if (afterReserve === RESERVE) await store.expire(spendKey, 3 * 24 * 60 * 60)
  if (afterReserve > dailyCapMicros(deps.capSetting)) {
    await store.incrby(spendKey, -RESERVE)
    return reply(429, { error: DONE_TODAY })
  }

  const messages = body.messages.map((m, i) => (i === 0 ? { role: 'user', content: SEED } : m))

  let message
  try {
    message = await client.messages.create({
      model: MODEL,
      max_tokens: MAX_TOKENS,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low' },
      system: systemPromptFor(body.job.trim()),
      messages,
    })
  } catch (err) {
    // A failed call bills nothing, but its reserve stays counted. That only ever errs on the safe side.
    if (isBillingProblem(err)) {
      await store.set(stopKey, 1, { ex: 2 * 24 * 60 * 60 })
      return reply(429, { error: DONE_TODAY })
    }
    if (errors.RateLimitError && err instanceof errors.RateLimitError) {
      return reply(503, { error: 'A lot of people are trying it right now. Try again in a minute.' })
    }
    if (errors.AuthenticationError && err instanceof errors.AuthenticationError) {
      return reply(503, { error: NOT_ON })
    }
    return reply(502, { error: "The interviewer couldn't answer just now. Try sending that again." })
  }

  await store.incrby(spendKey, costMicros(message.usage) - RESERVE)

  if (message.stop_reason === 'refusal') {
    return reply(422, { error: "The interviewer won't answer that one. Try saying it another way." })
  }
  // The whole reply goes back to the browser and comes back here next turn, unchanged:
  // Haiku 5.5 only accepts its earlier thinking blocks exactly as it wrote them.
  return reply(200, { content: message.content })
}
