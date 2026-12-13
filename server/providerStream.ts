// SPDX-License-Identifier: MIT
// Copyright (c) 2026 DevMind Systems
// Both supported protocols frame JSON events with blank lines (server-sent events).
export async function readProviderStream(response: Response, prompt: string, emit: (text: string) => void) {
  if (!response.body) throw new Error('Provider returned an empty stream.');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '', text = '', complete = false, terminal = false;
  let finishReason: string | undefined;
  let promptTokens = Math.ceil(prompt.length / 4);
  let completionTokens: number | undefined;

  function consume(frame: string) {
    const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart()).join('\n');
    if (!data) return;
    if (data.trim() === '[DONE]') { complete = true; terminal = true; return; }
    const event = JSON.parse(data);
    if (event.type === 'response.failed') throw new Error(event.response?.error?.message || 'Provider generation failed.');
    if (event.type === 'response.incomplete') throw new Error('Provider response was incomplete. Try a smaller task or higher output limit.');
    if (event.error) throw new Error(event.error.message || 'Provider interrupted the stream.');
    const choice = event.choices?.[0];
    if (choice?.delta?.refusal) throw new Error('The model declined this request.');
    const delta = choice?.delta?.content ?? (event.type === 'response.output_text.delta' ? event.delta : event.delta?.type === 'text_delta' ? event.delta.text : '');
    if (typeof delta === 'string' && delta) { text += delta; emit(delta); }
    const usage = event.usage ?? event.message?.usage ?? event.response?.usage;
    promptTokens = usage?.prompt_tokens ?? usage?.input_tokens ?? promptTokens;
    completionTokens = usage?.completion_tokens ?? usage?.output_tokens ?? completionTokens;
    if (choice?.finish_reason) { complete = true; finishReason = choice.finish_reason; }
    if (event.delta?.stop_reason) finishReason = event.delta.stop_reason;
    if (event.type === 'response.completed') { complete = true; terminal = true; finishReason = 'stop'; }
    if (event.type === 'message_stop') { complete = true; terminal = true; }
  }

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += value;
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        consume(buffer.slice(0, boundary.index));
        buffer = buffer.slice(boundary.index + boundary[0].length);
        if (terminal) break;
      }
      if (terminal) break;
    }
    if (!terminal && buffer.trim()) consume(buffer);
    if (!complete) throw new Error('Provider stream interrupted before the completion event.');
    return { text, finishReason, promptTokens, completionTokens: completionTokens ?? Math.ceil(text.length / 4) };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
