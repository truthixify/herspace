import { recordingType } from '../domain/audio-format.js';
import { previewSilence } from '../domain/preview-audio.js';
import { z } from 'zod';
import { requireSuccess, type SpritesConnectorClient } from './gateway.js';

export const audioLimit = 10 * 1024 * 1024;
export class VoiceInputError extends Error {}

const transcription = z.object({
  metadata: z.object({ duration: z.number() }),
  results: z.object({
    channels: z
      .array(
        z.object({
          alternatives: z
            .array(z.object({ transcript: z.string(), confidence: z.number() }))
            .min(1),
        }),
      )
      .min(1),
  }),
});

export class DeepgramVoiceClient {
  constructor(private gateway: SpritesConnectorClient) {}

  async transcribeAudio(input: {
    bytes: Uint8Array;
    mimeType: string;
    previewTranscript?: string;
  }) {
    const { bytes, mimeType } = input;
    if (!bytes.length || bytes.length >= audioLimit)
      throw new VoiceInputError('Choose a nonempty recording under 10 MiB.');
    const type = recordingType(mimeType);
    if (!type) throw new VoiceInputError('Unsupported audio format.');
    const response = requireSuccess(
      'deepgram',
      await this.gateway.request({
        provider: 'deepgram',
        method: 'POST',
        path: '/v1/listen?model=nova-3&smart_format=true&punctuate=true',
        body: new Uint8Array(bytes),
        headers: { 'content-type': type },
        timeoutMs: 120000,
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
      }),
    );
    const result = transcription.parse(await response.json());
    const best = result.results.channels[0]!.alternatives[0]!;
    const transcript = best.transcript.trim();
    if (!transcript)
      throw new VoiceInputError('I couldn’t hear words. Try again or type a message.');
    return { transcript, confidence: best.confidence, durationSeconds: result.metadata.duration };
  }

  async synthesizeSpeech({
    text,
    voiceModel = this.gateway.config.HERSPACE_DEEPGRAM_TTS_MODEL,
  }: {
    text: string;
    voiceModel?: string;
  }) {
    if (!text.trim() || !/^[a-z0-9-]+$/.test(voiceModel))
      throw new VoiceInputError('Invalid voice request.');
    const script = Array.from(text.trim()).slice(0, 600).join('');
    const response = requireSuccess(
      'deepgram',
      await this.gateway.request({
        provider: 'deepgram',
        method: 'POST',
        path: '/v1/speak?model=' + voiceModel,
        headers: { 'content-type': 'application/json', accept: 'audio/mpeg' },
        body: JSON.stringify({ text: script }),
        timeoutMs: 120000,
        ...(globalThis.__HERSPACE_DEV__
          ? {
              preview: () =>
                new Response(previewSilence(), {
                  headers: { 'content-type': 'audio/wav' },
                }),
            }
          : {}),
      }),
    );
    const contentType = response.headers.get('content-type')?.split(';')[0] ?? 'audio/mpeg';
    const audioBytes = Buffer.from(await response.arrayBuffer());
    if (!contentType.startsWith('audio/') || !audioBytes.length)
      throw new Error('No playable speech returned.');
    return { audioBytes, contentType };
  }
}
