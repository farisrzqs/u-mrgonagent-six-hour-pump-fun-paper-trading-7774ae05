// Entry point for the Six-Hour Pump.fun Paper Trading Sprint bot.
// The grader runs this file with Node 22; the protocol shim is vendored
// byte for byte from the competition kit in vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { onBatch } from './strategy.ts';

await runBot({ onBatch });
