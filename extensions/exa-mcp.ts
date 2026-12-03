import type { ExtensionAPI, McpServerConfig } from "@earendil-works/pi-coding-agent";

export const exaMcpServerConfig = {
	url: "https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa,web_search_advanced_exa,agent_run",
	headers: {
		"x-api-key": "!/usr/bin/security find-generic-password -a charliexue -s pi-web-access-exa -w",
	},
	timeout: 480,
	exposure: "hidden",
	toolExposure: {
		web_search_exa: "direct",
		web_search_advanced_exa: "direct",
		agent_run: "deferred",
		agent_run_status: "deferred",
		web_fetch_exa: "deferred",
	},
} satisfies McpServerConfig;

export default function (pi: ExtensionAPI) {
	pi.registerMcpServer("exa", exaMcpServerConfig);
}
