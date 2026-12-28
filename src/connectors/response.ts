export async function readBounded(response: Response, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing service response.');
  const parts: Buffer[] = [];
  let total = 0;
  try {
    if (Number(response.headers.get('content-length')) > limit)
      throw new Error('Service response too large.');
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw new Error('Service response too large.');
      if (value.byteLength) parts.push(Buffer.from(value));
    }
    if (!total) throw new Error('Empty service response.');
    return Buffer.concat(parts, total);
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export async function readServiceJson(response: Response, limit: number): Promise<unknown> {
  if (
    response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Expected a JSON response.');
  }
  const data = await readBounded(response, limit);
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
}
