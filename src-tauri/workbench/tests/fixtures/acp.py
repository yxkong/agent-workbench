#!/usr/bin/env python3
"""Minimal ACP peer for the private text gateway. No external network."""
import http.client
import json
import os
import sys
from urllib.parse import urlsplit

assert sys.argv[1:] == ["acp"]
with open(os.path.join(os.environ["FREEHAND_HOME"], "config.json"), encoding="utf-8") as handle:
    config = json.load(handle)
origin = urlsplit(config["api_base"])
assert origin.hostname == "127.0.0.1" and origin.scheme == "http"
assert config["model"] == "managed-model-alpha"
token = os.environ[config["api_key_env"]]
assert token and token != "fixture" and "fixture" not in os.environ.values()


def emit(**fields):
    print(json.dumps({"jsonrpc": "2.0", **fields}), flush=True)


def read(name):
    event = json.loads(sys.stdin.readline())
    assert event["method"] == name
    return event["id"], event["params"]


nonce, args = read("initialize")
assert not args["clientCapabilities"]["terminal"]
emit(id=nonce, result={"protocolVersion": 1})
nonce, args = read("session/new")
assert not args["mcpServers"]
emit(id=nonce, result={"sessionId": "fixture-session"})
nonce, args = read("session/prompt")
assert args["sessionId"] == "fixture-session"
body = {"model": config["model"], "stream": True,
        "messages": [{"role": "user", "content": args["prompt"][0]["text"]}]}
conn = http.client.HTTPConnection("127.0.0.1", origin.port, timeout=5)
conn.request("POST", origin.path + "/chat/completions", json.dumps(body),
             {"Content-Type": "application/json", "Authorization": "Bearer " + token})
response = conn.getresponse()
assert response.status == 200
chunks = response.read().decode().splitlines()
assert "data: [DONE]" in chunks
delta = json.loads(chunks[0][6:])["choices"][0]["delta"]["content"]
emit(method="session/update", params={"sessionId": "fixture-session", "update": {
    "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": delta}}})
emit(id=nonce, result={"stopReason": "end_turn"})
