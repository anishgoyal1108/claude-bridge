/*
Claude Good Question — pin this to the Excalidraw tools panel for a one-tap question prompt
during a lecture.

Thin wrapper: the work lives in the Claude Canvas plugin (.obsidian/plugins/claude-bridge),
which captures what is on screen, adds the lecture note that embeds this drawing, sends both
through claude-bridge to a tool-free Claude session, and shows two short, open questions
worth asking the professor (where this leads, why this method, what is being assumed, an
apparent tension) in a side panel. It is not an error check — that is Claude Live Check —
and it never writes to the drawing. Tap again for two different questions.

Configure the bridge URL and model in Settings → Claude Canvas.
```js*/

const plugin = ea.plugin.app.plugins.plugins["claude-bridge"];
if (!plugin || typeof plugin.goodQuestion !== "function") {
  new Notice("Claude Canvas plugin is not enabled (or is older than 0.4.0, which added Good question).", 6000);
  return;
}
await plugin.goodQuestion(ea.targetView);
