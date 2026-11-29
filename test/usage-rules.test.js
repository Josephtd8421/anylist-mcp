import { it } from 'node:test';
import assert from 'node:assert/strict';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { USAGE_RULES } from '../src/usage-rules.js';

it('sends the AnyList usage rules to every client as server instructions', async () => {
  const server = new McpServer({ name: 'anylist-mcp-server', version: '1.9.0' }, { instructions: USAGE_RULES });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(clientSide);
  assert.match(client.getInstructions(), /Never retry a failed call in a loop/);
  await client.close();
});
