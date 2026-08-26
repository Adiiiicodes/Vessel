// Password hashing worker — offloads bcrypt to worker thread (practice #32)
// Prevents event loop blocking during hash computation

import { parentPort } from 'node:worker_threads';
import bcrypt from 'bcrypt';

interface HashMessage {
  type: 'hash' | 'verify';
  password: string;
  hash?: string;
  rounds?: number;
}

interface WorkerResult {
  success: boolean;
  result?: string | boolean;
  error?: string;
}

parentPort?.on('message', (message: HashMessage) => { void (async () => {
  try {
    let result: string | boolean;

    if (message.type === 'hash') {
      const rounds = message.rounds ?? 12;
      result = await bcrypt.hash(message.password, rounds);
    } else if (message.type === 'verify') {
      if (!message.hash) {
        throw new Error('Hash required for verification');
      }
      result = await bcrypt.compare(message.password, message.hash);
    } else {
      throw new Error(`Unknown message type: ${String(message.type)}`);
    }

    const response: WorkerResult = { success: true, result };
    parentPort?.postMessage(response);
  } catch (err) {
    const error = err instanceof Error ? err.message : 'Unknown error';
    const response: WorkerResult = { success: false, error };
    parentPort?.postMessage(response);
  }
})(); });
