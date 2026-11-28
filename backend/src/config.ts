import path from 'node:path';

import dotenv from 'dotenv';
import { z } from 'zod';

import { KNOWLEDGE_DIR, REPO_ROOT } from './paths.js';

export { KNOWLEDGE_DIR, REPO_ROOT };

// One .env at the repo root is shared by the API, the agent worker and tooling.
dotenv.config({ path: path.join(REPO_ROOT, '.env'), quiet: true });

const optional = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined));

// Values like "0412XXXXXX   # comment" or "TO FILL" are placeholders, not numbers.
const phoneNumber = optional.transform((v) => {
  const cleaned = v?.replace(/#.*$/, '').trim();
  return cleaned && /^\+?[0-9 ]{6,}$/.test(cleaned) ? cleaned.replace(/\s+/g, '') : undefined;
});

const booleanFlag = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform((v) => {
    if (typeof v === 'boolean') return v;
    if (!v) return false;
    const lower = v.trim().toLowerCase();
    return lower === 'true' || lower === '1' || lower === 'yes';
  });

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3010),
  API_HOST: z.string().default('127.0.0.1'),
  API_URL: z.string().url().default('http://127.0.0.1:3010'),
  INTERNAL_API_SECRET: z.string().min(16),
  STAFF_API_KEY: optional,
  CORS_ORIGIN: optional,

  LIVEKIT_URL: z.string().url(),
  LIVEKIT_API_KEY: z.string().min(1),
  LIVEKIT_API_SECRET: z.string().min(1),
  AGENT_NAME: z.string().default('lemans-receptionist'),
  // Worker refuses new calls above this CPU load (0–1). Library default 0.7 in production.
  AGENT_LOAD_THRESHOLD: z.coerce.number().min(0.1).max(1).optional(),

  AGENT_PIPELINE: z.enum(['cascade', 'realtime', 'live']).default('cascade'),
  OPENAI_API_KEY: z.string().min(1),
  OPENAI_LLM_MODEL: z.string().default('gpt-4.1-mini'),
  OPENAI_REALTIME_MODEL: z.string().default('gpt-realtime'),
  OPENAI_LIVE_VOICE: z.string().default('marin'),
  // GPT-Live (AGENT_PIPELINE=live): full-duplex voice model + a backend model that runs the tools.
  GPT_LIVE_MODEL: z.string().default('gpt-live-1'),
  GPT_LIVE_VOICE: z.string().default('marin'),
  GPT_LIVE_BACKEND_MODEL: optional,
  GPT_LIVE_BACKEND_REASONING: z.enum(['none', 'minimal', 'low', 'medium', 'high']).default('low'),
  DEEPGRAM_API_KEY: z.string().min(1),
  DEEPGRAM_MODEL: z.string().default('nova-3'),
  DEEPGRAM_LANGUAGE: z.string().default('en-AU'),
  ELEVENLABS_API_KEY: z.string().min(1),
  ELEVENLABS_VOICE_ID: z.string().min(1),
  ELEVENLABS_MODEL: z.string().default('eleven_flash_v2_5'),

  MONGO_URI: optional,
  MONGO_DB: z.string().default('lemans_voice'),
  TIMEZONE: z.string().default('Australia/Melbourne'),

  // How often the API re-reads LeMans's opening-hours and menu sheets (minutes; 0 = never).
  // Only changed sheets are rebuilt; a failed or invalid download keeps the last good data.
  KB_AUTO_SYNC_MINUTES: z.coerce.number().int().min(0).default(60),

  // Dynamic hours settings
  HOURS_ENABLED: booleanFlag,
  HOURS_SHEET_ID: optional,
  HOURS_SHEET_RANGE: z.string().default('A:F'),
  HOURS_REFRESH_SECONDS: z.coerce.number().int().positive().default(300),
  HOURS_MAX_AGE_SECONDS: z.coerce.number().int().positive().default(900),
  GOOGLE_APPLICATION_CREDENTIALS: optional,

  // SMS messaging settings
  SMS_ENABLED: booleanFlag,
  SMS_PROVIDER: z.enum(['fake', 'twilio']).default('fake'),
  BOOKING_LINK_URL: z.string().url().default('https://www.lemansgokarts.com.au'),
  MAPS_LINK_URL: z.string().url().default('https://maps.google.com/?q=11-55+Waterview+Close+Dandenong+South+VIC+3175'),
  SMS_DAILY_LIMIT: z.coerce.number().int().positive().default(50),
  SMS_RECIPIENT_COOLDOWN_SECONDS: z.coerce.number().int().positive().default(60),
  // Keyed fingerprint for recipient rate-limit keys. Keep it out of logs.
  SMS_HMAC_SECRET: optional,
  // Generic HMAC secret for the fake provider callback. Replace with the selected
  // provider's signature verification when G3 chooses a provider.
  SMS_WEBHOOK_SECRET: optional,
  TWILIO_ACCOUNT_SID: optional,
  TWILIO_AUTH_TOKEN: optional,
  TWILIO_FROM_NUMBER: optional,

  // Transfer targets. Phone calls are REFERred here; unset = take a lead instead.
  TRANSFER_RESERVATIONS: phoneNumber,
  TRANSFER_CORPORATE: phoneNumber,
  TRANSFER_DUTY_MANAGER: phoneNumber,
  TRANSFER_MAIN: phoneNumber,
  TRANSFER_CORPORATE_LARGE: phoneNumber,
  // Extra entry numbers or return-to-agent routes that must never be transfer targets.
  AGENT_ENTRY_NUMBERS: optional,
});

export type Config = z.infer<typeof schema>;

function load(): Config {
  const env = { ...process.env };
  // Accept the key names used by the previous implementation.
  env.DEEPGRAM_API_KEY ??= process.env.DeepGram_API_Key;
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }
  return parsed.data;
}

export const config = load();
