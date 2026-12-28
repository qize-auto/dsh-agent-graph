"""Offline third client. Spawn an actual MCP server after the two JS clients exit."""

import asyncio
import json
import sys
import uuid

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def main():
    node, cli, root, state, task, offer = sys.argv[1:]
    params = StdioServerParameters(
        command=node,
        args=[cli, "mcp", "--root", root, "--state", state, "--identity", "python"],
    )
    async with stdio_client(params) as (inp, out), ClientSession(inp, out) as session:
        hello = await session.initialize()

        async def call(name, **args):
            response = await session.call_tool("zhibian_" + name, arguments=args)
            data = json.loads(response.content[0].text)
            if response.isError:
                raise ValueError(data)
            return data

        view = await call("resume", task_id=task)
        assert view["work"]["failed_attempts"] == ["do not retry the slow response"]
        assert view["work"]["decisions"] == ["keep empty results"]
        assert view["work"]["next_action"] == "check stale data"
        assert len(view["project"]["chapters"]) == 13
        current = await call(
            "handoff",
            action="accept",
            project_id=view["identity"]["project_id"],
            task_id=task,
            handoff_id=offer,
            task_rev=view["versions"]["task_rev"],
            ack=view["readiness"]["must_read"],
            basis=view["impact_state"]["basis_id"],
            op_id=str(uuid.uuid4()),
        )
        assert current["owner"] == "python"
        assert (await call("audit", action="verify"))["valid"]
        print(
            json.dumps(
                {
                    "client": "python",
                    "protocol": hello.protocolVersion,
                    "epoch": current["lease_epoch"],
                    "tools": len((await session.list_tools()).tools),
                    "recovered": True,
                }
            )
        )


asyncio.run(main())
