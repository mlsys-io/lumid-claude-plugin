"""A stand-in for the Lumid MCP server: one prompt, `open`. Standard library only."""

import json
import sys

for line in sys.stdin:
    q = json.loads(line)
    if "id" not in q:
        continue
    method = q["method"]
    if method == "initialize":
        r = {"protocolVersion": q["params"]["protocolVersion"], "capabilities": {"prompts": {}}, "serverInfo": {"name": "lumid", "version": "0"}}
    elif method == "prompts/list":
        r = {"prompts": [{"name": "open", "description": "Open", "arguments": [{"name": "ref", "required": True}]}]}
    elif method == "prompts/get":
        r = {"messages": [{"role": "user", "content": {"type": "text", "text": "The saved notes would be here."}}]}
    else:
        r = {}
    print(json.dumps({"jsonrpc": "2.0", "id": q["id"], "result": r}), flush=True)
