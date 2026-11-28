import express from 'express';
import multer from 'multer';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { config } from './config.js';
import { runCodex } from './codex.js';
import { createImages, probeImageRuntime } from './image-service.js';
import { appServer } from './app-server.js';
import { usesExternalTools, toResponses, runExternalChat } from './external-tools.js';
import { Observability } from './observability.js';
import { modelCatalog, readModelCache } from './model-catalog.js';
import { cors } from './cors.js';

await fs.mkdir(path.join(config.dataDir, 'uploads'), { recursive: true });
await fs.mkdir(path.join(config.dataDir, 'jobs'), { recursive: true });
const upload = multer({ dest: path.join(config.dataDir, 'uploads'), limits: { fileSize: 25 * 1024 * 1024, files: 10 } });
export const app = express();
app.locals.runExternalChat = runExternalChat;
app.locals.monitor = new Observability();
app.use(cors);
app.use((req, res, next) => app.locals.monitor.middleware(req, res, next));
app.use(express.json({ limit: '30mb' }));
app.use(express.static(path.resolve('public')));
app.use('/files', express.static(path.join(config.dataDir, 'jobs')));
app.use((req, res, next) => {
  if (!config.apiKey) return next();
  if (req.headers.authorization === `Bearer ${config.apiKey}`) return next();
  req.trace?.update({ code: 'AUTHENTICATION_FAILED' });
  app.locals.monitor.log('warn', 'auth.rejected', { requestId: req.trace?.requestId, route: req.path.startsWith('/api/ops/') ? '/api/ops' : '/api', status: 401, code: 'AUTHENTICATION_FAILED' });
  res.status(401).json(openAIError('Invalid API key', 'authentication_error', null, req.trace?.requestId));
});

app.get('/api/ops/overview', async (_req, res) => {
  await app.locals.monitor.ready;
  res.set('Cache-Control', 'no-store');
  res.json({ ...app.locals.monitor.snapshot(), service: { port: config.port, publicBaseUrl: config.publicBaseUrl, chatBackend: config.appServerEnabled ? 'app-server' : 'exec', toolsBackend: 'responses', appServer: config.appServerEnabled ? (appServer.child?.exitCode === null && appServer.ready ? 'ready' : 'unavailable') : 'disabled' } });
});
app.get('/api/ops/logs', async (req, res) => {
  await app.locals.monitor.ready;
  res.set('Cache-Control', 'no-store');
  res.json({ data: app.locals.monitor.getLogs({ requestId: req.query.request_id, level: req.query.level, limit: req.query.limit }) });
});
app.get('/api/ops/logs/export', async (req, res) => {
  await app.locals.monitor.ready;
  res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'application/x-ndjson', 'Content-Disposition': 'attachment; filename="codex2api-logs.ndjson"' });
  res.send(app.locals.monitor.getLogs({ requestId: req.query.request_id, level: req.query.level, limit: 1000 }).reverse().map(e => JSON.stringify(e)).join('\n') + '\n');
});
app.get('/api/ops/requests/:id', async (req, res) => {
  await app.locals.monitor.ready;
  const monitor = app.locals.monitor;
  const item = monitor.active.get(req.params.id) || monitor.recent.find(r => r.requestId === req.params.id);
  if (!item) return res.status(404).json(openAIError('Request is no longer in the in-memory history', 'not_found_error'));
  res.set('Cache-Control', 'no-store').json({ request: item, logs: monitor.getLogs({ requestId: req.params.id, limit: 1000 }).reverse() });
});

app.get('/health', async (_req, res) => {
  try {
    if (config.appServerEnabled) await appServer.start();
    res.json({ status: 'ok', codex_app_server: config.appServerEnabled ? 'ready' : 'disabled', image_generation: await probeImageRuntime() });
  } catch (error) {
    res.status(503).json({ status: 'error', codex_app_server: 'unavailable', error: error.message });
  }
});
app.get('/v1/models', async (_req, res, next) => {
  try {
    const models = config.appServerEnabled ? await appServer.listModels() : [{ id: config.codexModel || 'codex' }];
    const cache = await readModelCache({ codexHome: config.codexHome });
    res.set('Cache-Control', 'no-store').json(modelCatalog(models, cache));
  } catch (error) { next(error); }
});

app.post('/v1/chat/completions', async (req, res, next) => {
  try {
    const { messages = [], model, stream = false } = req.body;
    const id = `chatcmpl-${crypto.randomUUID()}`;
    req.trace?.update({ completionId: id });
    const created = unix();
    const selectedModel = model || config.codexModel || 'codex';
    const external = usesExternalTools(req.body);
    req.trace?.update({ model: selectedModel, stream: !!stream, toolCount: Array.isArray(req.body.tools) ? req.body.tools.length : 0, messageCount: Array.isArray(messages) ? messages.length : 0, backend: external ? 'responses' : config.appServerEnabled ? 'app-server' : 'exec', stage: 'validating' });
    const payload = external ? toResponses(req.body) : null;
    req.trace?.event('request.validated', { stage: 'running' });
    const run = (options = {}) => external ? app.locals.runExternalChat({ payload, ...options, onDiagnostic: (event, data) => req.trace?.event(event, data, event === 'upstream.retry' ? 'warn' : 'info') }) : config.appServerEnabled
      ? appServer.runChat({
          messages,
          model,
          reasoningEffort: req.body.reasoning_effort || req.body.reasoning?.effort,
          responseFormat: req.body.response_format,
          metadata: req.body.metadata,
          onEvent: event => {
            if (event.method === 'turn/started') req.trace?.event('codex.turn.started', { threadId: event.params.threadId, turnId: event.params.turn?.id, stage: 'running' });
          },
          ...options,
        })
      : runCodex({ prompt: messagesToPrompt(messages), model, onText: options.onDelta });
    if (stream) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();
      const controller = new AbortController();
      let finished = false;
      req.on('aborted', () => controller.abort());
      res.on('close', () => { if (!finished) controller.abort(); });
      try {
        const chunk = { id, request_id: req.trace?.requestId, object: 'chat.completion.chunk', created, model: selectedModel, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        const result = await run({ signal: controller.signal, onDelta: (content) => {
          if (!content || res.destroyed) return;
          req.trace?.firstOutput();
          res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
        }, onToolDelta: (call) => {
          req.trace?.firstOutput();
          if (call.id) req.trace?.event('tool.call.returned', { tool: call.function?.name, toolCallId: call.id, stage: 'tool_calls' });
          if (!res.destroyed) res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: null }] })}\n\n`);
        } });
        req.trace?.result(result);
        res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: result.toolCalls?.length ? 'tool_calls' : 'stop' }] })}\n\n`);
        if (req.body.stream_options?.include_usage) res.write(`data: ${JSON.stringify({ ...chunk, choices: [], usage: result.usage })}\n\n`);
        finished = true;
        res.end('data: [DONE]\n\n');
      } catch (error) {
        req.trace?.fail(error);
        console.error('Chat stream failed', { time: new Date().toISOString(), status: error.status || 500, code: error.code || null });
        finished = true;
        res.write(`data: ${JSON.stringify(openAIError(error.message, 'server_error', error.code || null, req.trace?.requestId))}\n\n`);
        res.end('data: [DONE]\n\n');
      }
      return;
    }
    const controller = new AbortController();
    let finished = false;
    req.on('aborted', () => controller.abort());
    res.on('close', () => { if (!finished) controller.abort(); });
    const result = await run({ signal: controller.signal, onDelta: () => req.trace?.firstOutput(), onToolDelta: call => {
      req.trace?.firstOutput(); if (call.id) req.trace?.event('tool.call.returned', { tool: call.function?.name, toolCallId: call.id, stage: 'tool_calls' });
    } });
    req.trace?.result(result);
    finished = true;
    res.json({ id, request_id: req.trace?.requestId, object: 'chat.completion', created, model: selectedModel, choices: [{ index: 0, message: { role: 'assistant', content: result.text || (result.toolCalls?.length ? null : ''), ...(result.toolCalls?.length ? { tool_calls: result.toolCalls } : {}) }, finish_reason: result.toolCalls?.length ? 'tool_calls' : 'stop' }], usage: result.usage, codex: external ? { backend: 'responses-external-tools' } : { thread_id: result.threadId, turn_id: result.turnId, reasoning_summary: result.reasoning || undefined } });
  } catch (error) { next(error); }
});

app.post('/v1/responses', async (req, res, next) => {
  try {
    req.trace?.update({ backend: 'exec', stage: 'running', model: req.body.model || 'codex' });
    const input = typeof req.body.input === 'string' ? req.body.input : messagesToPrompt(req.body.input || []);
    const result = await runCodex({ prompt: input, model: req.body.model });
    req.trace?.result(result);
    const id = `resp_${crypto.randomUUID()}`;
    res.json({ id, object: 'response', created_at: unix(), status: 'completed', model: req.body.model || 'codex', output: [{ id: `msg_${crypto.randomUUID()}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: result.text, annotations: [] }] }], output_text: result.text, usage: null });
  } catch (error) { next(error); }
});

app.post('/v1/images/generations', async (req, res, next) => {
  try { req.trace?.update({ backend: 'exec', stage: 'generating', model: req.body.model || 'codex' }); res.json(await createImages({ ...req.body, images: [] })); } catch (error) { next(error); }
});

app.post('/v1/images/edits', upload.fields([{ name: 'image', maxCount: 16 }, { name: 'mask', maxCount: 1 }]), async (req, res, next) => {
  try {
    req.trace?.update({ backend: 'exec', stage: 'editing', model: req.body.model || 'codex' });
    const images = [...(req.files?.image || []), ...(req.files?.mask || [])].map((f) => path.resolve(f.path));
    res.json(await createImages({ ...req.body, images }));
  } catch (error) { next(error); }
});

app.post('/v1/images/analyze', upload.array('image', 16), async (req, res, next) => {
  try {
    req.trace?.update({ backend: 'exec', stage: 'analyzing', model: req.body.model || 'codex' });
    const images = (req.files || []).map((file) => path.resolve(file.path));
    if (!images.length) return res.status(400).json(openAIError('At least one image is required', 'invalid_request_error', null, req.trace?.requestId));
    const result = await runCodex({ prompt: req.body.prompt || '请详细描述图片中的内容。', model: req.body.model, images });
    req.trace?.result(result);
    res.json({ id: `vision_${crypto.randomUUID()}`, object: 'image.analysis', created: unix(), model: req.body.model || 'codex', text: result.text, data: [{ text: result.text }] });
  } catch (error) { next(error); }
});

function messagesToPrompt(messages) {
  return messages.map((message) => {
    const content = typeof message.content === 'string' ? message.content : (message.content || []).map((part) => part.text || (part.type === 'image_url' ? `[image: ${part.image_url?.url || part.image_url}]` : '')).join('\n');
    return `${String(message.role || 'user').toUpperCase()}: ${content}`;
  }).join('\n\n');
}
function unix() { return Math.floor(Date.now() / 1000); }
function openAIError(message, type = 'server_error', code = null, requestId) { return { error: { message: requestId ? `${message} [request_id: ${requestId}]` : message, type, param: null, code, ...(requestId ? { request_id: requestId } : {}) } }; }
app.use((error, req, res, _next) => {
  req.trace?.fail(error);
  console.error('HTTP request failed', { time: new Date().toISOString(), status: error.status || 500, code: error.code || null });
  if (res.headersSent) return res.end();
  const status = error.status || (error instanceof multer.MulterError ? 400 : 500);
  res.status(status).json(openAIError(error.message, status === 400 ? 'invalid_request_error' : 'server_error', error.code || null, req.trace?.requestId));
});
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  appServer.on('failure', () => app.locals.monitor.log('error', 'codex.app_server.failure', { code: 'APP_SERVER_UNAVAILABLE' }));
  if (config.appServerEnabled) await appServer.start();
  const httpServer = app.listen(config.port, () => console.log(`codex2api listening on http://localhost:${config.port} (chat backend: ${config.appServerEnabled ? 'app-server' : 'exec'}; tools: responses)`));
  app.locals.monitor.log('info', 'service.started', { port: config.port });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
    httpServer.close();
    app.locals.monitor.log('info', 'service.stopping');
    await app.locals.monitor.flush();
    await appServer.close();
    process.exit(0);
  });
}
