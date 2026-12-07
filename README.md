# claude-bridge

I wanted to ask questions about a drawing or a passage without moving it into a terminal. This keeps a local Claude CLI process behind an HTTP API, so my Obsidian canvas and reader can send text and images and continue the same conversation. The Excalidraw wrappers add Live Check and Good Question to a drawing.

You need Python 3.11 or newer and an authenticated `claude` CLI on the computer running the bridge. Install the HTTP dependencies and start it from the folder you want it to work in:

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
CLAUDE_BRIDGE_CWD="$PWD" .venv/bin/python server.py
```

The default address is `http://127.0.0.1:8765`. Set `CLAUDE_BRIDGE_CWD` to your vault or project. The included user service assumes the checkout is `~/claude-bridge`; adjust its paths and working folder before installing it. The browser console is served by the bridge.

The bridge runs the CLI with permission checks disabled. Keep the loopback binding and bearer authentication. It creates its authentication file in the user configuration directory on first use; the Obsidian clients obtain it through the bridge’s origin-checked handshake. No credentials or saved client settings are included here. Mobile clients need a private, authenticated connection to this computer that you configure yourself.

Copy each directory under `obsidian/` into your vault's `.obsidian/plugins/`, enable the plugins, and set the bridge address in their settings. The two scripts under `excalidraw/` go into the Excalidraw scripts folder. They depend on the Claude Canvas plugin; Bridge Reader is the separate reading client.

ComfyUI image generation is optional and defaults to a local server on port 8188; change `CLAUDE_BRIDGE_COMFY_URL` if yours is elsewhere. Speech is optional too: `tts.py` uses a separate Kokoro environment, configured by its environment variables. The HTTP-only install does not install model weights or GPU packages.

Clay routing is disabled by default. To use it, set `CLAUDE_BRIDGE_ENABLE_CLAY=1` and provide a routes file through `CLAUDE_BRIDGE_CLAY_ROUTES`. `clay-routes.example.json` shows the shape; replace its folders and SSH host. Without this opt-in, sessions run locally.

The tests use synthetic conversations and fake CLI and SSH executables:

```sh
.venv/bin/python tests/test_clay_rule.py
```

Screenshots still needed: Live Check highlighting an error on a sample drawing, and a Good Question result. I have left images out until those views can be captured without personal notes.
