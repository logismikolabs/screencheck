import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { buildConsistencyReviewPrompt, buildPageReviewPrompt } from './prompts.js';
import type {
  ConsistencyReviewInput,
  IssueCategory,
  PageReviewInput,
  Severity,
  TokenUsage,
  VisionIssueDraft,
  VisionProviderConfig,
  VisionProviderName,
  VisionReviewer,
  VisionReviewOutput,
} from './types.js';

const VALID_SEVERITIES = new Set<Severity>(['critical', 'major', 'minor', 'info']);
const VALID_CATEGORIES = new Set<IssueCategory>([
  'layout',
  'overflow',
  'overlap',
  'clipping',
  'contrast',
  'typography',
  'alignment',
  'broken-image',
  'empty-state',
  'inconsistency',
  'responsive',
  'navigation',
  'accessibility',
  'http-error',
  'capture-error',
  'blank-page',
  'duplicate-page',
  'visual-regression',
  'other',
]);

const DEFAULT_MODELS: Record<VisionProviderName, string> = {
  openai: 'gpt-4o-mini',
  anthropic: 'claude-sonnet-4-20250514',
  gemini: 'gemini-2.5-flash',
};

interface EncodedImage {
  base64: string;
  mimeType: 'image/png' | 'image/jpeg';
}

async function loadEncodedImage(filePath: string): Promise<EncodedImage> {
  const buf = await readFile(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mimeType = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png';
  return {
    base64: buf.toString('base64'),
    mimeType,
  };
}

/**
 * Parse and normalize JSON output from a Vision LLM response.
 */
export function parseVisionResponse(rawText: string): VisionReviewOutput {
  let cleaned = rawText.trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    // Fallback: try extracting outermost JSON object
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        parsed = JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        throw new Error(`Vision reviewer returned non-JSON output: ${cleaned.slice(0, 200)}`);
      }
    } else {
      throw new Error(`Vision reviewer returned non-JSON output: ${cleaned.slice(0, 200)}`);
    }
  }

  if (!parsed || typeof parsed !== 'object') {
    return { issues: [] };
  }

  const record = parsed as Record<string, unknown>;
  const summary = typeof record.summary === 'string' ? record.summary : undefined;
  const rawIssues = Array.isArray(record.issues) ? record.issues : [];

  const issues: VisionIssueDraft[] = [];
  const MAX_ISSUES = 100;
  const MAX_TEXT = 2000;
  for (const item of rawIssues.slice(0, MAX_ISSUES)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, MAX_TEXT) : '';
    const description =
      typeof obj.description === 'string' ? obj.description.trim().slice(0, MAX_TEXT) : '';
    if (!title && !description) continue;

    const rawSeverity = typeof obj.severity === 'string' ? obj.severity.toLowerCase() : 'minor';
    const severity: Severity = VALID_SEVERITIES.has(rawSeverity as Severity)
      ? (rawSeverity as Severity)
      : 'minor';

    const rawCategory = typeof obj.category === 'string' ? obj.category.toLowerCase() : 'other';
    const category: IssueCategory = VALID_CATEGORIES.has(rawCategory as IssueCategory)
      ? (rawCategory as IssueCategory)
      : 'other';

    const draft: VisionIssueDraft = {
      severity,
      category,
      title: title || description.slice(0, 80),
      description: description || title,
    };

    if (typeof obj.suggestion === 'string' && obj.suggestion.trim()) {
      draft.suggestion = obj.suggestion.trim();
    }
    if (typeof obj.confidence === 'number' && Number.isFinite(obj.confidence)) {
      draft.confidence = Math.max(0, Math.min(1, obj.confidence));
    }
    if (Array.isArray(obj.affectedPages)) {
      draft.affectedPages = obj.affectedPages.filter((p): p is string => typeof p === 'string');
    }
    if (Array.isArray(obj.affectedViewports)) {
      draft.affectedViewports = obj.affectedViewports.filter(
        (v): v is string => typeof v === 'string',
      );
    }

    issues.push(draft);
  }

  return { summary, issues };
}

function resolveApiKey(provider: VisionProviderName, explicitKey?: string): string {
  if (explicitKey) return explicitKey;
  const envMap: Record<VisionProviderName, string[]> = {
    openai: ['OPENAI_API_KEY'],
    anthropic: ['ANTHROPIC_API_KEY'],
    gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  };
  for (const envName of envMap[provider]) {
    const val = process.env[envName];
    if (val) return val;
  }
  throw new Error(
    `Missing API key for vision provider "${provider}". Set ${envMap[provider].join(' or ')} or pass apiKey in reviewer config.`,
  );
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  retries: number,
): Promise<{ ok: boolean; status: number; text: string }> {
  let attempt = 0;
  while (true) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, { ...init, signal: controller.signal });
      if ((response.status === 429 || response.status >= 500) && attempt < retries) {
        const retryAfterRaw = response.headers.get('retry-after');
        const retryAfterSec = retryAfterRaw ? Number.parseFloat(retryAfterRaw) : Number.NaN;
        const delayMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(15_000, retryAfterSec * 1000)
          : Math.min(10_000, 500 * 2 ** attempt);
        clearTimeout(timer);
        await response.body?.cancel();
        attempt++;
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      // Body read happens under the same timeout as the headers.
      const text = await response.text();
      return { ok: response.ok, status: response.status, text };
    } catch (err) {
      if (attempt < retries) {
        const delayMs = Math.min(10_000, 500 * 2 ** attempt);
        clearTimeout(timer);
        attempt++;
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

async function callOpenAI(
  config: VisionProviderConfig,
  prompt: string,
  images: EncodedImage[],
): Promise<VisionReviewOutput> {
  const apiKey = resolveApiKey('openai', config.apiKey);
  const baseUrl = (config.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = config.model ?? DEFAULT_MODELS.openai;
  const timeoutMs = config.timeoutMs ?? 60_000;
  const retries = config.retries ?? 2;

  const content: Array<Record<string, unknown>> = [
    { type: 'text', text: prompt },
    ...images.map((img) => ({
      type: 'image_url',
      image_url: {
        url: `data:${img.mimeType};base64,${img.base64}`,
        detail: 'high',
      },
    })),
  ];

  const response = await fetchWithRetry(
    `${baseUrl}/chat/completions`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        max_tokens: config.maxTokens ?? 2048,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content }],
      }),
    },
    timeoutMs,
    retries,
  );

  if (!response.ok) {
    throw new Error(`OpenAI API error (${response.status}): ${response.text.slice(0, 300)}`);
  }

  const data = JSON.parse(response.text) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  };
  const text = data.choices?.[0]?.message?.content ?? '';
  const parsed = parseVisionResponse(text);
  if (data.usage) {
    parsed.usage = {
      promptTokens: data.usage.prompt_tokens ?? 0,
      completionTokens: data.usage.completion_tokens ?? 0,
      totalTokens: data.usage.total_tokens ?? 0,
    };
  }
  return parsed;
}

async function callAnthropic(
  config: VisionProviderConfig,
  prompt: string,
  images: EncodedImage[],
): Promise<VisionReviewOutput> {
  const apiKey = resolveApiKey('anthropic', config.apiKey);
  const baseUrl = (config.baseUrl ?? 'https://api.anthropic.com/v1').replace(/\/+$/, '');
  const model = config.model ?? DEFAULT_MODELS.anthropic;
  const timeoutMs = config.timeoutMs ?? 60_000;
  const retries = config.retries ?? 2;

  const content: Array<Record<string, unknown>> = [
    ...images.map((img) => ({
      type: 'image',
      source: {
        type: 'base64',
        media_type: img.mimeType,
        data: img.base64,
      },
    })),
    { type: 'text', text: prompt },
  ];

  const response = await fetchWithRetry(
    `${baseUrl}/messages`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: config.maxTokens ?? 2048,
        messages: [{ role: 'user', content }],
      }),
    },
    timeoutMs,
    retries,
  );

  if (!response.ok) {
    throw new Error(`Anthropic API error (${response.status}): ${response.text.slice(0, 300)}`);
  }

  const data = JSON.parse(response.text) as {
    content?: Array<{ type?: string; text?: string }>;
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  const text = data.content?.find((c) => c.type === 'text')?.text ?? '';
  const parsed = parseVisionResponse(text);
  if (data.usage) {
    const promptTokens = data.usage.input_tokens ?? 0;
    const completionTokens = data.usage.output_tokens ?? 0;
    parsed.usage = {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
    };
  }
  return parsed;
}

async function callGemini(
  config: VisionProviderConfig,
  prompt: string,
  images: EncodedImage[],
): Promise<VisionReviewOutput> {
  const apiKey = resolveApiKey('gemini', config.apiKey);
  const baseUrl = (config.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta').replace(
    /\/+$/,
    '',
  );
  const model = config.model ?? DEFAULT_MODELS.gemini;
  const timeoutMs = config.timeoutMs ?? 60_000;
  const retries = config.retries ?? 2;

  const parts: Array<Record<string, unknown>> = [
    { text: prompt },
    ...images.map((img) => ({
      inlineData: {
        mimeType: img.mimeType,
        data: img.base64,
      },
    })),
  ];

  const response = await fetchWithRetry(
    `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: {
          responseMimeType: 'application/json',
          maxOutputTokens: config.maxTokens ?? 2048,
        },
      }),
    },
    timeoutMs,
    retries,
  );

  if (!response.ok) {
    throw new Error(`Gemini API error (${response.status}): ${response.text.slice(0, 300)}`);
  }

  const data = JSON.parse(response.text) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      totalTokenCount?: number;
    };
  };
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
  const parsed = parseVisionResponse(text);
  if (data.usageMetadata) {
    const promptTokens = data.usageMetadata.promptTokenCount ?? 0;
    const completionTokens = data.usageMetadata.candidatesTokenCount ?? 0;
    parsed.usage = {
      promptTokens,
      completionTokens,
      totalTokens: data.usageMetadata.totalTokenCount ?? promptTokens + completionTokens,
    };
  }
  return parsed;
}

/**
 * Create a built-in VisionReviewer backed by OpenAI, Anthropic, or Gemini.
 */
export function createVisionReviewer(config: VisionProviderConfig): VisionReviewer {
  // Fail fast at configuration time rather than once per screenshot.
  resolveApiKey(config.provider, config.apiKey);
  const invoke = async (prompt: string, imagePaths: string[]): Promise<VisionReviewOutput> => {
    const images = await Promise.all(imagePaths.map((p) => loadEncodedImage(p)));
    switch (config.provider) {
      case 'openai':
        return callOpenAI(config, prompt, images);
      case 'anthropic':
        return callAnthropic(config, prompt, images);
      case 'gemini':
        return callGemini(config, prompt, images);
      default:
        throw new Error(`Unsupported vision provider: ${String(config.provider)}`);
    }
  };

  return {
    name: `${config.provider}:${config.model ?? DEFAULT_MODELS[config.provider]}`,
    async reviewPage(input: PageReviewInput): Promise<VisionReviewOutput> {
      const prompt = buildPageReviewPrompt(input);
      return invoke(prompt, [input.artifact.path]);
    },
    async reviewConsistency(input: ConsistencyReviewInput): Promise<VisionReviewOutput> {
      const prompt = buildConsistencyReviewPrompt(input);
      return invoke(
        prompt,
        input.artifacts.map((a) => a.path),
      );
    },
  };
}

function isVisionReviewer(value: unknown): value is VisionReviewer {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as VisionReviewer).reviewPage === 'function'
  );
}

/**
 * Resolve a VisionReviewer from explicit config, custom instance, or environment variables.
 * Returns `null` if no reviewer is configured and no API key env var is present.
 */
export function resolveReviewer(
  reviewer?: VisionReviewer | VisionProviderConfig | false,
): VisionReviewer | null {
  if (reviewer === false) {
    return null;
  }
  if (reviewer) {
    return isVisionReviewer(reviewer) ? reviewer : createVisionReviewer(reviewer);
  }
  if (process.env.OPENAI_API_KEY) {
    return createVisionReviewer({ provider: 'openai' });
  }
  if (process.env.ANTHROPIC_API_KEY) {
    return createVisionReviewer({ provider: 'anthropic' });
  }
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) {
    return createVisionReviewer({ provider: 'gemini' });
  }
  return null;
}
