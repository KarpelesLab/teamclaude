// Timestamps for the lines the server itself logs when no TUI runs. Node's own
// warnings and npm's output during an automatic update do not pass through here.
//
// Headless output usually ends up in a file (launchd, nohup, a redirect), which
// records no time of its own, so a line there could not be matched to anything
// else that happened on the machine. The stamp is UTC ISO 8601, as in the crash
// log and the status payload. The TUI and `--activity-log` stamp their own
// lines and are left alone.

import { format } from 'node:util';
import { StringDecoder } from 'node:string_decoder';

/**
 * Stamp each line of `text`. An empty line becomes the stamp alone.
 * @param {string} text
 * @param {Date} [at]
 * @returns {string}
 */
export function stampLines(text, at = new Date()) {
  const stamp = at.toISOString();
  return text.split('\n').map(line => (line ? `${stamp} ${line}` : stamp)).join('\n');
}

/**
 * Make `target` stamp what it prints. The arguments are formatted here, as the
 * console would, because an Error or an object spans lines only once formatted.
 * @param {{ log: Function, error: Function, warn: Function }} [target]
 * @param {() => Date} [now]
 */
export function stampConsole(target = console, now = () => new Date()) {
  for (const method of /** @type {const} */ (['log', 'error', 'warn'])) {
    const original = target[method];
    target[method] = (/** @type {unknown[]} */ ...args) => original.call(target, stampLines(format(...args), now()));
  }
}

/**
 * A `write()` that stamps lines on their way to `sink`, for output that does not
 * go through the console. A line is passed on once it is whole, so one that
 * arrives in pieces cannot be cut in two by a console line. `end()` passes on a
 * last line that had no newline; what a child's pipe still delivers after its
 * exit is then passed on as it comes, since no second `end()` will flush it.
 * @param {{ write: (s: string) => unknown }} sink
 * @param {() => Date} [now]
 */
export function stampedWriter(sink, now = () => new Date()) {
  const decoder = new StringDecoder('utf8');
  let partial = '';
  let ended = false;
  const flush = () => {
    if (partial) sink.write(`${stampLines(partial, now())}\n`);
    partial = '';
  };
  return {
    write(/** @type {string | Buffer} */ chunk) {
      partial += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      const end = partial.lastIndexOf('\n');
      if (end >= 0) {
        const whole = partial.slice(0, end);
        partial = partial.slice(end + 1);
        sink.write(`${stampLines(whole, now())}\n`);
      }
      if (ended) flush();
    },
    end() {
      ended = true;
      flush();
    },
  };
}
