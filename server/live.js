'use strict';

/**
 * Gemini Live Gateway (`server/live.js` — Session 2a §2, §3).
 *
 * Responsibilities:
 * - Single Live WebSocket session routing `audio_in` + `text` -> `audio_out` + `transcript`.
 * - Silent Companion Mode (`live.silent_mode`): pauses room mic, suppresses `audio_out`,
 *   keeps text chat, tools, and hold-to-paste dictation active.
 * - Context-isolated Dictation (`target: "dictate"`): buffers PCM16 up to 60s, wraps
 *   with a 44-byte WAV header, runs one-shot verbatim transcription (tools disabled),
 *   strips fillers, emits `transcript { role: "dictation" }`, logs telemetry, and calls
 *   `native.pasteText(text)` without polluting `timeline` or the Live conversation.
 * - Session resumption + context window compression + GoAway pre-emptive reconnect,
 *   with capability detection and warm-seed fallback (M1 + last 6 timeline turns).
 * - Exponential backoff reconnect: 1s -> 2s -> 4s -> 8s -> max 15s -> `offline` + `retry()`.
 * - Idle hibernation (`idle_hibernate_ms`) with 3s pre-roll audio buffer on wake.
 * - Single-writer queue: serializes all sends and holds context/delta-memory injections
 *   while `state === "talking"`.
 */

const crypto = require('node:crypto');
const knowledge = require('./knowledge');
const { encodeBinaryFrame } = require('./events');
const { redactSensitive } = require('./security');
const { getLogger } = require('./logger');
const { buildDynamicSystemPrompt } = require('./persona');
const { getNativeBridge } = require('./native');

const LIVE_INPUT_RATE = 16_000;
const LIVE_OUTPUT_RATE = 24_000;
const BYTES_PER_SAMPLE = 2;
const MAX_PREROLL_MS = 3_000;
const MAX_PREROLL_BYTES = (LIVE_INPUT_RATE * BYTES_PER_SAMPLE * MAX_PREROLL_MS) / 1000; // 96,000 bytes
const MAX_DICTATE_SEC = 60;
const MAX_DICTATE_BYTES = LIVE_INPUT_RATE * BYTES_PER_SAMPLE * MAX_DICTATE_SEC; // 1,920,000 bytes
const MAX_BACKOFF_MS = 15_000;
const BASE_BACKOFF_MS = 1_000;

/** Pure backoff calculator: 1000, 2000, 4000, 8000, 15000, 15000... */
function reconnectDelayMs(attemptIndex) {
  const exp = Math.max(0, Number(attemptIndex) || 0);
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** exp);
}

/** Wrap raw 16-bit mono PCM bytes in a canonical 44-byte RIFF/WAVE header. */
function buildWavBuffer(pcmBuffer, sampleRate = LIVE_INPUT_RATE, channels = 1, bitsPerSample = 16) {
  const pcm = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer || []);
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const header = Buffer.allocUnsafe(44);

  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 4, 'ascii');
  header.write('fmt ', 12, 4, 'ascii');
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 4, 'ascii');
  header.writeUInt32LE(pcm.length, 40);

  return Buffer.concat([header, pcm]);
}

/**
 * Strip standalone spoken fillers ("umm", "uh", "erm", "eh", "eee", "hmm")
 * while keeping real words intact.
 */
function stripFillers(input) {
  const raw = String(input ?? '');
  if (!raw.trim()) return '';
  let text = raw.replace(
    /(?:^|(?<=[\s,.;:!?]))(?:u+m+|u+h+|e+r+m+|e+h+|e{3,}|h+m+)(?=$|[\s,.;:!?])/gi,
    '',
  );
  text = text
    .replace(/\s+,/g, ',')
    .replace(/^[\s,;:.]+/, '')
    .replace(/,\s*,+/g, ',')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return text;
}

async function defaultTransportConnect({ apiKey, model, config, callbacks }) {
  const { GoogleGenAI } = require('@google/genai');
  const apiVersion = process.env.GOOGLE_GENAI_API_VERSION || 'v1beta';
  const ai = new GoogleGenAI({ apiKey, apiVersion });
  return ai.live.connect({ model, config, callbacks });
}

async function defaultTranscribeAudio({ apiKey, model, wavBuffer }) {
  const { GoogleGenAI } = require('@google/genai');
  const apiVersion = process.env.GOOGLE_GENAI_API_VERSION || 'v1beta';
  const ai = new GoogleGenAI({ apiKey, apiVersion });
  const response = await ai.models.generateContent({
    model,
    contents: [
      {
        role: 'user',
        parts: [
          {
            text: 'Transcribe the spoken audio verbatim. Output ONLY the transcribed text with natural punctuation and no commentary.',
          },
          {
            inlineData: {
              mimeType: 'audio/wav',
              data: wavBuffer.toString('base64'),
            },
          },
        ],
      },
    ],
    config: {
      temperature: 0,
    },
  });
  const usage = response?.usageMetadata || {};
  return {
    text: String(response?.text ?? '').trim(),
    inputTokens: Number(usage.promptTokenCount) || 0,
    outputTokens: Number(usage.candidatesTokenCount ?? usage.responseTokenCount) || 0,
  };
}

function isSetupCapabilityError(err) {
  const status = Number(err?.status ?? err?.statusCode ?? 0);
  const msg = String(err?.message ?? '').toLowerCase();
  if (status === 400) return true;
  if (/code\s*(1007|1008)/.test(msg)) return true;
  return /invalid argument|unsupported|not supported|session.?resumption|compression|modality|transcription|non_blocking|setup/.test(
    msg,
  );
}

function createLiveGateway({
  getConfig = () => knowledge.getConfigStore().getConfig(),
  keyPool,
  memory,
  telemetry,
  tools,
  persona = { buildDynamicSystemPrompt },
  native = getNativeBridge(),
  emit = () => {},
  sendBinary = () => {},
  hasPendingConfirmations = () => false,
  logger = null,
  transportConnect = defaultTransportConnect,
  transcribeAudio = defaultTranscribeAudio,
  maxReconnectAttempts = 5,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (handle) => clearTimeout(handle),
} = {}) {
  const log = logger || getLogger().child('live');

  let state = 'idle';
  let muted = false;
  let stopped = false;

  // Active Live session state
  let session = null;
  let sessionModality = 'AUDIO';
  let activeKeySlot = null;
  let connectPromise = null;
  let intentionalClose = false;
  let resumptionHandle = null;
  let pendingWarmSeed = false;
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let idleTimer = null;
  let lastActivityAt = now();
  let turnStartedAt = null;
  let lastTurnUsage = null;

  // Per-session delta memory tracker
  let injectedIdsSet = new Set();

  // Capability flags (auto-downgraded if model rejects advanced setup fields)
  const capabilities = {
    sessionResumption: true,
    contextCompression: true,
    transcription: true,
    nonBlocking: true,
    textModality: true,
  };

  // Pre-roll PCM16 buffer (capped at 3s = 96,000 bytes)
  let prerollChunks = [];
  let prerollBytes = 0;

  // Dictation PCM16 buffer (capped at 60s = 1,920,000 bytes)
  let dictating = false;
  let dictateChunks = [];
  let dictateBytes = 0;
  let dictateFinalizing = null;

  // Transcript accumulators for the active turn
  let inputTranscriptId = null;
  let inputTranscriptText = '';
  let inputTranscriptFinalized = false;
  let outputTranscriptId = null;
  let outputTranscriptText = '';

  // Active tool calls (`callId -> AbortController`) and turn-scoped taint tracker
  const pendingToolCalls = new Map();
  let currentTurnTainted = false;

  // Single-writer queues: `immediateQueue` runs in strict FIFO; `deferredContextQueue`
  // holds context/delta-memory updates until `state !== 'talking'`.
  const immediateQueue = [];
  const deferredContextQueue = [];
  let draining = false;

  function cfg() {
    return getConfig() || knowledge.DEFAULT_CONFIG;
  }

  function shouldRedact() {
    const c = cfg();
    return !c.privacy || c.privacy.redact_sensitive_context !== false;
  }

  function scrub(text) {
    const str = String(text ?? '');
    return shouldRedact() ? redactSensitive(str) : str;
  }

  function setState(nextState, reason) {
    if (state === nextState && !reason) return;
    state = nextState;
    emit('state', reason ? { state: nextState, reason } : { state: nextState });
    if (nextState !== 'talking') {
      void drainQueue();
    }
    armIdleTimer();
  }

  function touchActivity() {
    lastActivityAt = now();
    armIdleTimer();
  }

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimer(idleTimer);
      idleTimer = null;
    }
  }

  function isIdleEligible() {
    if (!session) return false;
    if (state !== 'idle' && state !== 'listening') return false;
    if (dictating) return false;
    if (pendingToolCalls.size > 0) return false;
    if (hasPendingConfirmations()) return false;
    return true;
  }

  function armIdleTimer() {
    clearIdleTimer();
    const timeoutMs = Number(cfg()?.live?.idle_hibernate_ms ?? 90_000);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return;
    if (!isIdleEligible()) return;

    const elapsed = Math.max(0, now() - lastActivityAt);
    const remaining = Math.max(1, timeoutMs - elapsed);
    idleTimer = setTimer(() => {
      idleTimer = null;
      if (!isIdleEligible()) {
        armIdleTimer();
        return;
      }
      if (now() - lastActivityAt >= timeoutMs) {
        hibernate('idle_timeout');
      } else {
        armIdleTimer();
      }
    }, remaining);
    idleTimer?.unref?.();
  }

  function appendPreroll(pcm) {
    const chunk = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm || []);
    if (chunk.length === 0) return;
    if (chunk.length >= MAX_PREROLL_BYTES) {
      prerollChunks = [chunk.subarray(chunk.length - MAX_PREROLL_BYTES)];
      prerollBytes = MAX_PREROLL_BYTES;
      return;
    }
    prerollChunks.push(chunk);
    prerollBytes += chunk.length;
    while (prerollBytes > MAX_PREROLL_BYTES && prerollChunks.length > 0) {
      const head = prerollChunks[0];
      const overflow = prerollBytes - MAX_PREROLL_BYTES;
      if (head.length <= overflow) {
        prerollChunks.shift();
        prerollBytes -= head.length;
      } else {
        prerollChunks[0] = head.subarray(overflow);
        prerollBytes -= overflow;
      }
    }
  }

  function clearPreroll() {
    prerollChunks = [];
    prerollBytes = 0;
  }

  function flushPrerollToQueue() {
    if (prerollChunks.length === 0) return;
    const chunks = prerollChunks;
    clearPreroll();
    // Prepend in order so pre-roll audio arrives before any subsequent post-wake frames.
    const items = chunks.map((pcm) => ({ kind: 'audio', pcm }));
    immediateQueue.unshift(...items);
  }

  function buildWarmSeedText() {
    if (!memory) return '';
    const core = memory.coreMemories(20);
    const turns = memory.getTimeline(6);
    if (core.length === 0 && turns.length === 0) return '';

    const lines = ['[Session context seed — background reference only, do not reply until prompted]'];
    if (core.length > 0) {
      lines.push('Core memories:');
      for (const m of core) lines.push(`- ${scrub(m.fact)}`);
    }
    if (turns.length > 0) {
      lines.push('Recent conversation summary (last turns):');
      for (const t of turns) {
        lines.push(`- ${t.role}: ${scrub(t.text).slice(0, 200)}`);
      }
    }
    return lines.join('\n');
  }

  // ---- Single-Writer Pump ----

  async function writeItem(activeSession, item) {
    switch (item.kind) {
      case 'audio':
        await activeSession.sendRealtimeInput({
          audio: {
            data: item.pcm.toString('base64'),
            mimeType: `audio/pcm;rate=${LIVE_INPUT_RATE}`,
          },
        });
        break;
      case 'audio_end':
        await activeSession.sendRealtimeInput({ audioStreamEnd: true });
        break;
      case 'video':
        await activeSession.sendRealtimeInput({
          video: {
            data: item.jpeg.toString('base64'),
            mimeType: 'image/jpeg',
          },
        });
        break;
      case 'client_turn':
        await activeSession.sendClientContent({
          turns: [{ role: 'user', parts: [{ text: scrub(item.text) }] }],
          turnComplete: true,
        });
        break;
      case 'context':
        await activeSession.sendClientContent({
          turns: [{ role: 'user', parts: [{ text: scrub(item.text) }] }],
          turnComplete: Boolean(item.turnComplete),
        });
        break;
      case 'interrupt_turn':
        await activeSession.sendClientContent({ turnComplete: false });
        break;
      case 'tool_response':
        await activeSession.sendToolResponse({
          functionResponses: item.responses,
        });
        break;
      default:
        break;
    }
  }

  async function drainQueue() {
    if (draining) return;
    if (!session) return;
    draining = true;
    try {
      while (session) {
        // When not `talking`, flush deferred context updates BEFORE user turns so
        // warm seeds / delta memories land prior to or cleanly between turns.
        if (state !== 'talking' && deferredContextQueue.length > 0) {
          const ctxItem = deferredContextQueue.shift();
          await writeItem(session, ctxItem);
          continue;
        }
        if (immediateQueue.length > 0) {
          const item = immediateQueue.shift();
          await writeItem(session, item);
          continue;
        }
        break;
      }
    } catch (err) {
      log.warn(`live send failed: ${err.message}`);
    } finally {
      draining = false;
    }
  }

  function enqueueImmediate(item) {
    immediateQueue.push(item);
    void drainQueue();
  }

  function enqueueDeferredContext(text, { turnComplete = false } = {}) {
    if (!text || !String(text).trim()) return;
    deferredContextQueue.push({
      kind: 'context',
      text: String(text),
      turnComplete,
    });
    if (state !== 'talking') {
      void drainQueue();
    }
  }

  // ---- Incoming Live Server Messages ----

  function finalizeInputTranscriptIfNeeded() {
    if (!inputTranscriptText || inputTranscriptFinalized) return;
    inputTranscriptFinalized = true;
    const clean = scrub(inputTranscriptText.trim());
    if (!clean) return;
    const id = inputTranscriptId || crypto.randomUUID();
    const timelineId = memory?.appendTimeline({ role: 'user', text: clean });
    emit('transcript', {
      id,
      role: 'user',
      text: clean,
      final: true,
      ...(timelineId ? { timelineId } : {}),
    });
    maybeQueueDeltaMemory(clean);
  }

  function maybeQueueDeltaMemory(userText) {
    if (!cfg()?.live?.delta_memory || !memory) return;
    const deltas = memory.getDeltaMemories(userText, injectedIdsSet, { k: 5 });
    if (!deltas || deltas.length === 0) return;
    for (const row of deltas) injectedIdsSet.add(row.id);
    const lines = [
      '[Relevant memory context — reference only, do not acknowledge directly]',
      ...deltas.map((row) => `- ${scrub(row.fact)}`),
    ];
    enqueueDeferredContext(lines.join('\n'), { turnComplete: false });
  }

  async function handleToolCalls(toolCallMsg) {
    const calls = toolCallMsg?.functionCalls;
    if (!Array.isArray(calls) || calls.length === 0 || !tools) return;

    for (const fc of calls) {
      const callId = fc.id || crypto.randomUUID();
      const name = fc.name;
      const args = fc.args && typeof fc.args === 'object' ? fc.args : {};
      const controller = new AbortController();
      pendingToolCalls.set(callId, controller);
      touchActivity();

      const decl = tools.getTool?.(name);
      const isConsultBrainFallback = name === 'consult_brain' && !capabilities.nonBlocking;
      const callCtx = {
        origin: 'user',
        tainted: currentTurnTainted,
        callId,
        signal: controller.signal,
      };

      if (isConsultBrainFallback) {
        // Fallback when Live model doesn't support Behavior.NON_BLOCKING (§6.5):
        // reply immediately so voice can say "working on it", then push final summary via queue.
        enqueueImmediate({
          kind: 'tool_response',
          responses: [
            {
              id: callId,
              name,
              response: { output: { status: 'working', message: 'Working on it, give me a moment.' } },
            },
          ],
        });

        tools
          .execute(name, args, callCtx)
          .then((result) => {
            if (callCtx.tainted) currentTurnTainted = true;
            const summary = scrub(result?.summary || JSON.stringify(result));
            enqueueDeferredContext(
              `[Deep Brain result ready — summarize concisely for the user]\n${summary}`,
              { turnComplete: true },
            );
          })
          .catch((err) => {
            if (callCtx.tainted) currentTurnTainted = true;
            if (!controller.signal.aborted) {
              enqueueDeferredContext(`[Deep Brain error: ${scrub(err.message)}]`, { turnComplete: true });
            }
          })
          .finally(() => {
            pendingToolCalls.delete(callId);
            armIdleTimer();
          });
        continue;
      }

      // Standard or native NON_BLOCKING execution
      tools
        .execute(name, args, callCtx)
        .then((output) => {
          if (callCtx.tainted) currentTurnTainted = true;
          const responseObj = {
            id: callId,
            name,
            response: { output: output ?? null },
            ...(decl?.nonBlocking && capabilities.nonBlocking ? { scheduling: 'WHEN_IDLE' } : {}),
          };
          enqueueImmediate({ kind: 'tool_response', responses: [responseObj] });
        })
        .catch((err) => {
          if (callCtx.tainted) currentTurnTainted = true;
          if (controller.signal.aborted) return;
          const responseObj = {
            id: callId,
            name,
            response: { error: scrub(err?.message || 'tool_error') },
            ...(decl?.nonBlocking && capabilities.nonBlocking ? { scheduling: 'WHEN_IDLE' } : {}),
          };
          enqueueImmediate({ kind: 'tool_response', responses: [responseObj] });
        })
        .finally(() => {
          pendingToolCalls.delete(callId);
          armIdleTimer();
        });
    }
  }

  function handleToolCancellation(cancelMsg) {
    const ids = cancelMsg?.ids;
    if (!Array.isArray(ids)) return;
    for (const id of ids) {
      const controller = pendingToolCalls.get(id);
      if (controller) {
        controller.abort(new Error('tool_call_cancelled'));
        pendingToolCalls.delete(id);
      }
    }
  }

  function handleServerMessage(msg) {
    if (!msg || stopped) return;
    touchActivity();

    if (msg.usageMetadata) {
      lastTurnUsage = msg.usageMetadata;
    }

    if (msg.sessionResumptionUpdate) {
      const update = msg.sessionResumptionUpdate;
      if (update.resumable && update.newHandle) {
        resumptionHandle = update.newHandle;
      }
    }

    if (msg.goAway) {
      log.info(`Live server sent GoAway (timeLeft=${msg.goAway.timeLeft || 'unknown'}); pre-emptively reconnecting`);
      void proactiveReconnect('go_away');
      return;
    }

    if (msg.toolCall) {
      void handleToolCalls(msg.toolCall);
    }

    if (msg.toolCallCancellation) {
      handleToolCancellation(msg.toolCallCancellation);
    }

    const sc = msg.serverContent;
    if (!sc) return;

    // Input audio transcription (interim + final)
    const interimIn = sc.interimInputTranscription;
    if (interimIn && typeof interimIn.text === 'string' && interimIn.text) {
      if (!inputTranscriptId) inputTranscriptId = crypto.randomUUID();
      inputTranscriptText = interimIn.text;
      emit('transcript', { id: inputTranscriptId, role: 'user', text: scrub(inputTranscriptText), final: false });
    }

    const finalIn = sc.inputTranscription;
    if (finalIn && typeof finalIn.text === 'string' && finalIn.text) {
      if (!inputTranscriptId) inputTranscriptId = crypto.randomUUID();
      inputTranscriptText += finalIn.text;
      if (finalIn.finished) {
        finalizeInputTranscriptIfNeeded();
        inputTranscriptId = null;
        inputTranscriptText = '';
        inputTranscriptFinalized = false;
      } else {
        emit('transcript', { id: inputTranscriptId, role: 'user', text: scrub(inputTranscriptText), final: false });
      }
    }

    // Server-side interruption acknowledgement
    if (sc.interrupted) {
      outputTranscriptId = null;
      outputTranscriptText = '';
      setState(cfg().live.silent_mode ? 'idle' : 'listening', 'interrupted');
      return;
    }

    // Model turn parts (audio + text)
    const parts = sc.modelTurn?.parts;
    if (Array.isArray(parts)) {
      finalizeInputTranscriptIfNeeded();
      if (!turnStartedAt) turnStartedAt = now();
      const silent = Boolean(cfg().live?.silent_mode);

      for (const part of parts) {
        if (!part) continue;
        if (part.inlineData && typeof part.inlineData.data === 'string') {
          const mime = String(part.inlineData.mimeType || '');
          if (mime.startsWith('audio/')) {
            if (!silent) {
              if (state !== 'talking') setState('talking');
              const pcmOut = Buffer.from(part.inlineData.data, 'base64');
              if (pcmOut.length > 0) {
                const frame = encodeBinaryFrame({ kind: 'audio_out', rate: LIVE_OUTPUT_RATE }, pcmOut);
                sendBinary(frame);
              }
            }
          }
        }
        if (!part.thought && typeof part.text === 'string' && part.text.length > 0) {
          if (!outputTranscriptId) outputTranscriptId = crypto.randomUUID();
          outputTranscriptText += part.text;
          emit('transcript', {
            id: outputTranscriptId,
            role: 'assistant',
            text: scrub(outputTranscriptText),
            final: false,
          });
        }
      }
    }

    // Output audio transcription (provides assistant text when modality is AUDIO)
    const outTr = sc.outputTranscription;
    if (outTr && typeof outTr.text === 'string' && outTr.text.length > 0) {
      if (!outputTranscriptId) outputTranscriptId = crypto.randomUUID();
      outputTranscriptText += outTr.text;
      emit('transcript', {
        id: outputTranscriptId,
        role: 'assistant',
        text: scrub(outputTranscriptText),
        final: Boolean(outTr.finished && sc.turnComplete),
      });
    }

    if (sc.turnComplete) {
      finalizeInputTranscriptIfNeeded();
      inputTranscriptId = null;
      inputTranscriptText = '';
      inputTranscriptFinalized = false;

      if (outputTranscriptText.trim()) {
        const finalId = outputTranscriptId || crypto.randomUUID();
        const finalText = scrub(outputTranscriptText.trim());
        const timelineId = memory?.appendTimeline({ role: 'assistant', text: finalText });
        emit('transcript', {
          id: finalId,
          role: 'assistant',
          text: finalText,
          final: true,
          ...(timelineId ? { timelineId } : {}),
        });
      }
      outputTranscriptId = null;
      outputTranscriptText = '';

      // Record turn telemetry
      const latencyMs = turnStartedAt ? Math.max(0, now() - turnStartedAt) : 0;
      turnStartedAt = null;
      if (telemetry) {
        const inTok = Number(lastTurnUsage?.promptTokenCount) || 0;
        const outTok = Number(lastTurnUsage?.responseTokenCount ?? lastTurnUsage?.candidatesTokenCount) || 0;
        telemetry.recordCall({
          provider: 'gemini',
          model: cfg()?.live?.model || 'unknown',
          keySlot: activeKeySlot,
          callType: 'live',
          inputTokens: inTok,
          outputTokens: outTok,
          latencyMs,
          status: 'ok',
        });
      }
      lastTurnUsage = null;

      if (!dictating) {
        setState('idle');
      }
    }
  }

  // ---- Connection Lifecycle, Resumption & Backoff ----

  function buildSetupConfig(currentCfg, handleToUse) {
    const coreMemories = memory ? memory.coreMemories() : [];
    const systemPrompt = persona.buildDynamicSystemPrompt({
      category: persona.getCategory?.() ?? null,
      mode: persona.getMode?.() ?? 'casual',
      memories: coreMemories,
      hints: persona.getTraceHints?.() ?? [],
      routingHints: persona.getActiveRoutingHints?.() ?? [],
    });

    const silent = Boolean(currentCfg?.live?.silent_mode);
    const useTextModality = silent && capabilities.textModality;
    const modality = useTextModality ? 'TEXT' : 'AUDIO';
    const declarations = tools ? tools.getDeclarations({ nonBlocking: capabilities.nonBlocking }) : [];

    const setup = {
      responseModalities: [modality],
      systemInstruction: systemPrompt,
    };

    if (!useTextModality && currentCfg?.live?.voice) {
      setup.speechConfig = {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName: currentCfg.live.voice },
        },
      };
    }

    if (declarations.length > 0) {
      setup.tools = [{ functionDeclarations: declarations }];
    }

    if (capabilities.transcription) {
      setup.inputAudioTranscription = {};
      if (!useTextModality) {
        setup.outputAudioTranscription = {};
      }
    }

    if (capabilities.sessionResumption) {
      setup.sessionResumption = handleToUse ? { handle: handleToUse } : {};
    }

    if (capabilities.contextCompression) {
      setup.contextWindowCompression = { slidingWindow: {} };
    }

    return { setup, modality };
  }

  async function openSessionWithFallbacks(candidate) {
    const currentCfg = cfg();
    const model = String(currentCfg?.live?.model || '').trim();
    if (!model) {
      const err = new Error('live_model_unconfigured');
      err.code = 'MODEL_UNCONFIGURED';
      throw err;
    }

    // Up to 4 progressive capability fallback attempts on the same key if setup is rejected.
    for (let step = 0; step < 4; step += 1) {
      const handleToUse = capabilities.sessionResumption ? resumptionHandle : null;
      const { setup, modality } = buildSetupConfig(currentCfg, handleToUse);

      let socketRef = null;
      try {
        const connected = await transportConnect({
          apiKey: candidate.key,
          model,
          config: setup,
          callbacks: {
            onopen: () => {},
            onmessage: (msg) => handleServerMessage(msg),
            onerror: (event) => {
              const errMsg = event?.message || event?.error?.message || 'live_socket_error';
              log.warn(`live socket error: ${errMsg}`);
            },
            onclose: (event) => {
              if (socketRef && session === socketRef) {
                session = null;
                if (!intentionalClose && !stopped) {
                  const reason = event?.reason || `code_${event?.code ?? 1006}`;
                  scheduleReconnect(reason);
                }
              }
            },
          },
        });
        socketRef = connected;
        return { connected, modality, usedResumptionHandle: Boolean(handleToUse) };
      } catch (err) {
        if (!isSetupCapabilityError(err)) throw err;

        if (resumptionHandle) {
          log.warn(`resumption handle rejected (${err.message}); falling back to warm-seeded session`);
          resumptionHandle = null;
          pendingWarmSeed = true;
          continue;
        }
        if (currentCfg?.live?.silent_mode && capabilities.textModality) {
          log.warn(`TEXT modality rejected by model (${err.message}); using AUDIO modality with output suppression`);
          capabilities.textModality = false;
          continue;
        }
        if (capabilities.contextCompression || capabilities.sessionResumption || capabilities.nonBlocking) {
          log.warn(`advanced Live setup rejected (${err.message}); falling back to baseline setup`);
          capabilities.contextCompression = false;
          capabilities.sessionResumption = false;
          capabilities.nonBlocking = false;
          pendingWarmSeed = true;
          continue;
        }
        if (capabilities.transcription) {
          capabilities.transcription = false;
          continue;
        }
        throw err;
      }
    }
    throw new Error('live_setup_fallback_exhausted');
  }

  async function ensureConnected() {
    if (stopped) throw new Error('live_stopped');
    if (session) return session;
    if (connectPromise) return connectPromise;

    if (!keyPool || !keyPool.hasKeys()) {
      emit('error', { code: 'no_api_key', message: 'Add a Gemini API key in Settings to use Live.' });
      const err = new Error('no_api_key');
      err.code = 'NO_API_KEY';
      throw err;
    }

    connectPromise = (async () => {
      const hadHandle = Boolean(resumptionHandle);
      const { slot, result } = await keyPool.runWithRotation((candidate) => openSessionWithFallbacks(candidate));
      if (stopped) {
        try {
          result.connected.close();
        } catch {
          /* ignore */
        }
        throw new Error('live_stopped');
      }

      session = result.connected;
      sessionModality = result.modality;
      activeKeySlot = slot;
      intentionalClose = false;
      reconnectAttempts = 0;
      injectedIdsSet = new Set();
      touchActivity();

      // Seed fresh session when resumption wasn't used (or failed) and history exists.
      if ((!result.usedResumptionHandle && (!capabilities.sessionResumption || pendingWarmSeed)) || (pendingWarmSeed && !hadHandle)) {
        const seed = buildWarmSeedText();
        pendingWarmSeed = false;
        if (seed) {
          deferredContextQueue.unshift({ kind: 'context', text: seed, turnComplete: false });
        }
      } else {
        pendingWarmSeed = false;
      }

      flushPrerollToQueue();
      if (!dictating && state !== 'thinking' && state !== 'talking' && state !== 'listening') {
        setState('idle');
      }
      await drainQueue();
      return session;
    })();

    try {
      return await connectPromise;
    } finally {
      connectPromise = null;
    }
  }

  function closeCurrentSession() {
    if (!session) return;
    const current = session;
    session = null;
    intentionalClose = true;
    try {
      current.close();
    } catch {
      /* ignore */
    }
  }

  async function proactiveReconnect(reason = 'go_away') {
    if (stopped) return;
    closeCurrentSession();
    try {
      await ensureConnected();
    } catch (err) {
      log.warn(`proactive reconnect (${reason}) failed: ${err.message}`);
      scheduleReconnect(reason);
    }
  }

  function clearReconnectTimer() {
    if (reconnectTimer !== null) {
      clearTimer(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function scheduleReconnect(reason = 'disconnected') {
    if (stopped || reconnectTimer !== null) return;
    clearIdleTimer();

    if (reconnectAttempts >= maxReconnectAttempts) {
      setState('offline', 'reconnect_exhausted');
      return;
    }

    const delay = reconnectDelayMs(reconnectAttempts);
    reconnectAttempts += 1;
    setState('reconnecting', reason);

    reconnectTimer = setTimer(async () => {
      reconnectTimer = null;
      if (stopped) return;
      try {
        await ensureConnected();
      } catch (err) {
        log.warn(`reconnect attempt ${reconnectAttempts}/${maxReconnectAttempts} failed: ${err.message}`);
        scheduleReconnect(err.message || 'reconnect_failed');
      }
    }, delay);
    reconnectTimer?.unref?.();
  }

  function hibernate(reason = 'idle_timeout') {
    if (!session || stopped) return;
    clearIdleTimer();
    closeCurrentSession();
    setState('hibernating', reason);
  }

  // ---- Public Actions ----

  async function wake(source = 'user') {
    if (stopped) return false;
    touchActivity();

    if (source === 'dictate_down') {
      startDictation();
      return true;
    }

    if (state === 'offline' && source !== 'retry') {
      return false;
    }

    clearReconnectTimer();
    if (session) return true;

    try {
      await ensureConnected();
      return true;
    } catch (err) {
      if (err?.code !== 'NO_API_KEY') {
        scheduleReconnect(source);
      }
      return false;
    }
  }

  async function retry() {
    if (stopped) return false;
    clearReconnectTimer();
    reconnectAttempts = 0;
    setState('reconnecting', 'manual_retry');
    try {
      await ensureConnected();
      return true;
    } catch (err) {
      scheduleReconnect(err.message || 'manual_retry_failed');
      return false;
    }
  }

  async function sendText(rawText, { origin = 'user' } = {}) {
    const trimmed = String(rawText ?? '').trim();
    if (!trimmed) return false;
    if (!keyPool || !keyPool.hasKeys()) {
      emit('error', { code: 'no_api_key', message: 'Add a Gemini API key in Settings to chat.' });
      return false;
    }

    touchActivity();
    const clean = scrub(trimmed);
    const transcriptId = crypto.randomUUID();

    if (origin === 'user') {
      currentTurnTainted = false;
      const timelineId = memory?.appendTimeline({ role: 'user', text: clean });
      emit('transcript', {
        id: transcriptId,
        role: 'user',
        text: clean,
        final: true,
        ...(timelineId ? { timelineId } : {}),
      });
      maybeQueueDeltaMemory(clean);
    }

    turnStartedAt = now();
    if (state === 'offline') {
      reconnectAttempts = 0;
      clearReconnectTimer();
    }

    enqueueImmediate({ kind: 'client_turn', text: clean });
    setState('thinking');

    if (!session) {
      try {
        await ensureConnected();
      } catch (err) {
        if (err?.code !== 'NO_API_KEY') {
          emit('error', { code: 'live_connect_failed', message: scrub(err.message) });
        }
        return false;
      }
    } else {
      await drainQueue();
    }
    return true;
  }

  // ---- Dictation Mode (Context-Isolated) ----

  function startDictation() {
    if (cfg()?.dictation?.enabled === false) return false;
    touchActivity();
    dictating = true;
    dictateChunks = [];
    dictateBytes = 0;
    setState('dictating');
    return true;
  }

  async function finishDictation(reason = 'dictate_up') {
    if (!dictating && dictateBytes === 0) return null;
    if (dictateFinalizing) return dictateFinalizing;

    dictating = false;
    const totalBytes = dictateBytes;
    const pcm = totalBytes > 0 ? Buffer.concat(dictateChunks, totalBytes) : Buffer.alloc(0);
    dictateChunks = [];
    dictateBytes = 0;

    if (pcm.length === 0) {
      setState('idle', reason);
      return { text: '', pasted: false };
    }

    dictateFinalizing = (async () => {
      const startedAt = now();
      const currentCfg = cfg();
      const model = String(currentCfg?.brain?.gemini_model || currentCfg?.live?.model || '').trim();
      const wavBuffer = buildWavBuffer(pcm, LIVE_INPUT_RATE);

      try {
        const { slot, result } = await keyPool.runWithRotation(({ key }) =>
          transcribeAudio({ apiKey: key, model, wavBuffer }),
        );

        let text = String(result?.text ?? '').trim();
        if (currentCfg?.dictation?.strip_fillers !== false) {
          text = stripFillers(text);
        }
        text = scrub(text);

        const latencyMs = Math.max(0, now() - startedAt);
        telemetry?.recordCall({
          provider: 'gemini',
          model: model || 'unknown',
          keySlot: slot,
          callType: 'dictation',
          inputTokens: Number(result?.inputTokens) || 0,
          outputTokens: Number(result?.outputTokens) || 0,
          latencyMs,
          status: 'ok',
        });

        const id = crypto.randomUUID();
        emit('transcript', { id, role: 'dictation', text, final: true });

        let pasteResult = { ok: false, skipped: true };
        if (text) {
          pasteResult = await native.pasteText(text);
        }
        setState('idle');
        return { id, text, pasteResult };
      } catch (err) {
        const latencyMs = Math.max(0, now() - startedAt);
        telemetry?.recordCall({
          provider: 'gemini',
          model: model || 'unknown',
          keySlot: null,
          callType: 'dictation',
          inputTokens: 0,
          outputTokens: 0,
          latencyMs,
          status: 'error',
          errorCode: String(err?.status ?? err?.code ?? 'ERROR'),
        });
        emit('error', { code: 'dictation_failed', message: scrub(err?.message || 'Dictation failed') });
        setState('idle');
        return { text: '', error: err?.message };
      } finally {
        dictateFinalizing = null;
      }
    })();

    return dictateFinalizing;
  }

  function handleDictateAudio(pcm) {
    if (cfg()?.dictation?.enabled === false) return;
    if (!dictating) startDictation();
    const remaining = MAX_DICTATE_BYTES - dictateBytes;
    if (remaining <= 0) {
      void finishDictation('buffer_cap');
      return;
    }
    const slice = pcm.length > remaining ? pcm.subarray(0, remaining) : pcm;
    dictateChunks.push(slice);
    dictateBytes += slice.length;
    if (dictateBytes >= MAX_DICTATE_BYTES) {
      void finishDictation('buffer_cap');
    }
  }

  // ---- Conversational Audio Input ----

  function handleAudioIn(payload, header = {}) {
    const pcm = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || []);
    if (pcm.length === 0) return;

    const target = header.target || (dictating || cfg()?.live?.listen_mode === 'dictate' ? 'dictate' : 'live');
    if (target === 'dictate') {
      handleDictateAudio(pcm);
      if (header.eof === true) {
        void finishDictation('dictate_eof');
      }
      return;
    }

    // Silent Companion Mode & Mute pause room/mic listening
    if (muted || cfg()?.live?.silent_mode) return;

    touchActivity();

    if (!session || state === 'hibernating' || state === 'reconnecting') {
      appendPreroll(pcm);
      if (state === 'hibernating' || (state === 'idle' && !connectPromise)) {
        void wake('audio_in');
      }
      return;
    }

    if (state === 'idle') setState('listening');
    enqueueImmediate({ kind: 'audio', pcm });
    if (header.eof === true) {
      enqueueImmediate({ kind: 'audio_end' });
    }
  }

  function endAudioStream() {
    if (dictating) {
      void finishDictation('dictate_up');
      return;
    }
    if (session) {
      enqueueImmediate({ kind: 'audio_end' });
    }
  }

  function handleVideoFrame(jpegPayload) {
    if (!session || stopped) return false;
    const jpeg = Buffer.isBuffer(jpegPayload) ? jpegPayload : Buffer.from(jpegPayload || []);
    if (jpeg.length === 0) return false;
    // Keep at most one unsent video frame in the immediate queue (never buffer frame history).
    for (let i = immediateQueue.length - 1; i >= 0; i -= 1) {
      if (immediateQueue[i].kind === 'video') immediateQueue.splice(i, 1);
    }
    enqueueImmediate({ kind: 'video', jpeg });
    return true;
  }

  function setSilentMode(enabled) {
    const value = Boolean(enabled);
    emit('silent_mode', { enabled: value });
    if (value) {
      clearPreroll();
      if (state === 'listening' || state === 'talking') {
        setState('idle', 'silent_mode');
      }
    } else if (session && sessionModality === 'TEXT' && (state === 'idle' || state === 'listening')) {
      // Reconnect cleanly so AUDIO output modality is restored for voice replies.
      void proactiveReconnect('silent_mode_off');
    }
  }

  function setMute(value) {
    muted = Boolean(value);
    if (muted) {
      clearPreroll();
      if (state === 'listening') setState('idle', 'muted');
    }
  }

  function interrupt(reason = 'interrupted') {
    touchActivity();
    for (const [, controller] of pendingToolCalls) {
      controller.abort(new Error(reason));
    }
    pendingToolCalls.clear();
    outputTranscriptId = null;
    outputTranscriptText = '';

    if (session && (state === 'talking' || state === 'thinking')) {
      // A clientContent message without turns interrupts active server generation cleanly.
      enqueueImmediate({ kind: 'interrupt_turn' });
    }

    const nextState = cfg()?.live?.silent_mode ? 'idle' : 'listening';
    setState(nextState, 'interrupted');
  }

  function abortAll(reason = 'emergency_stop') {
    clearReconnectTimer();
    clearIdleTimer();
    for (const [, controller] of pendingToolCalls) {
      controller.abort(new Error(reason));
    }
    pendingToolCalls.clear();
    clearPreroll();
    dictating = false;
    dictateChunks = [];
    dictateBytes = 0;
    immediateQueue.length = 0;
    deferredContextQueue.length = 0;
    outputTranscriptId = null;
    outputTranscriptText = '';
    inputTranscriptId = null;
    inputTranscriptText = '';
    muted = true;
    closeCurrentSession();
    setState('idle', reason);
  }

  async function close() {
    stopped = true;
    abortAll('shutdown');
  }

  return {
    getState: () => state,
    getResumptionHandle: () => resumptionHandle,
    getCapabilities: () => ({ ...capabilities }),
    isConnected: () => Boolean(session),
    isMuted: () => muted,
    wake,
    retry,
    hibernate,
    sendText,
    handleAudioIn,
    handleVideoFrame,
    endAudioStream,
    startDictation,
    finishDictation,
    enqueueContext: enqueueDeferredContext,
    setSilentMode,
    setMute,
    interrupt,
    abortAll,
    close,
  };
}

module.exports = {
  LIVE_INPUT_RATE,
  LIVE_OUTPUT_RATE,
  MAX_PREROLL_BYTES,
  MAX_DICTATE_BYTES,
  reconnectDelayMs,
  buildWavBuffer,
  stripFillers,
  createLiveGateway,
};
