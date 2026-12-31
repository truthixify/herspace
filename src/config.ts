import { z } from 'zod';

export const spriteGateway = 'http://sprite.internal/v1/gateway';
export const legacyGateway = 'https://api.sprites.dev/v1/gateway';

const connection = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/)
  .optional();

const settings = z.object({
  HERSPACE_SURFACE: globalThis.__HERSPACE_DEV__
    ? z.enum(['development', 'managed', 'sample', 'personal']).optional()
    : z.literal('personal'),
  HERSPACE_LOCAL_CAPACITY: z.coerce.number().int().min(0).max(1000).default(16),
  HERSPACE_BIND_HOST: z.enum(['127.0.0.1', '0.0.0.0']).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  HERSPACE_DB_PATH: z.string().trim().min(1).default('./data/herspace.db'),
  HERSPACE_GATEWAY_BASE_URL: z.enum([spriteGateway, legacyGateway]).default(spriteGateway),
  HERSPACE_CONNECTOR_MODE: globalThis.__HERSPACE_DEV__
    ? z.enum(['preview', 'live']).default('preview')
    : z.literal('live'),
  HERSPACE_BOX_CONN_ID: connection,
  HERSPACE_DEEPGRAM_CONN_ID: connection,
  HERSPACE_PINECONE_CONN_ID: connection,
  HERSPACE_PINECONE_INDEX_KIND: z.enum(['documents', 'vectors']).default('documents'),
  HERSPACE_PINECONE_DOCUMENT_FIELD: z.enum(['text', 'chunk_text']).default('text'),
  HERSPACE_PINECONE_INDEX: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]*$/)
    .default('herspace-memory'),
  HERSPACE_LLM_PROVIDER: z
    .enum(['openrouter', 'openai', 'anthropic', 'google-gemini'])
    .default('openrouter'),
  HERSPACE_LLM_CONN_ID: connection,
  HERSPACE_LLM_DOWNSTREAM: z
    .string()
    .regex(/^[a-z0-9-]+(?:\/[a-z0-9-]+)?$/)
    .optional(),
  HERSPACE_LLM_MODEL: z.string().trim().min(1).optional(),
  HERSPACE_WORKOS_CONN_ID: connection,
  HERSPACE_WORKOS_ORG_ID: connection,
  HERSPACE_WORKOS_CLIENT_ID: connection,
  HERSPACE_WORKOS_USER_ID: connection,
  HERSPACE_DEMO_MODE: globalThis.__HERSPACE_DEV__
    ? z.enum(['true', 'false']).optional()
    : z.literal('false'),
  HERSPACE_DEEPGRAM_TTS_MODEL: z
    .string()
    .regex(/^[a-z0-9-]+$/)
    .default('aura-2-thalia-en'),
});

export type Config = z.infer<typeof settings>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const config = settings.parse(env);
  if (
    config.HERSPACE_CONNECTOR_MODE === 'live' &&
    config.HERSPACE_SURFACE !== 'personal' &&
    !config.HERSPACE_BOX_CONN_ID &&
    !config.HERSPACE_PINECONE_CONN_ID &&
    !config.HERSPACE_LLM_CONN_ID &&
    !config.HERSPACE_DEEPGRAM_CONN_ID &&
    !config.HERSPACE_WORKOS_CONN_ID
  )
    throw new Error('Select the personal service for live tracking without connectors.');
  if (config.HERSPACE_WORKOS_CLIENT_ID || config.HERSPACE_WORKOS_USER_ID) {
    if (
      !config.HERSPACE_WORKOS_CLIENT_ID ||
      !config.HERSPACE_WORKOS_USER_ID ||
      !config.HERSPACE_WORKOS_CONN_ID ||
      config.HERSPACE_CONNECTOR_MODE !== 'live'
    )
      throw new Error('Private access requires a live WorkOS connector, client and owner.');
  }
  return config;
}
