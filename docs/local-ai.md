# Local AI

TeamClaude can run models on your own machine through a managed instance of [oxinfer](https://github.com/KarpelesLab/oxinfer). When the `localAI` block is enabled, TeamClaude downloads oxinfer (or uses one you installed), launches it on a loopback port, routes the requests you choose to it, and stops it when the server stops. The same instance also serves image generation, speech and embeddings, through TeamClaude's own port and its MCP endpoint.

Nothing reaches the local instance unless you send it there. A request for a Claude model keeps going to your Claude accounts, whatever state they are in.

## Setting it up

Two pieces: the `localAI` block, which says what oxinfer runs, and an account with `"localAI": true`, which says what is routed to it.

```json
{
  "localAI": {
    "enabled": true,
    "models": {
      "qwen": "Qwen/Qwen3-8B-GGUF:Q4_K_M",
      "flux": { "source": "black-forest-labs/FLUX.1-schnell", "options": { "kind": "image" } }
    },
    "imageModel": "flux"
  },
  "accounts": [
    { "name": "primary-max", "type": "oauth", "importFrom": "~/.claude/.credentials.json" },
    {
      "name": "local",
      "type": "apikey",
      "localAI": true,
      "modelMap": { "local-qwen": "qwen" },
      "stripRequestFields": ["tools.advisor"]
    }
  ]
}
```

Then pick the model at launch, or with `/model` inside a session:

```bash
claude --model local-qwen
```

That session is served by Qwen on your machine; every other session keeps using `primary-max`. The model name the client sends (`local-qwen`) is renamed by the account's `modelMap` to the id oxinfer knows it by (`qwen`). oxinfer does not know Claude model names, so a name it is sent must be one of `localAI.models`, through `modelMap` or as it is.

The local account has no key and no `upstream` in the config: TeamClaude fills both in each time it launches oxinfer.

`stripRequestFields: ["tools.advisor"]` drops Claude Code's advisor tool, which a local model cannot run (see [`stripRequestFields`](configuration.md#fields)).

### What is routed to it

The local account serves:

- a model its `modelMap` maps. A model mapped to it is served there and nowhere else, the way the deprecated `accounts[].models` claimed a model, so mapping a Claude name works too: `"modelMap": { "claude-haiku-4-5": "qwen" }` sends every Haiku request to your machine;
- a model a [route](routing.md#model-routes) sends to it by name: `{ "name": "local", "match": ["qwen*"], "accounts": ["local"] }` serves `claude --model qwen3` locally, the name passed as it is;
- a request [pinned](routing.md#pin-a-session-to-one-account) to it.

Nothing else. A request for a model it does not map, a request that names no model, and a request for a Claude model while every Claude account is spent are never sent to it, whatever its `priority`. A route that matches a model and lists other accounts wins over the `modelMap`. `teamclaude status` shows the account as unavailable with "local AI: serves only the models its modelMap or a route sends it", which is its resting state.

When the instance cannot be started (oxinfer is missing, the download failed, it crashed and is waiting to restart), a request routed to it is answered `503` with the reason, and is not sent anywhere else.

## The `localAI` block

| Field | Description |
| --- | --- |
| `enabled` | `true` turns local AI on. Off by default |
| `version` | `"latest"` (the default): the newest published oxinfer release that has a build for this platform. Or a version such as `"0.0.36"` to pin it |
| `binary` | An absolute path to an oxinfer you installed yourself. Nothing is downloaded, and `version` is not read |
| `models` | The models oxinfer may load, by the id clients use: `"id": "source"`, or `"id": { "source": ..., "options": { ... } }`. A source is a repo id (`org/name`, or `org/name:QUANT` for one GGUF file of the repo) or an absolute path. Options are oxinfer's model options (`kind`, `max_context`, `device`, `memory_gb`, ...), numbers, booleans or text without commas, `=` or spaces. Only these models can be requested: oxinfer runs with `--no-auto-models`, so a request can never start a download of something else |
| `imageModel` | The id, among `models`, the [`generate_image`](#mcp-generate_image) tool uses |
| `memoryGb` | Memory oxinfer may give its loaded models together (`--memory-gb`); its default is 80% of RAM |
| `parallel` | Conversations each chat model runs at once (`--parallel`) |
| `idleShutdownMinutes` | oxinfer exits by itself after this many minutes with no model loaded and nothing running (default `30`, a whole number of at least `1`). See [Idle shutdown](#idle-shutdown) |
| `autoStart` | `true` (the default) starts oxinfer with the server. `false` starts it with the first request that needs it |
| `outputDir` | Where `generate_image` saves images. Default: `images` in the local-AI directory beside the config (`~/.config/teamclaude-local-ai/images`) |
| `cacheDir` | Where oxinfer keeps the models it downloads (`--cache-dir`); its default is `~/.cache/oxinfer` |
| `download` | `true` fetches every listed model when oxinfer starts (`--download`), rather than on first use |
| `hfToken` | A Hugging Face token, passed to oxinfer as `HF_TOKEN`, for gated repos. TeamClaude does not pass on an `HF_TOKEN` from its own environment |

Every field is checked when the config is read, and a block that does not pass is reported and leaves local AI off: the server itself still starts. A reload (`POST /teamclaude/reload`, or any `teamclaude` command that edits the config) applies a change by restarting the instance; turning `enabled` off, or removing the block, stops it.

## The instance

oxinfer is launched as `oxinfer serve` with an argument list built only from the fields above, never through a shell:

- on `127.0.0.1`, on a port the OS picks (`--port 0`), plain HTTP (`--no-tls`);
- with a random key made for that launch, required of every caller (`--no-local-admin`, so a process on the same machine gets no free pass either). The key is handed over in oxinfer's environment rather than on its command line, which every user on the machine can read;
- with no update checks (`--no-update-check`: TeamClaude decides which version runs), no models beyond `localAI.models` (`--no-auto-models`), and outside any oxinfer cluster it was once part of (`--no-cluster`);
- with an environment of its own: `PATH`, `HOME`, the temporary and cache directories, `OXINFER_CACHE`, `CUDA_VISIBLE_DEVICES`, the key, and `HF_TOKEN` when `hfToken` is set. None of TeamClaude's own variables or secrets.

TeamClaude waits for oxinfer to print the address it listens on, checks `GET /health`, and only then sends it anything. Requests go to it directly over loopback, never through `upstreamProxy`, sx.org or an account's `routing` proxy, which would carry its key off the machine. A request may wait up to 30 minutes for its response to start, since oxinfer loads a model inside the first request that names it.

### Idle shutdown

oxinfer is always started with `--idle-shutdown`: once no model has been loaded for `idleShutdownMinutes` (oxinfer unloads an unused model after 30 minutes of its own), it exits. An instance TeamClaude lost track of, because TeamClaude was killed or crashed, therefore does not run forever.

That exit is normal. Status shows it as stopped (idle), and the next request that needs the instance (a routed model, a [passthrough](#images-audio-and-embeddings) call, `generate_image`) starts it again and waits for it to be ready. `autoStart` only decides whether it is started with the server.

### Crashes

An exit that is not an idle shutdown is a crash: status shows the error and the last lines oxinfer printed, and the instance is restarted after a backoff of one second, doubling with each crash in a row up to five minutes. A start that fails (a missing binary, a failed download) holds further starts back the same way, and the next request after the hold tries again. Requests that arrive meanwhile are answered `503`.

The instance stops with the server, and with a reload that changes or disables `localAI`.

## Status

`teamclaude status` shows a `Local AI` line, and `GET /teamclaude/status` a `localAI` object: `state` (`stopped`, `installing`, `starting`, `running`, `error`, `disabled`), `idle` (stopped by its own idle shutdown), `pid`, `port`, `version`, `digest`, `models`, `imageModel`, and `error` with the last lines of oxinfer's output while it is in error. The key is never shown.

```bash
teamclaude local status     # the instance as the running server sees it
teamclaude local install    # download, verify and install now (--version 0.0.36 for another)
```

## Installing oxinfer

Unless `binary` is set, TeamClaude installs oxinfer itself, the first time the instance starts or with `teamclaude local install`:

1. The release is looked up through the GitHub API: the version `version` names, or for `"latest"` the newest published release that has this platform's build (builds are attached some minutes after a release is created).
2. The archive for this platform (`oxinfer-vX-linux-x86_64-static.tar.gz`, `...-linux-aarch64-static.tar.gz`, `...-macos-universal.tar.gz`, `...-windows-x86_64.zip`, `...-windows-aarch64.zip`) is downloaded over https from GitHub only, every redirect included, up to 1 GiB, into a temporary directory.
3. Its SHA-256 is compared with the `digest` GitHub recorded for the asset when it was uploaded. An asset without one is not downloaded at all, and a mismatch installs nothing.
4. Only the `oxinfer` executable is taken from the archive. An archive with an entry that is an absolute path or climbs out with `..`, or whose executable is a link, is refused whole.
5. It is installed as `teamclaude-local-ai/oxinfer/<version>/oxinfer` beside the config, mode 0755, with a record of the release digest and of the executable's own SHA-256. The executable is checked against that record each time it is launched, so one changed on disk is not run.

Once a version is installed, a start with no network uses it. A newer release replaces the older install.

### What the digest check is worth

The digest check catches a corrupted or truncated download, and one altered on the way. It does **not** protect against a compromised release: GitHub computes the digest over whatever was uploaded, so a release published by someone who took over the repository or its build would carry a matching digest. oxinfer publishes no signatures to check instead.

If that is not enough for you, install oxinfer yourself, from a build you checked or built, and set `localAI.binary` to it. TeamClaude then downloads nothing, and runs that executable exactly as described above.

## Images, audio and embeddings

TeamClaude's own port serves oxinfer's other APIs, in OpenAI's shape:

| Path | What |
| --- | --- |
| `POST /v1/images/generations` | Text to image: `model`, `prompt`, `size`, `n`, `response_format` (`b64_json`); oxinfer's `seed`, `steps`, `guidance`, `negative_prompt` |
| `POST /v1/images/edits` | Image editing (multipart) |
| `POST /v1/audio/transcriptions`, `/v1/audio/translations` | Speech to text (multipart) |
| `POST /v1/audio/speech` | Text to speech |
| `GET /v1/audio/voices?model=ID` | A speech model's voices |
| `POST /v1/embeddings` | Embeddings |

They sit behind the proxy's own authentication, exactly as `/v1/messages` does: `proxy.apiKey` or a `proxy.clientKeys` key in `x-api-key`, or a caller on this machine where [`trustLoopback`](configuration.md#fields) allows it. The request body and the headers that describe it (`Content-Type`, `Content-Length`, `Accept`) are passed on with the instance's key; your own credentials and every other header stay with TeamClaude. With local AI off they answer `503`, and nothing under these paths is ever forwarded to Anthropic.

```bash
curl -s http://localhost:3456/v1/images/generations \
  -H "x-api-key: $TEAMCLAUDE_KEY" -H 'content-type: application/json' \
  -d '{"model": "flux", "prompt": "a lighthouse at dusk", "size": "1024x1024", "response_format": "b64_json"}'
```

The `model` must be one of `localAI.models`.

## MCP: `generate_image`

With local AI on, the [MCP endpoint](usage.md#mcp-endpoint) (`proxy.mcp` set to `"read"` or `"full"`) lists a `generate_image` tool: `prompt`, and optionally `size` (`1024x1024`), `n` (1 to 4), `seed`, `steps`, `negative_prompt`. It runs `localAI.imageModel`, saves each image under `outputDir` (readable by you only), and returns the images along with the paths they were saved to. A client key may call it, as it may call `/v1/messages`. The first call after the model was unloaded waits for it to load, which can take minutes.
