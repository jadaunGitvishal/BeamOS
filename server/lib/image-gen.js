'use strict';

// #41 Phase 2: text-to-image for AI signage. Two backends, both BYO/self-hostable:
//  - 'comfyui'  -> local ComfyUI (SDXL) via its prompt/history/view API
//  - 'openai'   -> any OpenAI-compatible /images/generations endpoint
// Returns a data: URL (base64 PNG) the Designer can drop straight onto a layer.
// Every request goes through lib/guarded-fetch.js: checked address, no redirects. Errors are
// OutboundError with a text that never repeats what the endpoint answered.

const { guardedFetch, sameOrigin, OutboundError } = require('./guarded-fetch');

const NEGATIVE = 'text, words, letters, watermark, signature, logo, blurry, low quality, deformed';

function buildComfyWorkflow(prompt, ckpt, width, height, seed) {
  return {
    '3': { class_type: 'KSampler', inputs: { seed, steps: 25, cfg: 7, sampler_name: 'dpmpp_2m', scheduler: 'karras', denoise: 1, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] } },
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: ckpt } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: 1 } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['4', 1] } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: NEGATIVE, clip: ['4', 1] } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'signage', images: ['8', 0] } },
  };
}

const MAX_IMAGE_BYTES = 40 * 1024 * 1024; // base64 in JSON included
const failed = (message) => new OutboundError('IMAGE_FAILED', message);

// Only real pictures reach the design, whatever the address answered with.
// The data URL is always built here, from the decoded bytes.
function toDataUrl(b) {
  const head = b.toString('latin1', 0, 12);
  let type = null;
  if (head.startsWith('\x89PNG\r\n\x1a\n')) type = 'image/png';
  else if (head.startsWith('\xff\xd8\xff')) type = 'image/jpeg';
  else if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') type = 'image/webp';
  if (!type) throw failed('the endpoint did not return an image');
  return `data:${type};base64,${b.toString('base64')}`;
}

function imageAnswer(res) {
  if (!res.ok) throw failed('the endpoint did not return an image');
  return toDataUrl(res.body);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function comfyGenerate(baseUrl, prompt, model, width, height, net) {
  const ckpt = model || 'sd_xl_base_1.0.safetensors';
  const seed = Math.floor(Math.random() * 1e15);
  const wf = buildComfyWorkflow(prompt, ckpt, width, height, seed);
  const sub = await guardedFetch(baseUrl + '/prompt', {
    ...net, method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: wf }),
  });
  if (!sub.ok) throw failed(`ComfyUI rejected the job (${sub.status})`);
  const { prompt_id } = sub.json() || {};
  if (!prompt_id) throw failed('ComfyUI did not return a prompt id');

  // poll history until this prompt produces an output
  for (let i = 0; i < 120; i++) {
    if (net.signal.aborted) throw new OutboundError('TIMEOUT', 'image generation timed out');
    await sleep(1000);
    const h = await guardedFetch(`${baseUrl}/history/${encodeURIComponent(prompt_id)}`, net).then((r) => r.json()).catch(() => null);
    const entry = h && h[prompt_id];
    if (!entry) continue;
    const outputs = entry.outputs || {};
    for (const nodeId of Object.keys(outputs)) {
      const imgs = outputs[nodeId].images;
      if (imgs && imgs.length) {
        const im = imgs[0];
        const q = new URLSearchParams({ filename: im.filename, subfolder: im.subfolder || '', type: im.type || 'output' });
        return imageAnswer(await guardedFetch(`${baseUrl}/view?${q}`, net));
      }
    }
    if (entry.status && entry.status.status_str === 'error') throw failed('ComfyUI reported a generation error');
  }
  throw new OutboundError('TIMEOUT', 'image generation timed out');
}

// 'openai' (real cloud) only accepts a fixed set of sizes; 'sdcpp' (local) takes
// exact dimensions and is VRAM-bound, so we keep those small. Both speak the same
// /v1/images/generations API.
function sizeFor(provider, width, height) {
  if (provider === 'sdcpp') return `${width}x${height}`;
  return width > height ? '1792x1024' : (height > width ? '1024x1792' : '1024x1024');
}

async function openaiCompatGenerate(baseUrl, key, prompt, model, size, net) {
  const body = { prompt, n: 1, size, response_format: 'b64_json' };
  if (model) body.model = model; // omit for sd.cpp (uses its loaded checkpoint)
  const res = await guardedFetch(baseUrl + '/images/generations', {
    ...net,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw failed(`image endpoint error ${res.status}`);
  const j = res.json();
  const b64 = j && j.data && j.data[0] && j.data[0].b64_json;
  if (b64) return toDataUrl(Buffer.from(String(b64), 'base64')); // size: MAX_IMAGE_BYTES for the answer
  const url = j && j.data && j.data[0] && j.data[0].url;
  if (url) {
    // The provider chose this address: a private one is allowed only at the endpoint itself.
    const allowedPrivateHosts = sameOrigin(url, baseUrl) ? net.allowedPrivateHosts : [];
    return imageAnswer(await guardedFetch(url, { ...net, allowedPrivateHosts }));
  }
  throw failed('the endpoint returned no image');
}

// generateImage(opts) -> data URL. opts: { provider, baseUrl, apiKey, model,
// prompt, width, height, timeoutMs, allowedPrivateHosts }
async function generateImage(opts) {
  const { provider, baseUrl, apiKey, model, prompt } = opts;
  const width = opts.width || 1024;
  const height = opts.height || 1024;
  const timeoutMs = opts.timeoutMs || 180000;
  // One time limit for all requests of this image.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const net = {
    signal: controller.signal, timeoutMs, maxBytes: MAX_IMAGE_BYTES, allowedPrivateHosts: opts.allowedPrivateHosts,
  };
  try {
    if (provider === 'openai' || provider === 'sdcpp') {
      return await openaiCompatGenerate(baseUrl, apiKey || 'none', prompt, model, sizeFor(provider, width, height), net);
    }
    return await comfyGenerate(baseUrl, prompt, model, width, height, net);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { generateImage };
