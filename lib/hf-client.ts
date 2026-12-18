/**
 * Thin wrapper around the Hugging Face Inference Providers API (OpenAI-compatible).
 *
 * One endpoint for every provider: https://router.huggingface.co/v1/chat/completions
 * The provider is pinned with a suffix on the HF model ID: "google/gemma-3-12b-it:deepinfra".
 *
 * IMPORTANT: Hugging Face changes this without notice, and the prototype breaks
 * while sitting untouched. Both failures showed as "Failed to parse note":
 *   - Aug 2026: the extraction model (together / Qwen2.5-7B-Instruct-Turbo) was
 *     dropped from the catalog, so every call returned a permanent 503.
 *   - Dec 2026: the router stopped accepting per-provider paths
 *     (/{provider}/v1/chat/completions → 400 "Direct requests to /<provider> are
 *     no longer supported"), and featherless-ai, nscale and novita stopped
 *     serving these models.
 *
 * So calls walk a list of {provider, model} candidates and use the first that
 * answers. Re-check the catalog (public, no token) with:
 *   curl -s https://router.huggingface.co/v1/models
 */

const HF_ROUTER_URL = 'https://router.huggingface.co/v1/chat/completions'

export interface ModelCandidate {
  provider: string
  model: string
}

/**
 * Field extraction, ordered best-first. Every entry was confirmed "live" in the
 * router catalog on 2026-12-18. The same model sits on two providers first, then
 * a different model family — so neither one provider going down nor one model
 * being retired can take out the whole chain.
 */
export const HF_TEXT_CANDIDATES: ModelCandidate[] = [
  { provider: 'deepinfra', model: 'google/gemma-3-12b-it' },
  { provider: 'nextbit',   model: 'google/gemma-3-12b-it' },
  { provider: 'groq',      model: 'meta-llama/Llama-3.1-8B-Instruct' },
  { provider: 'deepinfra', model: 'meta-llama/Llama-3.1-8B-Instruct' },
]

/** Shift summaries — Gemma 3 writes more natural prose with low hallucination. */
export const HF_SUMMARY_CANDIDATES: ModelCandidate[] = [
  { provider: 'deepinfra', model: 'google/gemma-3-12b-it' },
  { provider: 'nextbit',   model: 'google/gemma-3-12b-it' },
  { provider: 'nebius',    model: 'google/gemma-3-27b-it' },
]

// Back-compat single-value exports (the head of each chain)
export const HF_DEFAULT_PROVIDER = HF_TEXT_CANDIDATES[0].provider
export const HF_TEXT_MODEL = HF_TEXT_CANDIDATES[0].model
export const HF_SUMMARY_PROVIDER = HF_SUMMARY_CANDIDATES[0].provider
export const HF_SUMMARY_MODEL = HF_SUMMARY_CANDIDATES[0].model

interface Message {
  role: 'system' | 'user' | 'assistant'
  content: string
}

interface HFChatOptions {
  model?: string
  provider?: string   // overrides default provider
  messages: Message[]
  maxTokens?: number
  temperature?: number
}

interface HFChatResponse {
  choices: Array<{
    message: { content: string }
  }>
}

export async function hfChat(options: HFChatOptions): Promise<string> {
  const token = process.env.HF_API_TOKEN
  if (!token) throw new Error('HF_API_TOKEN not configured')

  const provider = options.provider ?? HF_DEFAULT_PROVIDER
  const model = `${options.model ?? HF_TEXT_MODEL}:${provider}`

  const res = await fetch(HF_ROUTER_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      messages: options.messages,
      max_tokens: options.maxTokens ?? 512,
      temperature: options.temperature ?? 0.2,
    }),
  })

  if (!res.ok) {
    const body = await res.text()
    throw new Error(`HF chat API error ${res.status}: ${body}`)
  }

  const data = (await res.json()) as HFChatResponse
  return data.choices[0]?.message?.content?.trim() ?? ''
}

export interface HFChatResult {
  content: string
  provider: string
  model: string
}

/**
 * Try each candidate in order and return the first non-empty completion.
 * Throws only when every candidate fails, with each one's reason attached so
 * the cause is visible in logs instead of hidden behind a generic message.
 *
 * A missing token fails immediately — three more attempts cannot fix it and
 * would only add latency to an error the operator is waiting on.
 */
export async function hfChatWithFallback(
  options: Omit<HFChatOptions, 'model' | 'provider'>,
  candidates: ModelCandidate[] = HF_TEXT_CANDIDATES,
): Promise<HFChatResult> {
  if (!process.env.HF_API_TOKEN) throw new Error('HF_API_TOKEN not configured')

  const failures: string[] = []

  for (const { provider, model } of candidates) {
    try {
      const content = await hfChat({ ...options, provider, model })
      if (content) {
        if (failures.length > 0) {
          console.warn(`[hf] fell back to ${provider}/${model} after: ${failures.join(' | ')}`)
        }
        return { content, provider, model }
      }
      failures.push(`${provider}/${model}: empty response`)
    } catch (err) {
      failures.push(`${provider}/${model}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  throw new Error(`All ${candidates.length} model candidates failed — ${failures.join(' | ')}`)
}

/** Strip markdown code fences and parse JSON from an LLM response. */
export function parseJsonResponse<T>(raw: string): T {
  const cleaned = raw
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/, '')
    .trim()

  try {
    return JSON.parse(cleaned) as T
  } catch {
    // Some models wrap the object in prose ("Here is the JSON: {...}").
    // Fall back to the outermost {...} span before giving up.
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1)) as T
    }
    throw new Error(`Response was not JSON: ${cleaned.slice(0, 200)}`)
  }
}
