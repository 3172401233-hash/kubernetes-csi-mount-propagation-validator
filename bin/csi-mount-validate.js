#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { validate } from '../src/validator.js';

async function readInput(arg) {
  if (arg && arg !== '-') return readFileSync(arg, 'utf8');
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

const arg = process.argv[2];
if (!arg) {
  console.error('usage: node bin/csi-mount-validate.js <input.json | ->');
  process.exit(2);
}

let spec;
try {
  spec = JSON.parse(await readInput(arg));
} catch (err) {
  console.error(`failed to read input: ${err.message}`);
  process.exit(2);
}

const report = validate(spec);
console.log(JSON.stringify(report, null, 2));

if (report.errorMounts.length > 0 || report.leakedPaths.length > 0) {
  process.exitCode = 1;
}
