"""Count DeepSeek V4 tokens in synthetic requests from benchmark.mjs --json."""

import argparse
import json
import sys
from zipfile import ZipFile

from tokenizers import Tokenizer


def prompt(messages):
    # V4 non-thinking chat format for the bridge's two text messages.
    if [message["role"] for message in messages] != ["system", "user"]:
        raise ValueError("Expected one system message followed by one user message")
    system, user = messages
    return (
        f"<｜begin▁of▁sentence｜>{system['content']}"
        f"<｜User｜>{user['content']}<｜Assistant｜></think>"
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("tokenizer_zip", help="Local deepseek_v4_tokenizer.zip")
    args = parser.parse_args()
    with ZipFile(args.tokenizer_zip) as archive:
        tokenizer = Tokenizer.from_str(archive.read("deepseek_v4_tokenizer/tokenizer.json").decode())

    def count(text):
        return len(tokenizer.encode(text, add_special_tokens=False).ids)

    print("scenario\tinput\toutput\ttotal")
    for case in json.load(sys.stdin)["chat"]:
        inputs = sum(count(prompt(call["messages"])) for call in case["calls"])
        outputs = sum(count(call["output"]) for call in case["calls"])
        print(f"{case['name']}\t{inputs}\t{outputs}\t{inputs + outputs}")


if __name__ == "__main__":
    main()
