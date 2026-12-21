#!/usr/bin/env node
// Loads the repository's .env (if present) without overriding variables that are already set,
// then runs the given command. Spawns pnpm through the running package manager when possible,
// so `pnpm` does not need to be on PATH (for example when invoked as `corepack pnpm`).
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const envFile = join(root, '.env');
if (existsSync(envFile)) {
  const parsed = parseEnv(readFileSync(envFile, 'utf8'));
  for (const [key, value] of Object.entries(parsed)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error('usage: run-with-env.mjs <command> [...args]');
  process.exit(2);
}

let file = command;
let fileArgs = args;
const execPath = process.env.npm_execpath;
if (command === 'pnpm' && execPath && /pnpm/i.test(execPath) && /\.(c?js)$/i.test(execPath)) {
  file = process.execPath;
  fileArgs = [execPath, ...args];
}

const child = spawn(file, fileArgs, {
  stdio: 'inherit',
  shell: file !== process.execPath && process.platform === 'win32',
  env: process.env,
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
