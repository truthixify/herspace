import { voiceUsage } from '../personal/meters.js';
import { audioLimit, recordingType } from '../domain/audio-format.js';
import { previewSilence } from '../domain/preview-audio.js';
import { z } from 'zod';
import { matchesRecording, hasSpeechFrames, speechMillis } from './audio.js';
import { readBounded, readServiceJson } from './response.js';
import { GatewayError, type SpritesConnectorClient } from './gateway.js';

export { audioLimit };
export class VoiceInputError extends Error {}

const transcription = z.object({
  metadata: z.object({
    duration: z.number().nonnegative(),
    request_id: z.uuid().optional().catch(undefined),
  }),
  results: z.object({
    channels: z
      .array(
        z.object({
          alternatives: z
            .array(z.object({ transcript: z.string(), confidence: z.number().min(0).max(1) }))
            .min(1),
        }),
      )
      .length(1),
  }),
});

export class DeepgramVoiceClient {
  constructor(private gateway: SpritesConnectorClient) {}

  private async receive<T>(response: Response, parse: () => Promise<T>): Promise<T> {
    try {
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        throw new GatewayError('deepgram', response.status);
      }
      return await parse();
    } catch {
      this.gateway.consent?.report('deepgram', false);
      throw new GatewayError('deepgram', response.ok ? 0 : response.status);
    }
  }

  async transcribeAudio(input: {
    bytes: Uint8Array;
    mimeType: string;
    previewTranscript?: string;
    signal?: AbortSignal;
  }) {
    const { bytes, mimeType } = input;
    if (!bytes.length || bytes.length >= audioLimit)
      throw new VoiceInputError('Choose a nonempty recording under 10 MiB.');
    const type = recordingType(mimeType);
    if (!type || (!globalThis.__HERSPACE_DEV__ && !matchesRecording(bytes, type)))
      throw new VoiceInputError('Unsupported audio format.');
    const response = await this.gateway.request({
      provider: 'deepgram',
      method: 'POST',
      path: '/v1/listen?model=nova-3&smart_format=true&punctuate=true',
      body: new Uint8Array(bytes),
      headers: { 'content-type': type },
      timeoutMs: 60000,
      signal: input.signal,
      ...(globalThis.__HERSPACE_DEV__
        ? {
            preview: () =>
              Response.json({
                metadata: { duration: 0 },
                results: {
                  channels: [
                    {
                      alternatives: [
                        {
                          transcript:
                            input.previewTranscript ??
                            'My lower back cramps are rough today and I’m exhausted.',
                          confidence: 0,
                        },
                      ],
                    },
                  ],
                },
              }),
          }
        : {}),
    });
    const result = await this.receive(response, async () => {
      const result = transcription.parse(await readServiceJson(response, 2 * 1024 * 1024));
      if (!globalThis.__HERSPACE_DEV__ && !result.metadata.duration)
        throw new Error('Invalid duration.');
      return result;
    });
    voiceUsage(response, Math.round(result.metadata.duration * 1000));
    const best = result.results.channels[0]!.alternatives[0]!;
    const transcript = best.transcript.trim();
    if (!transcript)
      throw new VoiceInputError('I couldn’t hear words. Try again or type a message.');
    return {
      transcript,
      confidence: best.confidence,
      durationSeconds: result.metadata.duration,
      ...(result.metadata.request_id ? { requestId: result.metadata.request_id } : {}),
    };
  }

  async synthesizeSpeech({
    text,
    voiceModel = this.gateway.config.HERSPACE_DEEPGRAM_TTS_MODEL,
    timeoutMs = 15000,
    signal,
  }: {
    text: string;
    voiceModel?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }) {
    if (!text.trim() || !/^[a-z0-9-]+$/.test(voiceModel))
      throw new VoiceInputError('Invalid voice request.');
    if (!globalThis.__HERSPACE_DEV__ && (Array.from(text).length > 600 || timeoutMs < 1000))
      throw new VoiceInputError('Keep the complete written reply.');
    const script = globalThis.__HERSPACE_DEV__
      ? Array.from(text.trim()).slice(0, 600).join('')
      : text;
    const response = await this.gateway.request({
      provider: 'deepgram',
      method: 'POST',
      path: '/v1/speak?model=' + voiceModel,
      headers: { 'content-type': 'application/json', accept: 'audio/mpeg' },
      body: JSON.stringify({ text: script }),
      timeoutMs,
      signal,
      ...(globalThis.__HERSPACE_DEV__
        ? {
            preview: () =>
              new Response(previewSilence(), {
                headers: { 'content-type': 'audio/wav' },
              }),
          }
        : {}),
    });
    return this.receive(response, async () => {
      const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
      if (
        contentType !== 'audio/mpeg' &&
        !(globalThis.__HERSPACE_DEV__ && this.gateway.preview && contentType === 'audio/wav')
      ) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error('Invalid speech format.');
      }
      const audioBytes = await readBounded(response, 4 * 1024 * 1024);
      if (!globalThis.__HERSPACE_DEV__ && !hasSpeechFrames(audioBytes))
        throw new Error('No playable speech returned.');
      if (contentType === 'audio/mpeg') voiceUsage(response, speechMillis(audioBytes));
      const id = z.uuid().safeParse(response.headers.get('dg-request-id'));
      return { audioBytes, contentType, ...(id.success ? { requestId: id.data } : {}) };
    });
  }
}
