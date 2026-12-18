# /// script
# dependencies = ["tiktoken==0.14.0"]
# ///
"""Measure the first project request in a synthetic prompt-cache-engine capture."""
import json
import sys
from pathlib import Path

import tiktoken

encoding = tiktoken.get_encoding("o200k_base")


def count(text):
    return len(encoding.encode_ordinary(text))


def measure(path):
    capture = json.loads(path.read_text(encoding="utf-8"))
    request = next(
        item["request"] for item in capture["captures"]
        if item["trajectory"] == "parent" and item["kind"] == "primary"
    )
    # Match the PR baseline: raw message content and Python's default JSON
    # encoding of the complete tool list, including punctuation and spaces.
    system = other = 0
    for message in request["messages"]:
        content = message["content"]
        size = count(content if isinstance(content, str) else json.dumps(content))
        if message["role"] == "system":
            system += size
        else:
            other += size
    tools = count(json.dumps(request["tools"]))
    total = system + tools + other
    print(f"{path.name}: system={system} tools={tools} fixed={system + tools} "
          f"messages_and_reminders={other} total={total}")
    if not system or not tools or not other:
        raise ValueError("Incomplete first request")
    return total


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit("Provide one or more synthetic prompt-cache capture files")
    totals = [measure(Path(name)) for name in sys.argv[1:]]
    if max(totals) >= 6000:
        sys.exit("Expected fewer than 6,000 initial tokens per fixture")
