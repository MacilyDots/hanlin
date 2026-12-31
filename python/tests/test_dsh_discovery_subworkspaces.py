"""DSH multi-workspace discovery and fail-closed boundary tests."""

from __future__ import annotations

from compression import zstd
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from hanlin_service import discovery
from hanlin_service.service import Service
from hanlin_service.vault import ServiceError


ROOT = Path(__file__).resolve().parents[1]
PROJECT = "hanlin-research"
CID_ROOT = "11111111-1111-4111-8111-111111111111"
CID_SUB = "22222222-2222-4222-8222-222222222222"
CID_OUT_PREFIX = "33333333-3333-4333-8333-333333333333"
CID_OUT_USER = "44444444-4444-4444-8444-444444444444"
CID_OUT_DEMO = "55555555-5555-4555-8555-555555555555"
CID_OUT_PSTACK = "66666666-6666-4666-8666-666666666666"
CID_OUT_ENV = "77777777-7777-4777-8777-777777777777"
CID_OUT_SSH = "88888888-8888-4888-8888-888888888888"
CID_OUT_CRED = "99999999-9999-4999-8999-999999999999"
CID_PREF = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
CID_ZST = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
CID_EMPTY = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"


def _event(seq: int, role: str, text: str) -> dict:
    if role == "user":
        return {
            "type": "user/message",
            "seq": seq,
            "time": 1700000000000 + seq,
            "data": {
                "role": "user",
                "source": {"kind": "user"},
                "content": [{"type": "text", "text": text}],
            },
        }
    return {
        "type": "assistant/message",
        "seq": seq,
        "time": 1700000000000 + seq,
        "data": {
            "message": {
                "id": f"assistant-{seq}",
                "role": "assistant",
                "source": {"kind": "model"},
                "content": [{"type": "text", "text": text}],
            }
        },
    }


def _session_text(cid: str, text: str) -> bytes:
    rows = [dict(version=4, id=cid), _event(1, "user", text), _event(2, "assistant", "已记录。")]
    return "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows).encode("utf-8")


def _write_jsonl(project_dir: Path, cid: str, text: str) -> Path:
    folder = project_dir / cid
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / "session.v4.jsonl"
    path.write_bytes(_session_text(cid, text))
    return path


def _write_zstd(project_dir: Path, cid: str, text: str) -> Path:
    folder = project_dir / cid
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / "session.v4.jsonl.zstd"
    path.write_bytes(zstd.compress(_session_text(cid, text)))
    return path


def _dsh_config(sessions_root: Path, **extra) -> dict:
    row = {
        "provider": "dsh",
        "source_id": "dsh-auto",
        "project_id": PROJECT,
        "permission_scope": "local_audit",
        "sessions_root": str(sessions_root),
        "allowed_workspaces": ["C:\\workspace\\hanlin"],
        "include_subworkspaces": True,
    }
    row.update(extra)
    return {"sources": [], "discovery": [row]}


def _make_dir_link(link: Path, target: Path) -> None:
    try:
        os.symlink(target, link, target_is_directory=True)
    except OSError:
        if os.name != "nt":
            raise unittest.SkipTest("当前环境无创建目录符号链接权限")
        import _winapi
        _winapi.CreateJunction(str(target), str(link))


def _remove_dir_link(link: Path) -> None:
    if not link.exists() and not link.is_symlink():
        return
    if link.is_symlink():
        link.unlink()
    else:
        os.rmdir(link)


class DshDiscoverySubworkspaceTests(unittest.TestCase):
    def setUp(self) -> None:
        (ROOT / "_tmp").mkdir(exist_ok=True)
        self.tmp = tempfile.TemporaryDirectory(prefix="dsh-discovery-", dir=ROOT / "_tmp")
        self.root = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_sessions_root_discovers_allowed_workspace_and_subworkspace(self) -> None:
        sessions = self.root / "sessions"
        _write_jsonl(sessions / "--C-workspace-hanlin--", CID_ROOT, "根工作区会话")
        _write_jsonl(sessions / "--C-workspace-hanlin-apps-demo--", CID_SUB, "子工作区会话")

        rules, reports = discovery.expand(_dsh_config(sessions))
        self.assertEqual({rule["conversation_id"] for rule in rules}, {CID_ROOT, CID_SUB})
        self.assertEqual(reports[0]["discovered"], 2)

        exact_rules, _ = discovery.expand(_dsh_config(sessions, include_subworkspaces=False))
        self.assertEqual({rule["conversation_id"] for rule in exact_rules}, {CID_ROOT})

    def test_sessions_root_rejects_prefix_bypass_outside_workspaces_and_credentials(self) -> None:
        sessions = self.root / "sessions"
        _write_jsonl(sessions / "--C-workspace-hanlin--", CID_ROOT, "允许的根工作区")
        _write_jsonl(sessions / "--C-workspace-hanlin-apps-demo--", CID_SUB, "允许的子工作区")
        rejected = {
            "--C-workspace-hanlin2--": (CID_OUT_PREFIX, "outside_workspace"),
            "--C-Users-demo-user--": (CID_OUT_USER, "outside_workspace"),
            "--B-Demo-CROOKED~0020HALO--": (CID_OUT_DEMO, "outside_workspace"),
            "--B-pstack-r1--": (CID_OUT_PSTACK, "outside_workspace"),
            "--C-workspace-hanlin-Agent-.env--": (CID_OUT_ENV, "sensitive_workspace"),
            "--C-workspace-hanlin-Agent-.ssh--": (CID_OUT_SSH, "sensitive_workspace"),
            "--C-workspace-hanlin-Agent-.credentials--": (CID_OUT_CRED, "sensitive_workspace"),
        }
        for dirname, (cid, _) in rejected.items():
            _write_jsonl(sessions / dirname, cid, f"不应发现的会话 {dirname}")

        rules, reports = discovery.expand(_dsh_config(sessions))
        self.assertEqual({rule["conversation_id"] for rule in rules}, {CID_ROOT, CID_SUB})
        skipped = reports[0]["skipped"]
        self.assertEqual(skipped.get("outside_workspace"), 4)
        self.assertEqual(skipped.get("sensitive_workspace"), 3)
        discovered_paths = {rule["path"] for rule in rules}
        for dirname, (cid, _) in rejected.items():
            self.assertFalse(any(dirname in path for path in discovered_paths), cid)

    def test_sessions_root_rejects_symlink_or_reparse_workspace_and_session_dirs(self) -> None:
        sessions = self.root / "sessions"
        valid_project = sessions / "--C-workspace-hanlin-apps-demo--"
        _write_jsonl(valid_project, CID_SUB, "正常目录会话")

        link_target = self.root / "linked-workspace"
        _write_jsonl(link_target, CID_ROOT, "符号链接工作区会话")
        workspace_link = sessions / "--C-workspace-hanlin--"
        _make_dir_link(workspace_link, link_target)
        try:
            rules, reports = discovery.expand(_dsh_config(sessions))
            self.assertEqual({rule["conversation_id"] for rule in rules}, {CID_SUB})
            self.assertGreaterEqual(reports[0]["skipped"].get("not_directory", 0), 1)
        finally:
            _remove_dir_link(workspace_link)

        real_sessions = sessions / "--C-workspace-hanlin--"
        real_sessions.mkdir(parents=True)
        external = self.root / "external-session" / CID_ROOT
        external.mkdir(parents=True)
        (external / "session.v4.jsonl").write_bytes(_session_text(CID_ROOT, "不应读取"))
        session_link = real_sessions / CID_ROOT
        _make_dir_link(session_link, external)
        try:
            rules, reports = discovery.expand(_dsh_config(sessions))
            self.assertEqual({rule["conversation_id"] for rule in rules}, {CID_SUB})
            self.assertGreaterEqual(reports[0]["skipped"].get("not_directory", 0), 1)
        finally:
            _remove_dir_link(session_link)

    def test_legacy_single_directory_session_root_config_is_compatible(self) -> None:
        sessions = self.root / "sessions"
        root_dir = sessions / "--C-workspace-hanlin--"
        _write_jsonl(root_dir, CID_ROOT, "旧单目录配置会话")
        _write_jsonl(sessions / "--C-workspace-hanlin-apps-demo--", CID_SUB, "旧配置不应越界扫描")

        config = {
            "sources": [],
            "discovery": [{
                "provider": "dsh",
                "source_id": "dsh-auto",
                "project_id": PROJECT,
                "permission_scope": "local_audit",
                "workspace": "C:\\workspace\\hanlin",
                "session_root": str(root_dir),
            }],
        }
        rules, reports = discovery.expand(config)
        self.assertEqual([rule["conversation_id"] for rule in rules], [CID_ROOT])
        self.assertEqual(reports[0]["discovered"], 1)

        bad_root = sessions / "--C-workspace-hanlin2--"
        bad_root.mkdir()
        bad_config = json.loads(json.dumps(config))
        bad_config["discovery"][0]["session_root"] = str(bad_root)
        with self.assertRaises(ServiceError) as caught:
            discovery.expand(bad_config)
        self.assertEqual(caught.exception.code, "CONFIG_INVALID")

    def test_sessions_root_prefers_jsonl_validates_headers_skips_empty_and_hits_signed_cache(self) -> None:
        sessions = self.root / "sessions"
        preferred = _write_jsonl(sessions / "--C-workspace-hanlin--", CID_PREF, "JSONL 优先内容")
        _write_zstd(sessions / "--C-workspace-hanlin--", CID_PREF, "ZSTD 不应被优先选择")
        _write_zstd(sessions / "--C-workspace-hanlin-apps-zstd--", CID_PREF, "重复会话的 ZSTD 备份")
        _write_zstd(sessions / "--C-workspace-hanlin-apps-zstd--", CID_ZST, "仅 ZSTD 会话")
        empty_dir = sessions / "--C-workspace-hanlin-apps-empty--" / CID_EMPTY
        empty_dir.mkdir(parents=True)
        (empty_dir / "session.v4.jsonl").write_text(
            json.dumps(dict(version=4, id=CID_EMPTY), ensure_ascii=False) + "\n", encoding="utf-8"
        )
        invalid_dir = sessions / "--C-workspace-hanlin-apps-invalid--" / CID_OUT_PREFIX
        invalid_dir.mkdir(parents=True)
        (invalid_dir / "session.v4.jsonl").write_text(
            json.dumps(dict(version=4, id="not-the-dir-id"), ensure_ascii=False) + "\n", encoding="utf-8"
        )

        config = _dsh_config(sessions)
        raw = json.dumps(config, ensure_ascii=False).encode("utf-8")
        cache_root = self.root / "cache"
        cache_root.mkdir()
        config_sha = hashlib.sha256(raw).hexdigest()
        rules, reports = discovery.expand(config, cache_root=cache_root, config_sha256=config_sha)
        by_cid = {rule["conversation_id"]: rule for rule in rules}
        self.assertEqual(set(by_cid), {CID_PREF, CID_ZST})
        self.assertEqual(Path(by_cid[CID_PREF]["path"]), preferred)
        self.assertTrue(by_cid[CID_ZST]["path"].endswith("session.v4.jsonl.zstd"))
        self.assertEqual(reports[0]["skipped"].get("invalid_unreadable_or_no_importable_rows"), 2)

        with (
            patch.object(discovery, "inspect_source", side_effect=AssertionError("缓存命中不应探测原档")),
            patch.object(discovery, "read_groups", side_effect=AssertionError("缓存命中不应读取原档")),
        ):
            cached_rules, cached_reports = discovery.expand(config, cache_root=cache_root, config_sha256=config_sha)
        self.assertEqual({rule["conversation_id"] for rule in cached_rules}, {CID_PREF, CID_ZST})
        self.assertGreaterEqual(cached_reports[0]["cache_hits"], 2)
        envelope = json.loads((cache_root / "discovery-cache.json").read_text(encoding="utf-8"))
        self.assertEqual(envelope["payload"]["config_sha256"], config_sha)
        self.assertEqual(envelope["payload"]["version"], discovery.CACHE_VERSION)

    def test_service_scan_and_readonly_archived_queries_include_subworkspace_session(self) -> None:
        sessions = self.root / "sessions"
        _write_jsonl(sessions / "--C-workspace-hanlin--", CID_ROOT, "根工作区服务测试")
        _write_jsonl(sessions / "--C-workspace-hanlin-apps-demo--", CID_SUB, "子工作区服务测试")
        config_path = self.root / "config.json"
        data_root = self.root / "data"
        config_path.write_text(json.dumps(_dsh_config(sessions), ensure_ascii=False), encoding="utf-8")

        service = Service(data_root, config_path)
        self.assertEqual(service.call("init", {})["schema_version"], 2)
        scanned = service.call("scan", {})
        self.assertEqual(scanned["failed"], 0, scanned)
        listed = service.call("list_conversations", {"provider": "dsh", "sort": "recent"})
        self.assertEqual({item["conversation_id"] for item in listed["items"]}, {CID_ROOT, CID_SUB})

        # 删除缓存后仍应通过配置与目录二次校验重建归档绑定路径。
        (data_root / "discovery-cache.json").unlink()
        reader = Service(data_root, config_path)
        listed_again = reader.call("list_conversations", {"provider": "dsh", "sort": "recent"})
        self.assertEqual({item["conversation_id"] for item in listed_again["items"]}, {CID_ROOT, CID_SUB})
        messages = reader.call("get_messages", {
            "provider": "dsh", "source_id": "dsh-auto", "conversation_id": CID_SUB,
        })
        self.assertIn("子工作区服务测试", "\n".join(item.get("content") or "" for item in messages["items"]))
        traced = reader.call("trace_evidence", {
            "provider": "dsh",
            "source_id": "dsh-auto",
            "conversation_id": CID_SUB,
            "node_key": messages["items"][0]["node_key"],
        })
        self.assertTrue(traced["original_text_verified"])


if __name__ == "__main__":
    unittest.main()
