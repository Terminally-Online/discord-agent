import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { join } from "node:path";
import { ROOT } from "./paths.js";

const transport = new StdioClientTransport({
  command: "node",
  args: [join(ROOT, "dist", "index.js")],
});
const client = new Client({ name: "smoketest", version: "1.0.0" });
await client.connect(transport);
const tool = process.argv[2] ?? "discord_whoami";
const args = process.argv[3] ? JSON.parse(process.argv[3]) : {};
const res = await client.callTool({ name: tool, arguments: args });
console.log(JSON.stringify(res, null, 2));
await client.close();
process.exit(0);
