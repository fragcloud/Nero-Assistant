'use strict';

/**
 * CLI WS client for verifying the server before the UI exists (Session 1 §4.4).
 *
 * Usage: node scripts/dev-client.js
 * Commands: text <msg> | confirm <id> <nonce> approve|reject | stop | silent on|off | help | quit
 */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const WebSocket = require('ws');
const paths = require('../server/paths');
const { decodeBinaryFrame, encodeBinaryFrame } = require('../server/events');

function loadRuntime() {
  const candidates = [paths.RUNTIME_PATH, path.join(paths.ROOT, 'runtime.json')];
  for (const file of candidates) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      /* try next */
    }
  }
  return null;
}

function main() {
  const runtime = loadRuntime();
  if (!runtime || !runtime.port) {
    console.error(`No runtime.json found. Start the server first (npm start). Looked in: ${paths.RUNTIME_PATH}`);
    process.exit(1);
  }

  const url = `ws://127.0.0.1:${runtime.port}/ws`;
  const ws = new WebSocket(url);
  const started = Date.now();

  const print = (direction, text) => {
    const stamp = new Date().toISOString().slice(11, 23);
    console.log(`${stamp} ${direction} ${text}`);
  };

  ws.on('open', () => {
    print('→', `connected ${url}`);
    ws.send(JSON.stringify({ type: 'hello', session: runtime.session_token, clientVersion: 'dev-client' }));
  });

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      const decoded = decodeBinaryFrame(data);
      if (decoded.ok) {
        print('←', `[binary ${decoded.header.kind} rate=${decoded.header.rate} bytes=${decoded.payload.length}]`);
      } else {
        print('←', `(malformed binary frame, ${data.length} bytes: ${decoded.reason})`);
      }
      return;
    }
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      print('←', `(non-JSON frame, ${data.length} bytes)`);
      return;
    }
    print('←', JSON.stringify(message));
  });

  ws.on('close', (code, reason) => {
    print('✕', `closed ${code} ${reason || ''}`.trim());
    process.exit(0);
  });

  ws.on('error', (err) => {
    print('!', err.message);
  });

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'nero> ' });
  rl.prompt();

  const send = (payload) => ws.send(JSON.stringify(payload));

  rl.on('line', (line) => {
    const [command, ...rest] = line.trim().split(/\s+/);
    switch (command) {
      case '':
        break;
      case 'text':
        send({ type: 'text', text: rest.join(' ') });
        break;
      case 'confirm':
        send({
          type: 'confirm_response',
          id: rest[0],
          nonce: rest[1],
          decision: rest[2] === 'reject' ? 'reject' : 'approve',
          ...(rest[3] === 'allow' ? { allowRule: true } : {}),
        });
        break;
      case 'suggest': {
        const suggestionId = rest[0] || '';
        const kind = suggestionId.split(':')[0];
        send({
          type: 'suggestion_response',
          id: suggestionId,
          kind: ['routine', 'habit', 'persona', 'routing'].includes(kind) ? kind : 'routine',
          decision: rest[1] === 'reject' ? 'reject' : 'accept',
        });
        break;
      }
      case 'screen':
        send({ type: 'toggle_screen_share', value: rest[0] === 'on' });
        break;
      case 'stop':
        send({ type: 'emergency_stop' });
        break;
      case 'silent':
        send({ type: 'set_silent_mode', value: rest[0] === 'on' });
        break;
      case 'interrupt':
        send({ type: 'interrupt' });
        break;
      case 'dictate-test': {
        // Sends 0.2s of silent 16kHz PCM16 tagged `target: "dictate", eof: true` to exercise dictation pipeline.
        const pcm = Buffer.alloc(16000 * 2 * 0.2);
        ws.send(encodeBinaryFrame({ kind: 'audio_in', rate: 16000, target: 'dictate', eof: true }, pcm), { binary: true });
        break;
      }
      case 'help':
        console.log(
          'text <msg> | confirm <id> <nonce> approve|reject [allow] | suggest <kind:id> accept|reject | screen on|off | interrupt | dictate-test | stop | silent on|off | quit',
        );
        break;
      case 'quit':
      case 'exit':
        ws.close();
        return;
      default:
        console.log(`unknown command: ${command} (type "help")`);
    }
    rl.prompt();
  });

  rl.on('close', () => {
    ws.close();
  });

  process.on('SIGINT', () => {
    print('!', `interrupted after ${Date.now() - started}ms`);
    ws.close();
  });
}

main();