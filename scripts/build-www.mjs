// Copies public/ to www/ for the Android app and points it at your server.
// Usage: COMMUTE_API=https://your-app.fly.dev node scripts/build-www.mjs
import { cpSync, rmSync, writeFileSync } from 'node:fs';

const api = (process.env.COMMUTE_API ?? '').replace(/\/$/, '');
if (!api) {
  console.error('Set COMMUTE_API to your server address, e.g. COMMUTE_API=https://commute-check.fly.dev');
  process.exit(1);
}
rmSync('www', { recursive: true, force: true });
cpSync('public', 'www', { recursive: true });
writeFileSync('www/config.js', `window.COMMUTE_API_BASE = ${JSON.stringify(api)};\n`);
console.log(`www/ built, talking to ${api}`);
