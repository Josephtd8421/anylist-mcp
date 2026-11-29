import { z } from "zod";
import { textResponse, errorResponse } from "./helpers.js";

export function register(server, getClient) {
  server.registerTool("health_check", {
    title: "AnyList Connection Test",
    description: "Test connection to AnyList and access to target shopping list, and show how many account downloads this server has used. Each call can download the whole AnyList account, so call it only when a real tool call has failed, never as a routine check.",
    inputSchema: {
      list_name: z.string().optional().describe("Name of the list to use (defaults to configured default list)")
    }
  }, async ({ list_name }) => {
    try {
      const client = await getClient();
      await client.connect(list_name);
      return textResponse(`Successfully connected to AnyList and found list: "${client.targetList.name}"\n${client.usageSummary()}`);
    } catch (error) {
      let usage = "";
      try { usage = `\n${(await getClient()).usageSummary()}`; } catch { /* no credentials */ }
      return errorResponse(`Failed to connect to AnyList: ${error.message}${usage}`);
    }
  });
}
