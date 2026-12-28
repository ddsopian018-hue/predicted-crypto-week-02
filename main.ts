/*
 * Sandbox entrypoint for predicted-crypto-week-02 (Node 22, stdlib only).
 * Offline, no secrets: copies PREDICTED.json sitting next to this file
 * (or in MAKEFUN_BOT_DIR when the grader sets it) into MAKEFUN_OUTPUT_DIR,
 * falling back to /output. Byte-identical copy, deterministic.
 */
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const outputDir: string = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const here: string = dirname(fileURLToPath(import.meta.url));
const candidates: string[] = [
  ...(process.env.MAKEFUN_BOT_DIR ? [join(process.env.MAKEFUN_BOT_DIR, 'PREDICTED.json')] : []),
  join(here, 'PREDICTED.json'),
  join(process.cwd(), 'PREDICTED.json'),
];
const source: string | undefined = candidates.find((p: string) => existsSync(p));

if (!source) {
  console.error(`PREDICTED.json not found in: ${candidates.join(', ')}`);
  process.exit(1);
}
mkdirSync(outputDir, { recursive: true });
/* Plain file copy: output bytes equal input bytes on every run. */
copyFileSync(source, join(outputDir, 'PREDICTED.json'));
