// Stands in for the desktop engine in tests: the same MCP protocol over stdio,
// but it never looks at or touches the real desktop.
import { createInterface } from 'node:readline';
const picture = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5i8AAAAASUVORK5CYII=';
const text = value => ({ type: 'text', text: value });
const tools = {
  take_control: () => [text('Control acquired.')],
  list_windows: () => [text('1 windows open:\n  Test window')],
  screenshot: args => [{ type: 'image', data: process.env.MOCK_PICTURE || picture, mimeType: process.env.MOCK_MIME || 'image/png' }, text(`Screenshot of ${args.window || 'the primary screen'}`)],
  owner: () => [text(`${process.env.AGI_AGENT_OWNER} sticky=${process.env.AGI_AGENT_STICKY_ABORT}`)],
  abort: () => [text('STOP: the user pressed ESC+ESC. Abandon the task and report.')],
};
const lines = createInterface({ input: process.stdin });
lines.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  if (method === 'initialize') reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } });
  if (method === 'tools/call' && params.name !== 'hang') {
    reply({ content: tools[params.name]?.(params.arguments) ?? [text(`${params.name} ${JSON.stringify(params.arguments)}`)] });
  }
});
lines.on('close', () => process.exit(0));
