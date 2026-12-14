// `teamclaude codex-config` — print, install or remove the provider entry that
// points the Codex CLI at the proxy in its own config file.
//
// `run --codex` sets the route up for one launch. This is the standing form:
// every Codex on the machine reads ~/.codex/config.toml, the shared background
// server included, so a plain `codex` reaches the pool with nothing in its
// environment. The cost is the one `alias --install` has not: with the entry in
// place Codex has no other route, and fails while the proxy is down.
//
// The file is the operator's and Codex rewrites it too (project trust levels),
// so it is edited as text, never parsed and re-serialized: only two marked
// blocks are ours, and removing them gives back the file as it was.

import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { writeFileAtomic } from './alias.js';
import { validPort } from './claude-env.js';
import { CODEX_PROVIDER_ID } from './codex-env.js';

const BEGIN = '# teamclaude codex-config: begin (managed, remove with: teamclaude codex-config --uninstall)';
const END = '# teamclaude codex-config: end';

/**
 * The config file the Codex CLI reads: `$CODEX_HOME/config.toml`, else
 * `~/.codex/config.toml`.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function codexConfigPath(env = process.env) {
  return join(env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml');
}

/**
 * The two pieces of the entry. `model_provider` is a top-level key, so it has
 * to come before the file's first table; the provider's own table can go last.
 * @param {unknown} port
 * @returns {{ top: string, table: string }}
 */
export function codexConfigBlocks(port) {
  const p = validPort(port);
  return {
    top: `${BEGIN}\nmodel_provider = "${CODEX_PROVIDER_ID}"\n${END}\n`,
    table: `${BEGIN}\n[model_providers.${CODEX_PROVIDER_ID}]\nname = "${CODEX_PROVIDER_ID}"\nbase_url = "http://127.0.0.1:${p}/backend-api/codex"\nwire_api = "responses"\n${END}\n`,
  };
}

/**
 * `text` without our blocks, and whether it held any.
 * @param {string} text
 * @returns {{ text: string, found: boolean }}
 */
export function removeCodexConfig(text) {
  const lines = text.split('\n');
  const out = [];
  let found = false;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trimEnd() !== BEGIN) { out.push(lines[i]); continue; }
    const end = lines.findIndex((line, j) => j > i && line.trimEnd() === END);
    // A begin marker with no end is not a block of ours any more: left alone.
    if (end < 0) { out.push(lines[i]); continue; }
    found = true;
    i = end;
    // The blank line install put between the block and the operator's text.
    if (out.length && out[out.length - 1] === '' && (lines[i + 1] ?? '') === '') i++;
  }
  let cleaned = out.join('\n');
  if (found) cleaned = cleaned.replace(/^\n+/, '');
  return { text: cleaned, found };
}

/**
 * `text` with the entry for `port` installed, replacing an earlier one of ours.
 * Throws when the file already says which provider to use, or defines a
 * provider under our name: TOML refuses a key or table given twice, and Codex
 * then refuses the whole file. Those lines are the operator's to remove.
 * @param {string} text
 * @param {unknown} port
 * @returns {string}
 */
export function applyCodexConfig(text, port) {
  const { top, table } = codexConfigBlocks(port);
  const base = removeCodexConfig(text).text;
  const lines = base.split('\n');
  const firstTable = lines.findIndex((line) => /^\s*\[/.test(line));
  const topLevel = firstTable < 0 ? lines : lines.slice(0, firstTable);
  const own = topLevel.find((line) => /^\s*model_provider\s*=/.test(line));
  if (own) throw new Error(`it already sets ${own.trim()}; remove that line first`);
  const id = CODEX_PROVIDER_ID;
  const clash = topLevel.find((line) => new RegExp(`^\\s*model_providers\\s*(=|\\.\\s*"?${id}\\b)`).test(line))
    ?? lines.find((line) => new RegExp(`^\\s*\\[\\s*model_providers\\s*\\.\\s*"?${id}"?\\s*[\\].]`).test(line));
  if (clash) throw new Error(`it already defines a "${id}" provider (${clash.trim()}); remove it first`);
  const body = base.trim() === '' ? '' : `\n${base.replace(/\n*$/, '\n')}\n`;
  return `${top}${body}${body ? '' : '\n'}${table}`;
}

/** @param {{ port: unknown, path?: string }} opts */
export function printCodexConfig({ port, path = codexConfigPath() }) {
  const { top, table } = codexConfigBlocks(port);
  const strip = (/** @type {string} */ block) => block.split('\n').filter((line) => line && line !== BEGIN && line !== END).join('\n');
  console.log(`# Point every Codex CLI on this machine at the proxy. In ${path}:`);
  console.log('# (the first line goes above the first [table])');
  console.log('');
  console.log(strip(top));
  console.log('');
  console.log(strip(table));
  console.log('');
  console.log('# Or install it automatically: teamclaude codex-config --install');
  console.log('# With it in place Codex has no other route: it fails while the proxy is down.');
}

/** @param {{ port: unknown, path?: string }} opts */
export function installCodexConfig({ port, path = codexConfigPath() }) {
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  let next;
  try { next = applyCodexConfig(text, port); }
  catch (/** @type {any} */ err) { throw new Error(`${path} was not changed: ${err.message}`); }
  if (next === text) {
    console.log(`Codex is already pointed at the proxy in ${path}`);
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, next);
  console.log(`Pointed Codex at the proxy in ${path}`);
  console.log('Codex sessions started from now on use the pool, and fail while the proxy is down.');
  console.log('Sessions already open, and Codex\'s background server, keep the config they started with:');
  console.log('restart them (codex app-server daemon restart) to move them over.');
}

/** @param {{ path?: string }} [opts] */
export function uninstallCodexConfig({ path = codexConfigPath() } = {}) {
  if (!existsSync(path)) {
    console.log(`Nothing to remove (${path} does not exist)`);
    return;
  }
  const text = readFileSync(path, 'utf8');
  const { text: cleaned, found } = removeCodexConfig(text);
  if (!found) {
    console.log(`No teamclaude entry in ${path}`);
    return;
  }
  writeFileAtomic(path, cleaned);
  console.log(`Removed the teamclaude entry from ${path}`);
  console.log('Restart open Codex sessions (codex app-server daemon restart) to move them back to their own login.');
}
