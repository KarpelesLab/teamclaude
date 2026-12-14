// What `teamclaude run --codex` hands the Codex CLI so its turns reach the pool.
// Pure and side-effect free, like claude-env.js, so it can be unit-tested; the
// caller resolves the port, the route, the CA path and the pin.
import { encodePinComponent, mergeNoProxy, validPort } from './claude-env.js';

/** The `model_providers` entry the base-URL route defines (docs/accounts.md). */
export const CODEX_PROVIDER_ID = 'teamclaude';

/**
 * The arguments and environment for one Codex launch.
 *
 * Two routes, the same two `run` has for Claude Code:
 *
 * - `mitm`: proxy variables plus the CA. Codex is a Rust binary and never reads
 *   NODE_EXTRA_CA_CERTS; CODEX_CA_CERTIFICATE is the variable it adds a root
 *   from (observed with codex-cli 0.156, #492). The pin rides in the proxy
 *   URL's userinfo, as it does for claude.
 * - `base-url`: `-c` overrides that define the provider docs/accounts.md has
 *   the operator write into ~/.codex/config.toml, for this launch only. Nothing
 *   on disk changes. OPENAI_BASE_URL is not an option: a ChatGPT-authenticated
 *   Codex ignores it. The pin is the `/tc-acct/` prefix.
 *
 * The override values are bare, not TOML-quoted: Codex reads a `-c` value that
 * does not parse as TOML as a literal string, which a URL and these two words
 * never do, and a bare value survives the Windows shell that quotes would not.
 *
 * @param {Object} opts
 * @param {unknown} opts.port
 * @param {'mitm'|'base-url'} opts.route
 * @param {string|null} [opts.caPath]
 * @param {string|null} [opts.account]  the TC_ACCT pin
 * @param {string} [opts.proxyApiKey]
 * @param {Array<string|null|undefined>} [opts.inheritedNoProxy]
 * @returns {{ args: string[], env: Record<string, string> }}
 *   `args` go before the caller's own Codex arguments; `env` is merged over the
 *   child's environment
 */
export function buildCodexLaunch({ port, route, caPath = null, account = null, proxyApiKey = '', inheritedNoProxy = [] }) {
  port = validPort(port);
  const pin = (account || '').trim();

  if (route === 'mitm') {
    const userinfo = pin ? `${encodePinComponent(pin)}:${encodePinComponent(proxyApiKey || '')}@` : '';
    const proxyUrl = `http://${userinfo}127.0.0.1:${port}`;
    const noProxy = mergeNoProxy(...inheritedNoProxy);
    /** @type {Record<string, string>} */
    const env = {
      HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, https_proxy: proxyUrl, http_proxy: proxyUrl,
      NO_PROXY: noProxy, no_proxy: noProxy,
    };
    if (caPath) {
      env.CODEX_CA_CERTIFICATE = caPath;
      // For the Node tools Codex spawns, which follow the same proxy variables.
      env.NODE_EXTRA_CA_CERTS = caPath;
    }
    return { args: [], env };
  }

  const prefix = pin ? `/tc-acct/${encodePinComponent(pin)}` : '';
  const p = `model_providers.${CODEX_PROVIDER_ID}`;
  return {
    args: [
      '-c', `${p}.name=${CODEX_PROVIDER_ID}`,
      '-c', `${p}.base_url=http://127.0.0.1:${port}${prefix}/backend-api/codex`,
      '-c', `${p}.wire_api=responses`,
      '-c', `model_provider=${CODEX_PROVIDER_ID}`,
    ],
    env: {},
  };
}
