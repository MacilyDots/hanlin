import hashlib
import json
import os
import re
from copy import deepcopy
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from service_harness import ROOT, write_json


LEGACY = Path(os.environ.get('HANLIN_LEGACY_ROOT', ROOT.parent / 'legacy-fixtures'))
ANCHOR = "fixture-anchor"
CONVERSATION = "permitted-chat"
SOURCE = "fixture-archive"
SEARCH_TEXT = "翰林本地验收词"
REVOKE_MARKER = "RevocableFixtureTextOnly"
SECRET = "sk-proj-FixtureCredentialFalse000001"
FILTERED = (SECRET, "hiddenFixtureOnly", "thoughtFixtureOnly", "systemFixtureOnly")


def chat_fixture(mapping_text, conversation_id):
    mapping = {}
    parent = None
    for key, role, text, metadata, content_type in mapping_text:
        mapping[key] = {
            "id": key, "parent": parent,
            "message": {"id": key, "author": {"role": role}, "create_time": 1700000000 + len(mapping),
                        "content": {"content_type": content_type, "parts": [text]}, "metadata": metadata},
        }
        parent = key
    return {"conversation_id": conversation_id, "title": "集成测试", "mapping": mapping, "current_node": parent}


def fake_sources(harness):
    chat_path = harness.root / "fixture.json"
    other_path = harness.root / "other.json"
    source = {"provider": "chatgpt_official", "source_id": SOURCE, "path": str(chat_path),
              "permission_scope": "local", "conversation_id": CONVERSATION, "project_id": "permitted-project"}
    target = chat_fixture([
        ("first", "user", f"{SEARCH_TEXT}。{REVOKE_MARKER}", {}, "text"),
        (ANCHOR, "assistant", f"{SEARCH_TEXT}，凭据 {SECRET}", {}, "text"),
        ("hidden", "assistant", FILTERED[1], {"is_visually_hidden_from_conversation": True}, "text"),
        ("thinking", "assistant", FILTERED[2], {}, "thoughts"),
        ("system", "system", FILTERED[3], {}, "text"),
        ("last", "user", f"{SEARCH_TEXT}。", {}, "text"),
    ], CONVERSATION)
    denied = chat_fixture([("other", "user", "同源无授权外部字串", {}, "text")], "unlisted-chat")
    write_json(chat_path, [target, denied])
    write_json(other_path, [chat_fixture([("other", "user", "第二项目范围", {}, "text")], "other-project-chat")])
    write_json(harness.config, {"sources": [source, {**source, "source_id": "other-fixture", "path": str(other_path),
        "conversation_id": "other-project-chat", "project_id": "other-project"}]})
    return source


def to_zip(path, member, conversation):
    with ZipFile(path, "w", compression=ZIP_DEFLATED) as archive:
        archive.writestr(ZipInfo(member), json.dumps([conversation], ensure_ascii=False), compress_type=ZIP_DEFLATED)


def real_sources(harness):
    authorization = json.loads((LEGACY / "authorization.json").read_bytes())
    sources = {source["source_id"]: source for source in authorization["sources"]}
    horf = json.loads((LEGACY / "HANDOFF-HORF.json").read_bytes())
    hanlin = json.loads((LEGACY / "HANDOFF-HANLIN.json").read_bytes())
    verification = horf["terminal_verification"]
    member = verification["source"]["member"]
    original = sources["fixed-export"]
    with ZipFile(original["path"]) as archive:
        member_size = archive.getinfo(member).file_size
        conversations = json.loads(archive.read(member))
    _, index, _, node_key = verification["source"]["pointer"].split("/")
    full = conversations[int(index)]
    assert full["conversation_id"] == horf["conversation_id"]
    assert full["current_node"] == node_key
    assert not any(node.get("parent") == node_key for node in full["mapping"].values())
    assert any(verification["quote"] in part for part in full["mapping"][node_key]["message"]["content"]["parts"])

    # Remove the exact last message to derive a prefix while preserving every other raw node.
    baseline = deepcopy(full)
    baseline["current_node"] = baseline["mapping"].pop(node_key)["parent"]
    chat_path = harness.root / "official-subset.zip"
    to_zip(chat_path, member, baseline)
    chat = {key: original[key] for key in ("provider", "source_id", "permission_scope")}
    chat.update(path=str(chat_path), conversation_id=horf["conversation_id"])
    dsh = {key: sources["fix-hanlin"][key] for key in ("provider", "source_id", "path", "permission_scope", "conversation_id")}
    agi = {key: sources["tech-1"][key] for key in dsh}
    assert dsh["conversation_id"] == hanlin["conversation_id"]
    write_json(harness.config, {"sources": [chat, dsh, agi]})

    with open(agi["path"], encoding="utf-8") as file:
        first = json.loads(file.readline())
    assert first["type"] == "USER_INPUT"
    agi_text = re.search(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", first["content"], re.S)
    assert agi_text
    dsh_terminal = hanlin["terminal_verification"]
    return {
        "sources": [chat, dsh, agi], "member": member, "original_member_bytes": member_size,
        "original_pointer": verification["source"]["pointer"], "original_expected_sha256": original["sha256"],
        "baseline_sha256": hashlib.sha256(chat_path.read_bytes()).hexdigest(), "full": full,
        "targets": [(chat, node_key, verification["quote"]),
                    (dsh, dsh_terminal["lookup"][-1], dsh_terminal["quote"]),
                    (agi, "line:1", agi_text[1].splitlines()[0])],
    }
