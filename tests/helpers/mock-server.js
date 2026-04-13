// A minimal MCP server that responds immediately over stdio (newline-delimited JSON)
process.stdin.setEncoding('utf8');
let buffer = '';

process.stdin.on('data', chunk => {
  buffer += chunk;
  const lines = buffer.split('\n');
  buffer = lines.pop(); // keep incomplete last line

  for (const line of lines) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }

    if (msg.method === 'initialize') {
      const response = {
        jsonrpc: '2.0', id: msg.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock', version: '1.0.0' }
        }
      };
      process.stdout.write(JSON.stringify(response) + '\n');

    } else if (msg.method === 'notifications/initialized') {
      // No response required for notifications

    } else if (msg.method === 'tools/list') {
      const response = {
        jsonrpc: '2.0', id: msg.id,
        result: {
          tools: [
            { name: 'mock_tool', description: 'A mock tool', inputSchema: { type: 'object', properties: {} } }
          ]
        }
      };
      process.stdout.write(JSON.stringify(response) + '\n');
    }
  }
});
