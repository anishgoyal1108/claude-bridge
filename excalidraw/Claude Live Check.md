/*
Claude Live Check — pin this to the Excalidraw tools panel for a one-tap lecture check.

Thin wrapper: the work lives in the Claude Canvas plugin (.obsidian/plugins/claude-bridge),
which captures what is on screen, sends it through claude-bridge to a tool-free Claude
session, and shows only egregious maths/logic errors as short questions in a side panel,
with translucent highlights on the canvas. Tap again after fixing: the follow-up is
incremental over the same conversation.

Configure the bridge URL and model in Settings → Claude Canvas.
```js*/

const plugin = ea.plugin.app.plugins.plugins["claude-bridge"];
if (!plugin || typeof plugin.liveCheck !== "function") {
  new Notice("Claude Canvas plugin is not enabled (or is too old for Live check).", 6000);
  return;
}
await plugin.liveCheck(ea.targetView);
