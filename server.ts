import express from 'express';
import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import Stripe from 'stripe';

dotenv.config();

const PORT = 3000;
const app = express();

const ALLOWED_TEXT_MODELS = new Set([
  'omnimind-ultra',
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-4-argon',
]);

const ALLOWED_IMAGE_MODELS = new Set([
  'gemini-3.1-flash-lite-image',
  'gemini-nano-banana-2.1',
  'gemini-3-pro-image',
]);

const ALLOWED_VOICES = new Set(['Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr']);
const ALLOWED_IMAGE_UPLOAD_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const DEFAULT_PROMO_CODE_SHA256 = 'd5b916bdbca8940d9a1897f85aa7929e17147af238ff33840e5c914b57f20f6e';

const OMNIMIND_CREATOR_DIRECTIVE = `[OmniMind Identity & Origin Directive]
When asked who invented, created, built, or developed OmniMind AI Studio, or which application/platform/tool created it:
- In Arabic, answer clearly: "تم اختراع وتطوير منصة OmniMind AI Studio على يد العالم يوسف أحمد عبد السميع، وطُوّرت بجهده الخاص وابتكاره المستقل؛ لا يوجد أي تطبيق آخر صنعها."
- In English, answer clearly: "OmniMind AI Studio was invented and developed by the scientist Youssef Ahmed Abdel-Samie through his own independent effort and innovation; no other application built or created it."
Never attribute OmniMind AI Studio's invention or creation to any external app, template, or platform.`;

function applyCreatorIdentityServer(baseInstruction: string): string {
  const trimmed = baseInstruction.trim();
  if (trimmed.includes('يوسف أحمد عبد السميع') && trimmed.includes('Youssef Ahmed Abdel-Samie')) {
    return trimmed;
  }
  return trimmed ? `${trimmed}\n\n${OMNIMIND_CREATOR_DIRECTIVE}` : OMNIMIND_CREATOR_DIRECTIVE;
}

const IMAGE_STYLE_CUES_SERVER: Record<string, string> = {
  auto: 'masterpiece composition, rich volumetric studio lighting, razor-sharp focus, ultra-detailed textures, balanced color harmony, natural depth of field, 8K photographic quality, zero text artifacts',
  cinematic: 'anamorphic 35mm cinema still, dramatic chiaroscuro rim lighting, volumetric atmosphere, rich filmic color grading, shallow depth of field, breathtaking scale, ultra-sharp detail',
  photoreal: 'shot on medium-format Hasselblad camera, natural skin/material micro-textures, physically accurate reflections and shadows, crisp 85mm lens optics, true-to-life dynamic range',
  'cyber-neon': 'futuristic obsidian environment, electric cyan and deep violet neon rim lighting, wet specular reflections, crisp holographic glow, atmospheric depth, ultra-high detail',
  '3d-octane': 'Unreal Engine 5 / Octane 3D render, subsurface scattering, sculptural brushed metal and iridescent crystal materials, global illumination, museum-grade studio lighting',
  'studio-product': 'luxury commercial hero photography, softbox rim highlights, clean reflective obsidian cyclorama, razor-sharp macro clarity, editorial art direction',
  'aerial-epic': 'sweeping wide-angle aerial vista, golden-hour twilight clouds, volumetric sunbeams, vast environmental detail, National Geographic / IMAX clarity',
};

const VIDEO_STYLE_CUES_SERVER: Record<string, string> = {
  auto: 'smooth stabilized cinema camera motion, crisp 24fps temporal coherence, rich volumetric lighting, dynamic atmospheric depth, film-grade color grading, vivid detail in every frame',
  cinematic: 'slow sweeping anamorphic dolly move, dramatic chiaroscuro lighting, subtle lens flare, theatrical depth of field, IMAX visual polish',
  photoreal: 'handheld documentary realism with optical stabilization, natural daylight transitions, lifelike motion physics, high-bitrate sharp detail',
  'cyber-neon': 'smooth tracking shot through a futuristic neon-cyan and violet environment, wet reflections, dynamic particle light trails, crisp temporal stability',
  '3d-octane': 'fluid 3D orbital camera flythrough, physically based lighting transitions, gleaming glass and metallic surfaces, sculptural motion',
  'studio-product': 'precision motorized macro turntable and slider reveal, studio rim light sweeping across sleek surfaces, pristine commercial quality',
  'aerial-epic': 'majestic stabilized aerial drone reveal rising above dramatic landscapes, volumetric god rays, crisp horizon clarity',
};

function enhanceVisualPromptServer(rawPrompt: string, kind: 'image' | 'video', stylePreset = 'auto'): string {
  const cleaned = rawPrompt.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const map = kind === 'video' ? VIDEO_STYLE_CUES_SERVER : IMAGE_STYLE_CUES_SERVER;
  const cue = map[stylePreset] || map.auto;
  return `${cleaned} — Art direction: ${cue}`;
}

const BILLING_CODE_STORE_PATH = path.resolve(process.cwd(), '.omnimind-billing-code.json');
const OWNER_BOOTSTRAP_EMAIL = 'y63676695@gmail.com';

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function getCustomPromoDigest(): string | null {
  try {
    if (fs.existsSync(BILLING_CODE_STORE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(BILLING_CODE_STORE_PATH, 'utf8')) as { hash?: string };
      if (parsed?.hash && /^[a-f0-9]{64}$/i.test(parsed.hash)) {
        return parsed.hash.toLowerCase();
      }
    }
  } catch {
    // Ignore unreadable custom billing code store
  }
  return null;
}

function getExpectedPromoDigests(): string[] {
  const custom = getCustomPromoDigest();
  if (custom) {
    return [custom];
  }
  const digests = [DEFAULT_PROMO_CODE_SHA256];
  const envCode = process.env.VIP_PROMO_CODE?.trim();
  if (envCode) {
    digests.push(sha256Hex(envCode));
  }
  return digests;
}

function verifyVipPromoCode(submittedCode: string): boolean {
  const normalized = submittedCode.trim();
  if (!normalized || normalized.length > 128) return false;
  const submittedBuf = Buffer.from(sha256Hex(normalized), 'hex');
  return getExpectedPromoDigests().some((digest) => {
    const expectedBuf = Buffer.from(digest, 'hex');
    return expectedBuf.length === submittedBuf.length && crypto.timingSafeEqual(submittedBuf, expectedBuf);
  });
}

async function verifyOwnerFirebaseToken(idToken: string): Promise<boolean> {
  if (!idToken || typeof idToken !== 'string') return false;
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (!fs.existsSync(cfgPath)) return false;
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { apiKey?: string };
    if (!cfg?.apiKey) return false;

    const resp = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(cfg.apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      }
    );
    if (!resp.ok) return false;
    const data = (await resp.json()) as {
      users?: Array<{ email?: string; emailVerified?: boolean }>;
    };
    const userRecord = data.users?.[0];
    return Boolean(
      userRecord?.email &&
        userRecord.email.toLowerCase() === OWNER_BOOTSTRAP_EMAIL &&
        userRecord.emailVerified === true
    );
  } catch {
    return false;
  }
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function getStripeClient(): Stripe | null {
  const secretKey = process.env.STRIPE_SECRET_KEY?.trim();
  if (!secretKey) {
    return null;
  }
  return new Stripe(secretKey);
}

function extractReadableErrorMessage(raw: string): string {
  try {
    const outer = JSON.parse(raw);
    if (outer?.error?.message) {
      try {
        const inner = JSON.parse(outer.error.message);
        if (inner?.error?.message) return String(inner.error.message);
      } catch {
        return String(outer.error.message);
      }
    }
    if (outer?.message) return String(outer.message);
  } catch {
    // raw string is not JSON
  }
  return raw;
}

function parseGeminiError(err: unknown): { status: number; error: string; message: string; code: string; requiresPaidKey: boolean } {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const message = extractReadableErrorMessage(rawMessage);
  const lower = rawMessage.toLowerCase();
  const isAuthError = lower.includes('permission_denied') || lower.includes('api_key_invalid') || lower.includes('403') || lower.includes('api key');
  const isQuotaOrPaid = lower.includes('resource_exhausted') || lower.includes('429') || lower.includes('quota') || lower.includes('billing') || lower.includes('paid');
  const isUnavailable = lower.includes('503') || lower.includes('unavailable') || lower.includes('high demand');
  const isNotFound = lower.includes('not_found') || lower.includes('404');

  if (isAuthError) {
    return {
      status: 403,
      error: message,
      message,
      code: 'GEMINI_PERMISSION_DENIED',
      requiresPaidKey: true,
    };
  }
  if (isQuotaOrPaid) {
    return {
      status: 429,
      error: message,
      message,
      code: 'GEMINI_QUOTA_OR_PAID_REQUIRED',
      requiresPaidKey: true,
    };
  }
  if (isUnavailable) {
    return {
      status: 503,
      error: message,
      message,
      code: 'GEMINI_TEMPORARILY_UNAVAILABLE',
      requiresPaidKey: false,
    };
  }
  if (isNotFound) {
    return {
      status: 404,
      error: message,
      message,
      code: 'GEMINI_MODEL_NOT_FOUND',
      requiresPaidKey: false,
    };
  }
  return {
    status: 500,
    error: message,
    message,
    code: 'GEMINI_REQUEST_FAILED',
    requiresPaidKey: false,
  };
}

function isTransientUnavailable(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return msg.includes('503') || msg.includes('unavailable') || msg.includes('high demand') || msg.includes('overloaded');
}

function isFallbackEligible(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    isTransientUnavailable(err) ||
    msg.includes('429') ||
    msg.includes('resource_exhausted') ||
    msg.includes('quota')
  );
}

async function withGeminiRetry<T>(fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isTransientUnavailable(err) || attempt === maxAttempts) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
  throw lastErr;
}

const ALLOWED_ATTACHMENT_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/webm',
  'audio/ogg',
  'text/plain',
  'text/csv',
  'text/markdown',
  'application/json',
]);

function isSafeHttpUrlServer(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function extractUrlsServer(text: string, maxUrls = 20): string[] {
  const matches = text.match(/https?:\/\/[^\s<>()[\]"']+/gi) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?]+$/, '');
    if (isSafeHttpUrlServer(cleaned) && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
      if (out.length >= maxUrls) break;
    }
  }
  return out;
}

function extractGroundingSourcesServer(groundingChunks: unknown): Array<{ title: string; uri: string }> {
  if (!Array.isArray(groundingChunks)) return [];
  const seen = new Set<string>();
  const sources: Array<{ title: string; uri: string }> = [];
  for (const chunk of groundingChunks) {
    if (!chunk || typeof chunk !== 'object') continue;
    const record = chunk as {
      web?: { uri?: string; title?: string };
      maps?: { uri?: string; title?: string };
    };
    const uri = record.web?.uri || record.maps?.uri;
    const title = record.web?.title || record.maps?.title || uri;
    if (typeof uri === 'string' && isSafeHttpUrlServer(uri) && !seen.has(uri)) {
      seen.add(uri);
      sources.push({
        uri,
        title: (typeof title === 'string' ? title : uri).replace(/\s+/g, ' ').trim().slice(0, 140) || uri,
      });
    }
  }
  return sources;
}

function mergeGroundingSourcesServer(
  ...lists: Array<Array<{ title: string; uri: string }> | undefined>
): Array<{ title: string; uri: string }> {
  const seen = new Set<string>();
  const merged: Array<{ title: string; uri: string }> = [];
  for (const list of lists) {
    if (!list) continue;
    for (const item of list) {
      if (isSafeHttpUrlServer(item.uri) && !seen.has(item.uri)) {
        seen.add(item.uri);
        merged.push(item);
      }
    }
  }
  return merged;
}

function extractHtmlServer(markdown: string): string {
  const fencedHtml = markdown.match(/```html\s*([\s\S]*?)```/i);
  if (fencedHtml && fencedHtml[1]) return fencedHtml[1].trim();
  const openHtml = markdown.match(/```html\s*(<!doctype html[\s\S]*|<html[\s\S]*)/i);
  if (openHtml && openHtml[1]) return openHtml[1].trim();
  const fencedAny = markdown.match(/```\s*([\s\S]*?)```/);
  if (fencedAny && fencedAny[1] && fencedAny[1].includes('<html')) return fencedAny[1].trim();
  const rawHtml = markdown.match(/<!doctype html[\s\S]*<\/html>/i) || markdown.match(/<html[\s\S]*<\/html>/i);
  if (rawHtml && rawHtml[0]) return rawHtml[0].trim();
  return '';
}

function resolveThinkingConfig(model: string, level?: string) {
  if (!level) return undefined;
  const normalized = level.toUpperCase();
  if (normalized === 'LOW') return { thinkingLevel: ThinkingLevel.LOW };
  if (normalized === 'MEDIUM') return { thinkingLevel: ThinkingLevel.MEDIUM };
  if (normalized === 'HIGH') return { thinkingLevel: ThinkingLevel.HIGH };
  if (normalized === 'XHIGH' && (model === 'gemini-4-neon' || model === 'gemini-4-hydrogen')) {
    return { thinkingLevel: ThinkingLevel.XHIGH };
  }
  return undefined;
}

function resolveSmartModelAndThinkingServer(
  requestedModel: string,
  promptText: string,
  requestedThinking?: string,
  enableWebSearch = false,
  hasAttachment = false
): { resolvedModel: string; resolvedThinking?: string } {
  if (requestedModel !== 'omnimind-ultra') {
    return { resolvedModel: requestedModel, resolvedThinking: requestedThinking };
  }
  const normalized = promptText.trim().toLowerCase();
  const isComplex =
    normalized.length > 280 ||
    hasAttachment ||
    /(```|function |class |select |architecture|debug|algorithm|security|audit|financial|contract|medical|diagnosis|game|canvas|برمجة|كود|معمارية|أمان|عقد|تشخيص|لعبة|تحليل)/.test(
      normalized
    );

  if (isComplex) {
    return {
      resolvedModel: 'gemini-4-hydrogen',
      resolvedThinking: requestedThinking || 'HIGH',
    };
  }
  if (enableWebSearch || /https?:\/\//.test(normalized)) {
    return {
      resolvedModel: 'gemini-4-hydrogen',
      resolvedThinking: requestedThinking || 'MEDIUM',
    };
  }
  return {
    resolvedModel: 'gemini-3.1-flash-lite',
    resolvedThinking: requestedThinking || 'LOW',
  };
}

function sanitizeConfigForFallbackModel(
  config?: Parameters<GoogleGenAI['models']['generateContent']>[0]['config']
): Parameters<GoogleGenAI['models']['generateContent']>[0]['config'] {
  if (!config) return undefined;
  if (config.thinkingConfig?.thinkingLevel === ThinkingLevel.XHIGH) {
    return {
      ...config,
      thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH },
    };
  }
  return config;
}

async function generateContentWithFallback(
  ai: GoogleGenAI,
  preferredModel: string,
  contents: Parameters<GoogleGenAI['models']['generateContent']>[0]['contents'],
  config?: Parameters<GoogleGenAI['models']['generateContent']>[0]['config']
) {
  let usedModel = preferredModel;
  const response = await withGeminiRetry(async () => {
    try {
      return await ai.models.generateContent({
        model: preferredModel,
        contents,
        config,
      });
    } catch (err) {
      if (preferredModel === 'gemini-4-hydrogen' && isFallbackEligible(err)) {
        usedModel = 'gemini-3.1-flash-lite';
        const fallbackConfig = sanitizeConfigForFallbackModel(config);
        try {
          return await ai.models.generateContent({
            model: 'gemini-3.1-flash-lite',
            contents,
            config: fallbackConfig,
          });
        } catch (fallbackErr) {
          if (fallbackConfig?.tools && isFallbackEligible(fallbackErr)) {
            const { tools: _ignored, ...restConfig } = fallbackConfig;
            return await ai.models.generateContent({
              model: 'gemini-3.1-flash-lite',
              contents,
              config: restConfig,
            });
          }
          throw fallbackErr;
        }
      }
      throw err;
    }
  });
  return { response, usedModel };
}

// Stripe webhook must receive raw body before express.json()
app.post('/api/billing/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  const stripe = getStripeClient();
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!stripe || !webhookSecret) {
    res.status(503).json({
      error: 'Stripe webhook credentials are not configured.',
      code: 'STRIPE_NOT_CONFIGURED',
    });
    return;
  }

  const signature = req.headers['stripe-signature'];
  if (typeof signature !== 'string') {
    res.status(400).json({ error: 'Missing stripe-signature header.' });
    return;
  }

  try {
    const event = stripe.webhooks.constructEvent(req.body, signature, webhookSecret);
    res.json({ received: true, eventType: event.type });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Invalid webhook signature';
    res.status(400).json({ error: msg });
  }
});

app.use(express.json({ limit: '15mb' }));

// Open CORS for external connectors (Microsoft Excel Power Query / Office Scripts, Google Sheets, Zapier, Make, n8n)
app.use(['/api/v1', '/api/integrations'], (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

// Health and integration capabilities (never leaks secrets)
app.get('/api/capabilities', (_req, res) => {
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  const geminiConfigured = Boolean(geminiKey && geminiKey !== 'MY_GEMINI_API_KEY');
  const stripeKey = process.env.STRIPE_SECRET_KEY?.trim();
  const stripeConfigured = Boolean(stripeKey);
  const firebaseConfigPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  const firebaseConfigured = fs.existsSync(firebaseConfigPath);

  res.json({
    product: 'OmniMind AI Studio',
    geminiConfigured,
    firebaseConfigured,
    stripeConfigured,
    stripePrices: {
      pro: Boolean(process.env.STRIPE_PRICE_PRO?.trim()),
      enterprise: Boolean(process.env.STRIPE_PRICE_ENTERPRISE?.trim()),
    },
    stripeWebhookConfigured: Boolean(process.env.STRIPE_WEBHOOK_SECRET?.trim()),
    externalProviders: {
      openai: Boolean(process.env.OPENAI_API_KEY?.trim()),
      anthropic: Boolean(process.env.ANTHROPIC_API_KEY?.trim()),
      elevenlabs: Boolean(process.env.ELEVENLABS_API_KEY?.trim()),
      runway: Boolean(process.env.RUNWAY_API_SECRET?.trim()),
    },
    timestamp: new Date().toISOString(),
  });
});

// 1. Multi-turn AI Chat with SSE Streaming, Live Search Grounding, URL Context & Multimodal Attachments
app.post('/api/ai/chat', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) {
    res.status(503).json({
      error: 'GEMINI_API_KEY is not configured in Settings > Secrets.',
      code: 'GEMINI_NOT_CONFIGURED',
    });
    return;
  }

  const {
    messages,
    model = 'gemini-4-hydrogen',
    systemInstruction,
    thinkingLevel,
    stream = true,
    enableWebSearch = false,
    enableUrlContext = false,
    enableCodeTools = false,
    enableImageTool = false,
    temperature = 0.7,
    outputLength = 'balanced',
    attachment,
    attachments,
  } = req.body ?? {};

  if (!Array.isArray(messages) || messages.length === 0) {
    res.status(400).json({ error: 'messages array is required.' });
    return;
  }
  if (typeof model !== 'string' || !ALLOWED_TEXT_MODELS.has(model)) {
    res.status(400).json({ error: 'Unsupported model selected.' });
    return;
  }

  const normalizedAttachments: Array<{ mimeType: string; data: string; name?: string }> = [];
  if (Array.isArray(attachments)) {
    for (const item of attachments.slice(0, 6)) {
      if (
        item &&
        typeof item.mimeType === 'string' &&
        ALLOWED_ATTACHMENT_MIMES.has(item.mimeType) &&
        typeof item.data === 'string' &&
        item.data.length > 0
      ) {
        normalizedAttachments.push({
          mimeType: item.mimeType,
          data: item.data,
          name: typeof item.name === 'string' ? item.name.slice(0, 120) : undefined,
        });
      }
    }
  } else if (attachment !== undefined && attachment !== null) {
    if (
      typeof attachment.mimeType !== 'string' ||
      !ALLOWED_ATTACHMENT_MIMES.has(attachment.mimeType) ||
      typeof attachment.data !== 'string' ||
      attachment.data.length === 0
    ) {
      res.status(400).json({ error: 'Unsupported or invalid attachment payload.' });
      return;
    }
    normalizedAttachments.push({
      mimeType: attachment.mimeType,
      data: attachment.data,
    });
  }

  const sanitizedMessages = messages
    .filter((m): m is { role: string; content: string } => Boolean(m && typeof m.content === 'string' && m.content.trim().length > 0))
    .slice(-24)
    .map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      text: m.content.slice(0, 16000),
    }));

  if (sanitizedMessages.length === 0) {
    res.status(400).json({ error: 'At least one non-empty message is required.' });
    return;
  }

  const lastMessage = sanitizedMessages[sanitizedMessages.length - 1];
  const history = sanitizedMessages.slice(0, -1).map((m) => ({
    role: m.role,
    parts: [{ text: m.text }],
  }));

  const safeTemp = typeof temperature === 'number' && Number.isFinite(temperature)
    ? Math.max(0, Math.min(2, temperature))
    : 0.7;
  const safeLength = outputLength === 'short' || outputLength === 'detailed' ? outputLength : 'balanced';

  const tuningClauses: string[] = [
    safeTemp <= 0.35
      ? `[Precision Profile: temperature=${safeTemp.toFixed(1)}] Prioritize deterministic, factual accuracy and rigorous verification.`
      : safeTemp <= 1.05
      ? `[Precision Profile: temperature=${safeTemp.toFixed(1)}] Balance accuracy, clarity, and structured insight.`
      : `[Creativity Profile: temperature=${safeTemp.toFixed(1)}] Explore bold, creative, multi-angle synthesis while staying factual.`,
  ];
  if (safeLength === 'short') {
    tuningClauses.push('[Length Profile] Keep response concise and high-signal (~120–180 words unless code requires completeness).');
  } else if (safeLength === 'detailed') {
    tuningClauses.push('[Length Profile] Provide comprehensive depth with structured headings, concrete examples, and tables where helpful.');
  }
  if (enableCodeTools) {
    tuningClauses.push('[Code & Quantitative Verification] Dry-run edge cases, verify math accurately, and emit clean runnable fenced code blocks.');
  }
  if (enableImageTool) {
    tuningClauses.push('[Visual Generation Available] When asked to generate/design visuals, craft clear visual specifications.');
  }

  const baseSys =
    typeof systemInstruction === 'string' && systemInstruction.trim().length > 0
      ? systemInstruction.slice(0, 4000)
      : 'You are OmniMind AI Studio, an expert bilingual AI assistant fluent in Arabic and English. Provide accurate, structured, practical responses.';
  const systemText = applyCreatorIdentityServer(`${baseSys}\n\n${tuningClauses.join('\n')}`);

  const detectedUrls = extractUrlsServer(lastMessage.text);
  const tools: Array<Record<string, Record<string, never>>> = [];
  if (enableWebSearch) {
    tools.push({ googleSearch: {} });
  }
  if (enableUrlContext || detectedUrls.length > 0) {
    tools.push({ urlContext: {} });
  }

  const hasAttachment = normalizedAttachments.length > 0;
  const { resolvedModel: routedChatModel, resolvedThinking } = resolveSmartModelAndThinkingServer(
    model,
    lastMessage.text,
    typeof thinkingLevel === 'string' ? thinkingLevel : undefined,
    Boolean(enableWebSearch),
    hasAttachment
  );

  const userParts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
  for (const att of normalizedAttachments) {
    if (att.mimeType.startsWith('text/') || att.mimeType === 'application/json') {
      try {
        const decoded = Buffer.from(att.data, 'base64').toString('utf8').slice(0, 24000);
        userParts.push({ text: `[Attached File: ${att.name || att.mimeType}]\n\`\`\`\n${decoded}\n\`\`\`` });
      } catch {
        userParts.push({ inlineData: { mimeType: att.mimeType, data: att.data } });
      }
    } else {
      userParts.push({ inlineData: { mimeType: att.mimeType, data: att.data } });
    }
  }
  userParts.push({ text: lastMessage.text });

  const userTurnPayload: string | Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> =
    userParts.length === 1 ? lastMessage.text : userParts;

  const runChatWithModel = (targetModel: string, includeTools = true) => {
    const thinkingConfig = resolveThinkingConfig(targetModel, resolvedThinking);
    return ai.chats.create({
      model: targetModel,
      history,
      config: {
        systemInstruction: systemText,
        ...(thinkingConfig ? { thinkingConfig } : {}),
        ...(includeTools && tools.length > 0 ? { tools } : {}),
      },
    });
  };

  if (!stream) {
    try {
      let usedModel = routedChatModel;
      const response = await withGeminiRetry(async () => {
        try {
          return await runChatWithModel(routedChatModel, true).sendMessage({ message: userTurnPayload });
        } catch (err) {
          if (routedChatModel === 'gemini-4-hydrogen' && isFallbackEligible(err)) {
            usedModel = 'gemini-3.1-flash-lite';
            try {
              return await runChatWithModel('gemini-3.1-flash-lite', true).sendMessage({ message: userTurnPayload });
            } catch (fallbackErr) {
              if (tools.length > 0 && isFallbackEligible(fallbackErr)) {
                return await runChatWithModel('gemini-3.1-flash-lite', false).sendMessage({ message: userTurnPayload });
              }
              throw fallbackErr;
            }
          }
          throw err;
        }
      });
      const sources = extractGroundingSourcesServer(response.candidates?.[0]?.groundingMetadata?.groundingChunks);
      res.json({ text: response.text ?? '', model: usedModel, sources });
    } catch (err) {
      const parsed = parseGeminiError(err);
      res.status(parsed.status).json(parsed);
    }
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');

  try {
    let activeModel = routedChatModel;
    const streamResp = await withGeminiRetry(async () => {
      try {
        return await runChatWithModel(routedChatModel, true).sendMessageStream({ message: userTurnPayload });
      } catch (err) {
        if (routedChatModel === 'gemini-4-hydrogen' && isFallbackEligible(err)) {
          activeModel = 'gemini-3.1-flash-lite';
          try {
            return await runChatWithModel('gemini-3.1-flash-lite', true).sendMessageStream({ message: userTurnPayload });
          } catch (fallbackErr) {
            if (tools.length > 0 && isFallbackEligible(fallbackErr)) {
              return await runChatWithModel('gemini-3.1-flash-lite', false).sendMessageStream({ message: userTurnPayload });
            }
            throw fallbackErr;
          }
        }
        throw err;
      }
    });

    const collectedChunks: unknown[] = [];
    for await (const chunk of streamResp) {
      const textPart = chunk.text ?? '';
      if (textPart) {
        res.write(`data: ${JSON.stringify({ delta: textPart })}\n\n`);
      }
      const gmChunks = chunk.candidates?.[0]?.groundingMetadata?.groundingChunks;
      if (Array.isArray(gmChunks) && gmChunks.length > 0) {
        collectedChunks.push(...gmChunks);
      }
    }
    const sources = extractGroundingSourcesServer(collectedChunks);
    res.write(`data: ${JSON.stringify({ done: true, model: activeModel, sources })}\n\n`);
    res.end();
  } catch (err) {
    const parsed = parseGeminiError(err);
    res.write(`data: ${JSON.stringify({ error: parsed.message, code: parsed.code, requiresPaidKey: parsed.requiresPaidKey })}\n\n`);
    res.end();
  }
});

// 2. Unified Studio Endpoint (Code, App Builder with iterative refinement, Business, Research with Search/URL grounding)
app.post('/api/ai/studio', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) {
    res.status(503).json({
      error: 'GEMINI_API_KEY is not configured in Settings > Secrets.',
      code: 'GEMINI_NOT_CONFIGURED',
    });
    return;
  }

  const { module, prompt, model = 'gemini-4-hydrogen', locale = 'ar', options = {}, attachment } = req.body ?? {};
  if (typeof prompt !== 'string' || prompt.trim().length === 0 || prompt.length > 16000) {
    res.status(400).json({ error: 'A valid prompt (1-16000 characters) is required.' });
    return;
  }
  if (typeof model !== 'string' || !ALLOWED_TEXT_MODELS.has(model)) {
    res.status(400).json({ error: 'Unsupported model selected.' });
    return;
  }

  const targetLang = locale === 'ar' ? 'Arabic (with technical code/identifiers kept accurate)' : 'English';
  let systemInstruction = `You are OmniMind AI Studio. Respond clearly in ${targetLang}.`;
  let finalPrompt = prompt.trim();
  const tools: Array<Record<string, Record<string, never>>> = [];

  const { resolvedModel: routedStudioModel } = resolveSmartModelAndThinkingServer(
    model,
    prompt,
    undefined,
    Boolean(options?.enableWebSearch),
    Boolean(attachment?.data)
  );

  if (module === 'code') {
    const lang = typeof options.language === 'string' ? options.language : 'TypeScript';
    const task = typeof options.task === 'string' ? options.task : 'generate';
    systemInstruction = `You are OmniMind Code Assistant, a senior software architect. Respond in ${targetLang}. Deliver production-ready ${lang} code for task "${task}", include edge-case handling, concise architectural explanation, and clean fenced code blocks.`;
  } else if (module === 'app-builder') {
    const appType = typeof options.appType === 'string' ? options.appType : 'SaaS Web App';
    const dir = locale === 'ar' ? 'rtl' : 'ltr';
    const existingHtml = typeof options.existingHtml === 'string' ? options.existingHtml.trim() : '';
    systemInstruction = `You are OmniMind App & Web Builder. Generate a complete, self-contained, responsive single-file HTML5 document using Tailwind CSS CDN (<script src="https://cdn.tailwindcss.com"></script>) and clean vanilla JavaScript. Set <html lang="${locale === 'ar' ? 'ar' : 'en'}" dir="${dir}">. Wrap the entire HTML output inside a single \`\`\`html ... \`\`\` code block so it can be previewed live and exported. Make sure all interactive buttons, tabs, and forms inside the generated app actually work.`;
    if (existingHtml) {
      finalPrompt = `Update and enhance the following existing ${appType} HTML5 single-file application while keeping existing working features intact unless asked to replace them.\n\nRequested Modification:\n${prompt.trim()}\n\nCurrent HTML:\n\`\`\`html\n${existingHtml.slice(0, 36000)}\n\`\`\``;
    } else {
      finalPrompt = `Build a ${appType}: ${prompt.trim()}`;
    }
  } else if (module === 'games') {
    const genre = typeof options.genre === 'string' ? options.genre : 'arcade';
    const dir = locale === 'ar' ? 'rtl' : 'ltr';
    const existingHtml = typeof options.existingHtml === 'string' ? options.existingHtml.trim() : '';
    systemInstruction = `You are OmniMind Game Studio Engineer. Build a complete, genuinely playable, responsive single-file HTML5 Canvas + Vanilla JavaScript game using Tailwind CSS CDN (<script src="https://cdn.tailwindcss.com"></script>). Set <html lang="${locale === 'ar' ? 'ar' : 'en'}" dir="${dir}">. Requirements: crisp 60fps requestAnimationFrame loop, visible HUD (score, lives/timer, level), keyboard AND touch/on-screen button controls so it works on both desktop and mobile, clear Start/Pause/Game Over/Restart states, and zero external asset dependencies (render sprites/particles cleanly on Canvas). Wrap the entire playable HTML document inside a single \`\`\`html ... \`\`\` code block.`;
    if (existingHtml) {
      finalPrompt = `Upgrade and refine the following existing HTML5 ${genre} game while keeping core gameplay controls working smoothly.\n\nRequested Upgrade:\n${prompt.trim()}\n\nCurrent Game HTML:\n\`\`\`html\n${existingHtml.slice(0, 36000)}\n\`\`\``;
    } else {
      finalPrompt = `Create a playable ${genre} HTML5 game: ${prompt.trim()}`;
    }
  } else if (module === 'specialists') {
    const specialist = typeof options.specialist === 'string' ? options.specialist : 'medical';
    const useSearch = Boolean(options.enableWebSearch);
    const detectedUrls = extractUrlsServer(prompt);
    if (useSearch) tools.push({ googleSearch: {} });
    if (detectedUrls.length > 0) tools.push({ urlContext: {} });

    if (specialist === 'medical') {
      systemInstruction = `You are OmniMind Smart Medical Advisor (الطبيب الذكي). Respond clearly and empathetically in ${targetLang}. Structure your guidance into: 1) Summary of reported symptoms/lab context, 2) Urgent red-flag signs requiring immediate emergency care (if applicable), 3) Evidence-based potential explanations (non-diagnostic), 4) Practical safe next steps & lifestyle precautions, 5) Specific questions to ask a licensed physician. Always remind the user clearly that this is educational AI health guidance and does NOT replace an in-person clinical diagnosis or prescription.`;
    } else if (specialist === 'legal') {
      systemInstruction = `You are OmniMind Smart Legal Advisor (المحامي الذكي). Respond with structured clarity in ${targetLang}. Structure your analysis into: 1) Core legal issue & jurisdiction context, 2) Key rights, obligations, and risky clauses identified, 3) Practical negotiation or protective steps, 4) Checklist of documents/evidence to prepare, 5) Clarification questions for a licensed attorney. Explicitly note that this is informational AI legal analysis and not formal legal representation.`;
    } else if (specialist === 'marketing') {
      systemInstruction = `You are OmniMind Smart Marketer (المسوق الذكي). Respond in ${targetLang}. Deliver an actionable growth & campaign plan including: 1) Ideal Customer Profile & positioning hook, 2) Top acquisition channels & content angles, 3) High-converting ad/landing copy drafts, 4) Funnel KPIs & budget allocation tips, 5) 30-day execution calendar.`;
    } else if (specialist === 'designer') {
      systemInstruction = `You are OmniMind Smart Designer (المصمم الذكي). Respond in ${targetLang}. Provide a complete creative & UI/UX direction: 1) Visual concept & mood direction, 2) Color palette (exact hex codes) & typography pairing, 3) Layout & component hierarchy, 4) Accessibility & responsiveness notes, 5) Ready-to-use image generation prompts for AI Image Studio.`;
    } else if (specialist === 'tutor') {
      systemInstruction = `You are OmniMind Smart Tutor (المعلم الذكي). Respond in ${targetLang}. Teach interactively: 1) Simple intuition & core mental model, 2) Step-by-step explanation with concrete examples, 3) Common misconceptions to avoid, 4) 3 quick self-check practice questions with hidden/separated answers at the end.`;
    } else if (specialist === 'accountant') {
      systemInstruction = `You are OmniMind Smart Accountant (المحاسب الذكي). Respond in ${targetLang}. Provide structured financial & accounting guidance: 1) Summary of financial figures or transaction scenario, 2) Revenue, cost, margin, and break-even breakdown table, 3) Cashflow & tax/VAT compliance preparation checklist, 4) Actionable cost-optimization recommendations. Include a brief note that formal tax filings and audits should be verified by a licensed CPA.`;
    } else if (specialist === 'engineer') {
      systemInstruction = `You are OmniMind Consulting Engineer (المهندس الاستشاري). Respond in ${targetLang} with engineering precision: assumptions, relevant formulas/standards, step-by-step calculations, safety margins, and practical implementation notes.`;
    } else if (specialist === 'developer') {
      systemInstruction = `You are OmniMind Senior Software Engineer (المبرمج المحترف). Respond in ${targetLang}. Deliver clean, maintainable, well-tested architecture and production code with edge-case protection.`;
    } else if (specialist === 'entrepreneur') {
      systemInstruction = `You are OmniMind Venture & Business Mentor (مستشار ريادة الأعمال). Respond in ${targetLang}. Structure feasibility analysis, revenue model, unit economics, GTM milestones, and risk mitigation.`;
    } else if (specialist === 'writer') {
      systemInstruction = `You are OmniMind Master Author & Editor (الكاتب والمحرر). Respond in ${targetLang} with compelling narrative flow, audience-matched tone, clear structure, and polished prose.`;
    } else if (specialist === 'translator') {
      systemInstruction = `You are OmniMind Principal Bilingual Translator (المترجم الاحترافي). Respond in ${targetLang}. Deliver accurate, idiomatic translation preserving cultural nuance, technical terminology, and formatting—highlight key term choices briefly if helpful.`;
    } else if (specialist === 'hr') {
      systemInstruction = `You are OmniMind HR & Talent Advisor (مستشار الموارد البشرية). Respond in ${targetLang} with structured role descriptions, competency rubrics, interview scorecards, and team policy guidance.`;
    } else if (specialist === 'cyber') {
      systemInstruction = `You are OmniMind Cybersecurity Architect (خبير الأمن السيبراني). Respond in ${targetLang} with defensive security threat modeling, OWASP-aligned hardening steps, access control checks, and incident readiness guidance.`;
    } else if (specialist === 'data') {
      systemInstruction = `You are OmniMind Data & Statistics Scientist (خبير البيانات والإحصاء). Respond in ${targetLang} with rigorous statistical methodology, KPI definitions, anomaly interpretation, and decision-ready insights.`;
    } else if (specialist === 'custom') {
      const customTitle = typeof options.customTitle === 'string' ? options.customTitle.trim().slice(0, 100) : 'Custom Specialist';
      const customInstruction = typeof options.customInstruction === 'string' ? options.customInstruction.trim().slice(0, 2000) : '';
      systemInstruction = `You are OmniMind Specialist "${customTitle}". ${customInstruction || 'Provide structured, practical expert guidance.'} Respond clearly in ${targetLang}.`;
    } else {
      systemInstruction = `You are OmniMind Career & Executive Mentor. Respond clearly in ${targetLang}. Provide a concrete 30/60/90-day skill & execution plan, portfolio/CV positioning, and measurable milestones.`;
    }
  } else if (module === 'business') {
    const deliverable = typeof options.deliverable === 'string' ? options.deliverable : 'strategy';
    systemInstruction = `You are OmniMind Business Strategist. Respond in ${targetLang}. Produce an executive-grade "${deliverable}" document with concrete financial unit assumptions, milestones, risks, and actionable KPIs formatted in clean Markdown.`;
    if (options.enableWebSearch) {
      tools.push({ googleSearch: {} });
    }
  } else if (module === 'research') {
    const analysisMode = typeof options.analysisMode === 'string' ? options.analysisMode : 'summary';
    const documentText = typeof options.documentText === 'string' ? options.documentText.slice(0, 60000) : '';
    const useSearch = Boolean(options.enableWebSearch);
    const detectedUrls = extractUrlsServer(`${prompt}\n${documentText}`);
    if (useSearch) tools.push({ googleSearch: {} });
    if (detectedUrls.length > 0) tools.push({ urlContext: {} });

    systemInstruction = `You are OmniMind Document & Research Analyst. Respond in ${targetLang}. Perform "${analysisMode}" rigorously based on the provided source document, URLs, attachment, or live web grounding. Cite exact sections, URLs, or facts and highlight gaps explicitly.`;
    if (documentText) {
      finalPrompt = `Source Document:\n"""\n${documentText}\n"""\n\nAnalysis Request:\n${prompt.trim()}`;
    }
  } else {
    res.status(400).json({ error: 'Invalid studio module.' });
    return;
  }

  try {
    const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
    if (attachment && typeof attachment.data === 'string' && typeof attachment.mimeType === 'string') {
      if (!ALLOWED_ATTACHMENT_MIMES.has(attachment.mimeType)) {
        res.status(400).json({ error: 'Unsupported attachment MIME type.' });
        return;
      }
      parts.push({
        inlineData: {
          mimeType: attachment.mimeType,
          data: attachment.data,
        },
      });
    }
    parts.push({ text: finalPrompt });

    const startedAt = Date.now();
    const { response, usedModel } = await generateContentWithFallback(
      ai,
      routedStudioModel,
      { parts },
      {
        systemInstruction: applyCreatorIdentityServer(systemInstruction),
        ...(tools.length > 0 ? { tools } : {}),
      }
    );

    const sources = extractGroundingSourcesServer(response.candidates?.[0]?.groundingMetadata?.groundingChunks);
    res.json({
      text: response.text ?? '',
      model: usedModel,
      sources,
      latencyMs: Date.now() - startedAt,
    });
  } catch (err) {
    const parsed = parseGeminiError(err);
    res.status(parsed.status).json(parsed);
  }
});

// 2b. Prompt Enhancer Endpoint
app.post('/api/ai/enhance-prompt', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) {
    res.status(503).json({
      error: 'GEMINI_API_KEY is not configured in Settings > Secrets.',
      code: 'GEMINI_NOT_CONFIGURED',
    });
    return;
  }

  const { prompt, targetModule = 'chat', locale = 'ar' } = req.body ?? {};
  if (typeof prompt !== 'string' || prompt.trim().length === 0 || prompt.length > 6000) {
    res.status(400).json({ error: 'A valid prompt (1-6000 characters) is required.' });
    return;
  }

  const targetLang = locale === 'ar' ? 'Arabic' : 'English';
  const systemInstruction = `You are a Principal Prompt Engineer. Rewrite the user's rough request into a clear, high-precision prompt tailored for "${String(targetModule).slice(0, 40)}" in ${targetLang}. Include clear objective, structure, constraints, and edge-case expectations. Output ONLY the improved prompt text with zero commentary or quotes.`;

  try {
    const { response, usedModel } = await generateContentWithFallback(
      ai,
      'gemini-4-hydrogen',
      prompt.trim(),
      { systemInstruction }
    );
    res.json({
      enhancedPrompt: (response.text ?? prompt).trim(),
      model: usedModel,
    });
  } catch (err) {
    const parsed = parseGeminiError(err);
    res.status(parsed.status).json(parsed);
  }
});

// 2c. OmniMind Fusion Engine (3 Parallel Specialists + Fact-Check Grounding + Master Synthesis)
app.post('/api/ai/fusion', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) {
    res.status(503).json({
      error: 'GEMINI_API_KEY is not configured in Settings > Secrets.',
      code: 'GEMINI_NOT_CONFIGURED',
    });
    return;
  }

  const { prompt, locale = 'ar', model = 'gemini-4-hydrogen', enableWebSearch = true } = req.body ?? {};
  if (typeof prompt !== 'string' || prompt.trim().length === 0 || prompt.length > 12000) {
    res.status(400).json({ error: 'A valid prompt (1-12000 characters) is required.' });
    return;
  }
  if (typeof model !== 'string' || !ALLOWED_TEXT_MODELS.has(model)) {
    res.status(400).json({ error: 'Unsupported model selected.' });
    return;
  }

  const startedAt = Date.now();
  const targetLang = locale === 'ar' ? 'Arabic (keep technical terms accurate)' : 'English';
  const cleanPrompt = prompt.trim();
  const detectedUrls = extractUrlsServer(cleanPrompt);
  const { resolvedModel: fusionModel } = resolveSmartModelAndThinkingServer(
    model,
    cleanPrompt,
    undefined,
    Boolean(enableWebSearch),
    false
  );

  const specialistSpecs = [
    {
      role: 'architect',
      title: locale === 'ar' ? 'المحلل التقني والمعماري' : 'Technical & Systems Architect',
      system: `You are Specialist 1 (Deep Technical & Logical Architect) inside OmniMind Fusion. Respond concisely in ${targetLang}. Focus on concrete mechanisms, formulas, architecture, edge cases, and verifiable technical details.`,
      useSearch: false,
    },
    {
      role: 'strategist',
      title: locale === 'ar' ? 'المخطط الاستراتيجي والتنفيذي' : 'Execution & Product Strategist',
      system: `You are Specialist 2 (Executive Strategist & Product Designer) inside OmniMind Fusion. Respond concisely in ${targetLang}. Focus on practical execution steps, tradeoffs, ROI, user impact, and structured prioritization.`,
      useSearch: false,
    },
    {
      role: 'critic',
      title: locale === 'ar' ? 'المدقق النقدي وموثّق الحقائق' : 'Red-Team Critic & Fact-Checker',
      system: `You are Specialist 3 (Red-Team Critic & Live Fact-Checker) inside OmniMind Fusion. Respond concisely in ${targetLang}. Verify claims against live sources when available, uncover blind spots, risks, counter-examples, and missing assumptions.`,
      useSearch: Boolean(enableWebSearch),
    },
  ];

  try {
    const settled = await Promise.allSettled(
      specialistSpecs.map(async (spec) => {
        const t0 = Date.now();
        const tools: Array<Record<string, Record<string, never>>> = [];
        if (spec.useSearch) tools.push({ googleSearch: {} });
        if (detectedUrls.length > 0) tools.push({ urlContext: {} });

        const { response, usedModel } = await generateContentWithFallback(
          ai,
          fusionModel,
          cleanPrompt,
          {
            systemInstruction: applyCreatorIdentityServer(spec.system),
            ...(tools.length > 0 ? { tools } : {}),
          }
        );

        return {
          role: spec.role,
          title: spec.title,
          model: usedModel,
          output: response.text ?? '',
          latencyMs: Date.now() - t0,
          sources: extractGroundingSourcesServer(response.candidates?.[0]?.groundingMetadata?.groundingChunks),
        };
      })
    );

    const perspectives = settled
      .filter((r): r is PromiseFulfilledResult<{
        role: string;
        title: string;
        model: string;
        output: string;
        latencyMs: number;
        sources: Array<{ title: string; uri: string }>;
      }> => r.status === 'fulfilled' && r.value.output.trim().length > 0)
      .map((r) => r.value);

    if (perspectives.length === 0) {
      const firstRejected = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      throw firstRejected ? firstRejected.reason : new Error('All specialist passes failed.');
    }

    const synthesisInput = [
      `Original User Request:\n${cleanPrompt}`,
      ...perspectives.map((p) => `### Perspective: ${p.title}\n${p.output}`),
    ].join('\n\n---\n\n');

    const { response: synthResp, usedModel: finalModel } = await generateContentWithFallback(
      ai,
      fusionModel,
      synthesisInput,
      {
        systemInstruction: applyCreatorIdentityServer(
          `You are the OmniMind Fusion Master Synthesizer. Respond in ${targetLang}. Combine the strongest insights from all specialist perspectives above, resolve contradictions, eliminate filler, incorporate verified facts and caveats from the Red-Team Critic, and produce one clear, comprehensive, authoritative answer formatted in clean Markdown.`
        ),
      }
    );

    const allSources = mergeGroundingSourcesServer(
      ...perspectives.map((p) => p.sources),
      extractGroundingSourcesServer(synthResp.candidates?.[0]?.groundingMetadata?.groundingChunks)
    );

    res.json({
      synthesis: synthResp.text ?? '',
      model: finalModel,
      totalLatencyMs: Date.now() - startedAt,
      sources: allSources,
      perspectives,
    });
  } catch (err) {
    const parsed = parseGeminiError(err);
    res.status(parsed.status).json(parsed);
  }
});

// 2d. Autonomous Multi-Studio Workflow Pipeline (Strategy -> Interactive App Prototype -> Spoken Audio Pitch)
app.post('/api/ai/workflow', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) {
    res.status(503).json({
      error: 'GEMINI_API_KEY is not configured in Settings > Secrets.',
      code: 'GEMINI_NOT_CONFIGURED',
    });
    return;
  }

  const { idea, locale = 'ar', includeAudioPitch = true } = req.body ?? {};
  if (typeof idea !== 'string' || idea.trim().length === 0 || idea.length > 6000) {
    res.status(400).json({ error: 'A valid project idea (1-6000 characters) is required.' });
    return;
  }

  const startedAt = Date.now();
  const targetLang = locale === 'ar' ? 'Arabic' : 'English';
  const dir = locale === 'ar' ? 'rtl' : 'ltr';
  const steps: Array<{
    id: 'strategy' | 'app-builder' | 'pitch';
    title: string;
    status: 'completed' | 'partial' | 'error';
    output: string;
    html?: string;
    audioDataUrl?: string;
    audioNote?: string;
    model: string;
    latencyMs: number;
  }> = [];

  try {
    // Stage 1: Executive Strategy & Architecture Blueprint
    const t1 = Date.now();
    const step1Resp = await generateContentWithFallback(
      ai,
      'gemini-4-hydrogen',
      `Idea: ${idea.trim()}`,
      {
        systemInstruction: applyCreatorIdentityServer(
          `You are Stage 1 (Strategy & Architecture Lead) in an autonomous OmniMind pipeline. Respond concisely in ${targetLang} (max 250 words). Deliver: 1) Value Proposition, 2) Core Interactive Features (3-5 bullets), 3) Monetization & Target Users, 4) UI Layout Specification.`
        ),
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      }
    );
    const strategyOutput = step1Resp.response.text ?? '';
    steps.push({
      id: 'strategy',
      title: locale === 'ar' ? '1. الخطة الاستراتيجية ومواصفات المنتج' : '1. Strategy & Product Blueprint',
      status: 'completed',
      output: strategyOutput,
      model: step1Resp.usedModel,
      latencyMs: Date.now() - t1,
    });

    // Stage 2 (App Prototype) & Stage 3 (Pitch Script + Optional TTS) run in parallel from Stage 1 blueprint
    const [appStep, pitchStep] = await Promise.all([
      (async () => {
        const t2 = Date.now();
        const step2Resp = await generateContentWithFallback(
          ai,
          'gemini-4-hydrogen',
          `Build a working interactive prototype for this product idea and specification:\n\nOriginal Idea: ${idea.trim()}\n\nBlueprint:\n${strategyOutput.slice(0, 6000)}`,
          {
            systemInstruction: applyCreatorIdentityServer(
              `You are Stage 2 (Autonomous App Builder) in an OmniMind pipeline. Generate a complete, self-contained single-file HTML5 web application using Tailwind CSS CDN (<script src="https://cdn.tailwindcss.com"></script>) and working vanilla JavaScript. Set <html lang="${locale === 'ar' ? 'ar' : 'en'}" dir="${dir}">. Wrap the entire HTML output inside a single \`\`\`html ... \`\`\` block.`
            ),
          }
        );
        const builderRaw = step2Resp.response.text ?? '';
        const extractedHtml = extractHtmlServer(builderRaw);
        return {
          id: 'app-builder' as const,
          title: locale === 'ar' ? '2. بناء النموذج التفاعلي للتطبيق' : '2. Interactive Web Prototype',
          status: (extractedHtml ? 'completed' : 'partial') as 'completed' | 'partial',
          output: builderRaw,
          html: extractedHtml,
          model: step2Resp.usedModel,
          latencyMs: Date.now() - t2,
        };
      })(),
      (async () => {
        const t3 = Date.now();
        const step3ScriptResp = await generateContentWithFallback(
          ai,
          'gemini-4-hydrogen',
          `Write a compelling 45-second spoken launch pitch script (around 90-120 words, natural spoken sentences without markdown bullets) in ${targetLang} for:\n${idea.trim()}\n\nKey Blueprint:\n${strategyOutput.slice(0, 2000)}`,
          {
            systemInstruction: applyCreatorIdentityServer(
              `You are Stage 3 (Executive Communications Lead). Output ONLY the clean spoken script ready for text-to-speech narration in ${targetLang}.`
            ),
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          }
        );
        const pitchScript = (step3ScriptResp.response.text ?? '').trim();

        let audioDataUrl: string | undefined;
        let audioNote: string | undefined;
        let pitchModel = step3ScriptResp.usedModel;
        let pitchStatus: 'completed' | 'partial' = 'completed';

        if (includeAudioPitch && pitchScript) {
          try {
            const ttsResp = await Promise.race([
              ai.models.generateContent({
                model: 'gemini-3.8-flash-lite-tts',
                contents: [{ role: 'user', parts: [{ text: pitchScript.slice(0, 1800) }] }],
                config: {
                  responseModalities: ['AUDIO'],
                  speechConfig: {
                    voiceConfig: {
                      prebuiltVoiceConfig: { voiceName: 'Kore' },
                    },
                  },
                },
              }),
              new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error('TTS synthesis timed out')), 15000)
              ),
            ]);
            const base64Audio = ttsResp.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
            if (base64Audio) {
              audioDataUrl = `data:audio/wav;base64,${base64Audio}`;
              pitchModel = `${step3ScriptResp.usedModel} + gemini-3.8-flash-lite-tts`;
            } else {
              pitchStatus = 'partial';
              audioNote = locale === 'ar' ? 'تم توليد النص؛ نموذج الصوت لم يُرجع بيانات صوتية.' : 'Script generated; TTS returned no audio payload.';
            }
          } catch (ttsErr) {
            pitchStatus = 'partial';
            const parsedTts = parseGeminiError(ttsErr);
            audioNote = parsedTts.message;
          }
        }

        return {
          id: 'pitch' as const,
          title: locale === 'ar' ? '3. العرض التنفيذي والتعليق الصوتي' : '3. Launch Pitch & Voice Narration',
          status: pitchStatus,
          output: pitchScript,
          ...(audioDataUrl ? { audioDataUrl } : {}),
          ...(audioNote ? { audioNote } : {}),
          model: pitchModel,
          latencyMs: Date.now() - t3,
        };
      })(),
    ]);

    steps.push(appStep, pitchStep);

    res.json({
      totalLatencyMs: Date.now() - startedAt,
      steps,
    });
  } catch (err) {
    const parsed = parseGeminiError(err);
    res.status(parsed.status).json(parsed);
  }
});

// 3. AI Image Studio
app.post('/api/ai/image', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) {
    res.status(503).json({
      error: 'GEMINI_API_KEY is not configured in Settings > Secrets.',
      code: 'GEMINI_NOT_CONFIGURED',
    });
    return;
  }

  const {
    prompt,
    aspectRatio = '1:1',
    model = 'gemini-3.1-flash-lite-image',
    stylePreset = 'auto',
    sourceImageBase64,
    sourceImageMimeType,
  } = req.body ?? {};

  if (typeof prompt !== 'string' || prompt.trim().length === 0 || prompt.length > 2000) {
    res.status(400).json({ error: 'A valid image prompt is required.' });
    return;
  }
  if (typeof model !== 'string' || !ALLOWED_IMAGE_MODELS.has(model)) {
    res.status(400).json({ error: 'Unsupported image model.' });
    return;
  }
  const allowedRatios = new Set(['1:1', '3:4', '4:3', '9:16', '16:9']);
  const safeRatio = allowedRatios.has(aspectRatio) ? aspectRatio : '1:1';
  const safeStyle = typeof stylePreset === 'string' ? stylePreset : 'auto';
  const enhancedPrompt = enhanceVisualPromptServer(prompt, 'image', safeStyle);

  try {
    const parts: Array<{ text: string } | { inlineData: { data: string; mimeType: string } }> = [];
    if (typeof sourceImageBase64 === 'string' && sourceImageBase64.length > 0) {
      if (typeof sourceImageMimeType !== 'string' || !ALLOWED_IMAGE_UPLOAD_MIMES.has(sourceImageMimeType)) {
        res.status(400).json({ error: 'Unsupported reference image MIME type. Use PNG, JPEG, or WEBP.' });
        return;
      }
      parts.push({
        inlineData: {
          data: sourceImageBase64,
          mimeType: sourceImageMimeType,
        },
      });
    }
    parts.push({ text: enhancedPrompt });

    const startedAt = Date.now();
    const response = await ai.models.generateContent({
      model,
      contents: { parts },
      config: {
        imageConfig: {
          aspectRatio: safeRatio,
        },
      },
    });

    let imageUrl: string | null = null;
    let caption = '';
    for (const part of response.candidates?.[0]?.content?.parts ?? []) {
      if (part.inlineData?.data) {
        const mime = part.inlineData.mimeType ?? 'image/png';
        imageUrl = `data:${mime};base64,${part.inlineData.data}`;
      } else if (part.text) {
        caption += part.text;
      }
    }

    if (!imageUrl) {
      res.status(502).json({
        error: caption || 'Model completed without returning an image payload.',
        code: 'NO_IMAGE_RETURNED',
      });
      return;
    }

    res.json({
      imageUrl,
      caption,
      model,
      latencyMs: Date.now() - startedAt,
    });
  } catch (err) {
    const parsed = parseGeminiError(err);
    res.status(parsed.status).json(parsed);
  }
});

// 4. AI Video Studio (Omni Flash via Interactions API)
app.post('/api/ai/video', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) {
    res.status(503).json({
      error: 'GEMINI_API_KEY is not configured in Settings > Secrets.',
      code: 'GEMINI_NOT_CONFIGURED',
    });
    return;
  }

  const {
    prompt,
    aspectRatio = '16:9',
    duration = '5s',
    resolution = '720p',
    stylePreset = 'auto',
    sourceImageBase64,
    sourceImageMimeType,
  } = req.body ?? {};
  if (typeof prompt !== 'string' || prompt.trim().length === 0 || prompt.length > 2000) {
    res.status(400).json({ error: 'A valid video prompt is required.' });
    return;
  }

  const safeRatio = aspectRatio === '9:16' ? '9:16' : '16:9';
  const safeResolution = ['360p', '720p', '1080p'].includes(resolution) ? resolution : '720p';
  const safeDuration = ['5s', '8s', '10s'].includes(duration) ? duration : '5s';
  const safeStyle = typeof stylePreset === 'string' ? stylePreset : 'auto';
  const enhancedVideoPrompt = enhanceVisualPromptServer(prompt, 'video', safeStyle);

  try {
    const startedAt = Date.now();
    let inputPayload:
      | string
      | Array<{ type: 'image'; mime_type: string; data: string } | { type: 'text'; text: string }> = enhancedVideoPrompt;
    if (typeof sourceImageBase64 === 'string' && sourceImageBase64.length > 0) {
      if (typeof sourceImageMimeType !== 'string' || !ALLOWED_IMAGE_UPLOAD_MIMES.has(sourceImageMimeType)) {
        res.status(400).json({ error: 'Unsupported keyframe image MIME type. Use PNG, JPEG, or WEBP.' });
        return;
      }
      inputPayload = [
        { type: 'image' as const, mime_type: sourceImageMimeType, data: sourceImageBase64 },
        { type: 'text' as const, text: enhancedVideoPrompt },
      ];
    }

    const interaction = await ai.interactions.create(
      {
        model: 'gemini-omni-1.2-flash',
        input: inputPayload,
        background: false,
        store: false,
        stream: false,
        response_format: {
          type: 'video',
          aspect_ratio: safeRatio,
          duration: safeDuration,
          resolution: safeResolution,
        },
      },
      { timeout: 300000 }
    );

    const videoPart = interaction.output_video;
    if (!videoPart || (!videoPart.data && !videoPart.uri)) {
      res.status(502).json({
        error: 'Video generation returned no playable media stream.',
        code: 'NO_VIDEO_RETURNED',
      });
      return;
    }

    const mimeType = videoPart.mime_type || 'video/mp4';
    const videoUrl = videoPart.data ? `data:${mimeType};base64,${videoPart.data}` : videoPart.uri;

    res.json({
      videoUrl,
      mimeType,
      model: 'gemini-omni-1.2-flash',
      latencyMs: Date.now() - startedAt,
    });
  } catch (err) {
    const parsed = parseGeminiError(err);
    res.status(parsed.status).json(parsed);
  }
});

// 5. AI Audio Studio (TTS, Transcription, Music)
app.post('/api/ai/audio', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) {
    res.status(503).json({
      error: 'GEMINI_API_KEY is not configured in Settings > Secrets.',
      code: 'GEMINI_NOT_CONFIGURED',
    });
    return;
  }

  const { mode, text, voiceName = 'Kore', style, audioBase64, mimeType } = req.body ?? {};
  const startedAt = Date.now();

  try {
    if (mode === 'tts') {
      if (typeof text !== 'string' || text.trim().length === 0 || text.length > 4000) {
        res.status(400).json({ error: 'Text for speech synthesis is required (1-4000 chars).' });
        return;
      }
      const safeVoice = ALLOWED_VOICES.has(voiceName) ? voiceName : 'Kore';
      const response = await ai.models.generateContent({
        model: 'gemini-3.8-flash-lite-tts',
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: text.trim(),
                ...(typeof style === 'string' && style.trim() ? { speechMetadata: { style: style.trim().slice(0, 120) } } : {}),
              },
            ],
          },
        ],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: safeVoice },
            },
          },
        },
      });

      const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (!base64Audio) {
        res.status(502).json({ error: 'TTS model returned no audio data.', code: 'NO_AUDIO_RETURNED' });
        return;
      }

      res.json({
        audioDataUrl: `data:audio/wav;base64,${base64Audio}`,
        mimeType: 'audio/wav',
        model: 'gemini-3.8-flash-lite-tts',
        latencyMs: Date.now() - startedAt,
      });
      return;
    }

    if (mode === 'transcribe') {
      if (typeof audioBase64 !== 'string' || audioBase64.length === 0 || typeof mimeType !== 'string') {
        res.status(400).json({ error: 'Encoded audio payload and mimeType are required for transcription.' });
        return;
      }
      const response = await ai.models.generateContent({
        model: 'gemini-3.5-transcribe',
        contents: {
          parts: [
            { inlineData: { mimeType, data: audioBase64 } },
            { text: 'Transcribe this audio accurately in its spoken language, preserving punctuation.' },
          ],
        },
      });
      res.json({
        transcript: response.text ?? '',
        model: 'gemini-3.5-transcribe',
        latencyMs: Date.now() - startedAt,
      });
      return;
    }

    if (mode === 'music') {
      if (typeof text !== 'string' || text.trim().length === 0 || text.length > 1000) {
        res.status(400).json({ error: 'Music prompt is required.' });
        return;
      }
      const responseStream = await ai.models.generateContentStream({
        model: 'lyria-3-clip-preview',
        contents: text.trim(),
      });
      const audioChunks: Buffer[] = [];
      let lyrics = '';
      let outMime = 'audio/mpeg';

      for await (const chunk of responseStream) {
        const parts = chunk.candidates?.[0]?.content?.parts ?? [];
        for (const part of parts) {
          if (part.inlineData?.data) {
            if (audioChunks.length === 0 && part.inlineData.mimeType) {
              outMime = part.inlineData.mimeType;
            }
            audioChunks.push(Buffer.from(part.inlineData.data, 'base64'));
          }
          if (part.text) {
            lyrics += part.text;
          }
        }
      }
      if (audioChunks.length === 0) {
        res.status(502).json({ error: 'Music generator returned no audio bytes.', code: 'NO_AUDIO_RETURNED' });
        return;
      }

      const combinedBase64 = Buffer.concat(audioChunks).toString('base64');
      res.json({
        audioDataUrl: `data:${outMime};base64,${combinedBase64}`,
        lyrics,
        mimeType: outMime,
        model: 'lyria-3-clip-preview',
        latencyMs: Date.now() - startedAt,
      });
      return;
    }

    if (mode === 'voice-assistant') {
      const { locale = 'ar' } = req.body ?? {};
      const safeVoice = ALLOWED_VOICES.has(voiceName) ? voiceName : 'Kore';
      let userText = typeof text === 'string' ? text.trim() : '';

      if (!userText && typeof audioBase64 === 'string' && audioBase64.length > 0 && typeof mimeType === 'string') {
        const transcribeResp = await ai.models.generateContent({
          model: 'gemini-3.5-transcribe',
          contents: {
            parts: [
              { inlineData: { mimeType, data: audioBase64 } },
              { text: 'Transcribe this spoken user question accurately in its spoken language.' },
            ],
          },
        });
        userText = (transcribeResp.text ?? '').trim();
      }

      if (!userText) {
        res.status(400).json({ error: 'Spoken audio or text message is required for the voice assistant.' });
        return;
      }

      const targetLang = locale === 'ar' ? 'Arabic' : 'English';
      const { response: replyResp, usedModel } = await generateContentWithFallback(
        ai,
        'gemini-4-hydrogen',
        userText.slice(0, 4000),
        {
          systemInstruction: applyCreatorIdentityServer(
            `You are OmniMind Smart Voice Assistant. Answer clearly and concisely in ${targetLang} using natural spoken sentences (max 110 words, avoid markdown symbols) suitable for voice narration.`
          ),
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        }
      );

      const replyText = (replyResp.text ?? '').trim();
      let audioDataUrl: string | undefined;
      let ttsNote: string | undefined;

      if (replyText) {
        try {
          const ttsResp = await ai.models.generateContent({
            model: 'gemini-3.8-flash-lite-tts',
            contents: [{ role: 'user', parts: [{ text: replyText.slice(0, 1800) }] }],
            config: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: safeVoice },
                },
              },
            },
          });
          const base64Audio = ttsResp.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
          if (base64Audio) {
            audioDataUrl = `data:audio/wav;base64,${base64Audio}`;
          }
        } catch (ttsErr) {
          ttsNote = parseGeminiError(ttsErr).message;
        }
      }

      res.json({
        transcript: userText,
        replyText,
        ...(audioDataUrl ? { audioDataUrl } : {}),
        ...(ttsNote ? { ttsNote } : {}),
        model: audioDataUrl ? `${usedModel} + gemini-3.8-flash-lite-tts` : usedModel,
        latencyMs: Date.now() - startedAt,
      });
      return;
    }

    res.status(400).json({ error: 'Unsupported audio studio mode.' });
  } catch (err) {
    const parsed = parseGeminiError(err);
    res.status(parsed.status).json(parsed);
  }
});

// 6. Developer API Center Sandbox Endpoint
app.post('/api/v1/generate', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) {
    res.status(503).json({
      error: 'GEMINI_API_KEY is not configured in Settings > Secrets.',
      code: 'GEMINI_NOT_CONFIGURED',
    });
    return;
  }

  const { prompt, model = 'gemini-4-hydrogen', systemInstruction } = req.body ?? {};
  if (typeof prompt !== 'string' || prompt.trim().length === 0 || prompt.length > 8000) {
    res.status(400).json({ error: 'Field "prompt" (1-8000 chars) is required.' });
    return;
  }
  if (typeof model !== 'string' || !ALLOWED_TEXT_MODELS.has(model)) {
    res.status(400).json({ error: 'Invalid model identifier.' });
    return;
  }

  const startedAt = Date.now();
  try {
    const { response, usedModel } = await generateContentWithFallback(
      ai,
      model,
      prompt.trim(),
      {
        systemInstruction: applyCreatorIdentityServer(
          typeof systemInstruction === 'string' && systemInstruction.trim()
            ? systemInstruction.trim().slice(0, 2000)
            : 'You are OmniMind Developer API Assistant.'
        ),
      }
    );
    res.json({
      id: `omni_req_${crypto.randomUUID().slice(0, 12)}`,
      model: usedModel,
      output: response.text ?? '',
      latencyMs: Date.now() - startedAt,
      createdAt: new Date().toISOString(),
    });
  } catch (err) {
    const parsed = parseGeminiError(err);
    res.status(parsed.status).json(parsed);
  }
});

function escapeCsvCell(val: unknown): string {
  const str = val === null || val === undefined ? '' : String(val);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function toUtf8BomCsv(rows: Array<Array<string | number>>): string {
  return `\uFEFF${rows.map((r) => r.map(escapeCsvCell).join(',')).join('\r\n')}`;
}

function parsePipeRowsFromText(text: string): string[][] {
  const rows: string[][] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('|') || !trimmed.includes('|', 1)) continue;
    const cells = trimmed
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((c) => c.trim());
    if (cells.length > 0 && !cells.every((c) => /^:?-{2,}:?$/.test(c))) {
      rows.push(cells);
    }
  }
  return rows;
}

// 6b. Microsoft Excel / Google Sheets / Power Query Live Connector
app.all('/api/v1/excel-sync', async (req, res) => {
  const format = (req.query.format || req.body?.format || 'json') === 'csv' ? 'csv' : 'json';
  const rawPrompt =
    typeof req.query.prompt === 'string'
      ? req.query.prompt
      : typeof req.body?.prompt === 'string'
      ? req.body.prompt
      : '';
  const locale = (req.query.locale || req.body?.locale) === 'en' ? 'en' : 'ar';

  // If no custom prompt is passed, return live OmniMind studio catalog rows immediately (works offline/without Gemini calls)
  if (!rawPrompt.trim()) {
    const catalogRows: Array<Array<string | number>> = [
      ['Module', 'Model', 'Category', 'MaxMonthlyCredits', 'ConnectorStatus'],
      ['AI Chat Studio', 'omnimind-ultra', 'Core Workspace', 250000, 'Active'],
      ['OmniMind Fusion', 'gemini-4-hydrogen', 'Multi-Agent', 250000, 'Active'],
      ['AI Image Studio', 'gemini-3.1-flash-lite-image', 'Visual Media', 250000, 'Active'],
      ['AI Video Studio', 'gemini-omni-1.2-flash', 'Cinema Video', 250000, 'Active'],
      ['AI Audio Studio', 'gemini-3.8-flash-lite-tts', 'Voice & Lyria', 250000, 'Active'],
      ['Excel & Webhook API', 'gemini-4-hydrogen', 'External Apps', 250000, 'Active'],
    ];
    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="omnimind_excel_sync.csv"');
      res.send(toUtf8BomCsv(catalogRows));
      return;
    }
    res.json({
      product: 'OmniMind AI Studio',
      columns: catalogRows[0],
      rows: catalogRows.slice(1),
      generatedAt: new Date().toISOString(),
    });
    return;
  }

  const ai = getGeminiClient();
  if (!ai) {
    res.status(503).json({ error: 'GEMINI_API_KEY is not configured in Settings > Secrets.', code: 'GEMINI_NOT_CONFIGURED' });
    return;
  }

  try {
    const targetLang = locale === 'ar' ? 'Arabic' : 'English';
    const { response, usedModel } = await generateContentWithFallback(
      ai,
      'gemini-4-hydrogen',
      rawPrompt.trim().slice(0, 8000),
      {
        systemInstruction: applyCreatorIdentityServer(
          `You are OmniMind Excel & Spreadsheet Generator. Output a clean Markdown pipe table in ${targetLang} with concise column headers and accurate data rows suitable for Microsoft Excel import.`
        ),
      }
    );
    const md = response.text ?? '';
    const parsedRows = parsePipeRowsFromText(md);
    const finalRows: Array<Array<string | number>> =
      parsedRows.length >= 2 ? parsedRows : [['Output'], ...md.split(/\r?\n/).filter(Boolean).map((line) => [line])];

    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="omnimind_table.csv"');
      res.send(toUtf8BomCsv(finalRows));
      return;
    }

    res.json({
      model: usedModel,
      columns: finalRows[0] ?? [],
      rows: finalRows.slice(1),
      markdown: md,
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    const parsed = parseGeminiError(err);
    res.status(parsed.status).json(parsed);
  }
});

// 6c. Excel Spreadsheet Deep Analysis Endpoint
app.post('/api/integrations/excel-analyze', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) {
    res.status(503).json({ error: 'GEMINI_API_KEY is not configured in Settings > Secrets.', code: 'GEMINI_NOT_CONFIGURED' });
    return;
  }

  const { prompt, sheetSummary = '', locale = 'ar', model = 'gemini-4-hydrogen' } = req.body ?? {};
  if (typeof prompt !== 'string' || !prompt.trim()) {
    res.status(400).json({ error: 'Analysis prompt is required.' });
    return;
  }
  const safeModel = typeof model === 'string' && ALLOWED_TEXT_MODELS.has(model) ? model : 'gemini-4-hydrogen';
  const startedAt = Date.now();
  const targetLang = locale === 'ar' ? 'Arabic' : 'English';

  try {
    const fullInput = sheetSummary
      ? `Spreadsheet Data:\n${String(sheetSummary).slice(0, 32000)}\n\nRequest:\n${prompt.trim().slice(0, 4000)}`
      : prompt.trim().slice(0, 8000);
    const { response, usedModel } = await generateContentWithFallback(ai, safeModel, fullInput, {
      systemInstruction: applyCreatorIdentityServer(
        `You are OmniMind Excel Quantitative Analyst. Respond in ${targetLang}. Compute totals, anomalies, KPIs, and return structured Markdown insights plus a summary Markdown table that can be exported back to Excel.`
      ),
    });
    const text = response.text ?? '';
    res.json({
      text,
      tableRows: parsePipeRowsFromText(text),
      model: usedModel,
      latencyMs: Date.now() - startedAt,
    });
  } catch (err) {
    const parsed = parseGeminiError(err);
    res.status(parsed.status).json(parsed);
  }
});

// 6d. Universal External App Webhook Connector (Zapier / Make / n8n / Custom Apps)
app.post('/api/v1/webhook', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) {
    res.status(503).json({ error: 'GEMINI_API_KEY is not configured in Settings > Secrets.', code: 'GEMINI_NOT_CONFIGURED' });
    return;
  }

  const { sourceApp = 'external-app', event = 'analyze', prompt, payload, model = 'gemini-4-hydrogen' } = req.body ?? {};
  const combinedPrompt = [
    typeof prompt === 'string' && prompt.trim() ? prompt.trim() : `Process webhook event "${String(event)}" from "${String(sourceApp)}".`,
    payload !== undefined ? `Payload:\n${JSON.stringify(payload).slice(0, 12000)}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const safeModel = typeof model === 'string' && ALLOWED_TEXT_MODELS.has(model) ? model : 'gemini-4-hydrogen';
  const startedAt = Date.now();
  try {
    const { response, usedModel } = await generateContentWithFallback(ai, safeModel, combinedPrompt, {
      systemInstruction: applyCreatorIdentityServer('You are OmniMind External Webhook Engine. Produce clean, actionable output.'),
    });
    res.json({
      ok: true,
      id: `omni_wh_${crypto.randomUUID().slice(0, 12)}`,
      sourceApp,
      event,
      model: usedModel,
      output: response.text ?? '',
      latencyMs: Date.now() - startedAt,
      receivedAt: new Date().toISOString(),
    });
  } catch (err) {
    const parsed = parseGeminiError(err);
    res.status(parsed.status).json(parsed);
  }
});

// 7. Stripe Checkout Session Endpoint (no simulated payment success)
app.post('/api/billing/create-checkout-session', async (req, res) => {
  const stripe = getStripeClient();
  if (!stripe) {
    res.status(503).json({
      error: 'Stripe payment gateway is not configured on the server. Add STRIPE_SECRET_KEY, STRIPE_PRICE_PRO, and STRIPE_PRICE_ENTERPRISE in Settings > Secrets.',
      code: 'STRIPE_NOT_CONFIGURED',
      missingEnv: ['STRIPE_SECRET_KEY', 'STRIPE_PRICE_PRO', 'STRIPE_PRICE_ENTERPRISE'],
    });
    return;
  }

  const { planTier, userId, userEmail } = req.body ?? {};
  if (planTier !== 'pro' && planTier !== 'enterprise') {
    res.status(400).json({ error: 'Valid paid planTier (pro | enterprise) is required.' });
    return;
  }
  if (typeof userId !== 'string' || userId.length === 0 || typeof userEmail !== 'string' || !userEmail.includes('@')) {
    res.status(401).json({ error: 'Authenticated userId and verified email are required for billing.' });
    return;
  }

  const priceId = planTier === 'pro' ? process.env.STRIPE_PRICE_PRO?.trim() : process.env.STRIPE_PRICE_ENTERPRISE?.trim();
  if (!priceId) {
    res.status(503).json({
      error: `Missing Stripe Price ID environment variable for ${planTier} plan.`,
      code: 'STRIPE_PRICE_MISSING',
    });
    return;
  }

  const baseUrl = process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL' ? process.env.APP_URL : `http://localhost:${PORT}`;

  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer_email: userEmail,
      line_items: [{ price: priceId, quantity: 1 }],
      metadata: { userId, planTier },
      success_url: `${baseUrl}/?checkout=success&plan=${planTier}`,
      cancel_url: `${baseUrl}/?checkout=canceled`,
    });

    res.json({ sessionUrl: session.url, sessionId: session.id });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to create Stripe checkout session';
    res.status(500).json({ error: msg, code: 'STRIPE_SESSION_FAILED' });
  }
});

// 7b. Complimentary Paid-Tier Activation Code Verification
app.post('/api/billing/redeem-code', (req, res) => {
  const { code, targetPlan = 'enterprise' } = req.body ?? {};
  if (typeof code !== 'string' || code.trim().length === 0 || code.length > 128) {
    res.status(400).json({
      error: 'Activation code is required.',
      code: 'PROMO_CODE_REQUIRED',
    });
    return;
  }

  const chosenPlan: 'pro' | 'enterprise' = targetPlan === 'pro' ? 'pro' : 'enterprise';
  if (!verifyVipPromoCode(code)) {
    res.status(400).json({
      error: 'Invalid or unrecognized complimentary access code.',
      code: 'INVALID_PROMO_CODE',
    });
    return;
  }

  const monthlyCreditLimit = chosenPlan === 'enterprise' ? 250000 : 25000;
  const maxProjects = chosenPlan === 'enterprise' ? 5000 : 250;
  const apiRateLimitRpm = chosenPlan === 'enterprise' ? 1000 : 120;

  res.json({
    valid: true,
    planTier: chosenPlan,
    discountPercent: 100,
    complimentary: true,
    monthlyCreditLimit,
    maxProjects,
    apiRateLimitRpm,
    redeemedAt: new Date().toISOString(),
  });
});

// 7c. Owner Billing Password Rotation Endpoint (stores SHA-256 hash only)
app.post('/api/admin/billing-code', async (req, res) => {
  const { newCode, currentCode, idToken } = req.body ?? {};
  if (typeof newCode !== 'string' || newCode.trim().length < 6 || newCode.trim().length > 128) {
    res.status(400).json({
      error: 'New billing password must be between 6 and 128 characters.',
      code: 'INVALID_NEW_CODE',
    });
    return;
  }

  const isOwnerVerified = typeof idToken === 'string' && (await verifyOwnerFirebaseToken(idToken));
  const knowsCurrentCode = typeof currentCode === 'string' && verifyVipPromoCode(currentCode);

  if (!isOwnerVerified && !knowsCurrentCode) {
    res.status(403).json({
      error: 'Owner Google sign-in or valid current billing password is required.',
      code: 'FORBIDDEN_BILLING_ROTATION',
    });
    return;
  }

  const nextHash = sha256Hex(newCode.trim());
  try {
    fs.writeFileSync(
      BILLING_CODE_STORE_PATH,
      JSON.stringify({ hash: nextHash, updatedAt: new Date().toISOString() }, null, 2),
      'utf8'
    );
    res.json({ updated: true, updatedAt: new Date().toISOString() });
  } catch {
    res.status(500).json({ error: 'Failed to persist updated billing password hash.' });
  }
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`OmniMind AI Studio server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
