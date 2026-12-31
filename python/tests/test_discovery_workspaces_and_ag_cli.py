"""Unit tests for configurable allowed_workspaces and antigravity-cli (ag-cli-auto) discovery."""

from __future__ import annotations

import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest

from hanlin_service import discovery
from hanlin_service.service import Service
from hanlin_service.vault import ServiceError


ROOT = Path(__file__).resolve().parents[1]
PROJECT = "hanlin-research"
CID_DESKTOP = "11111111-1111-4111-8111-111111111111"
CID_CLI_OK = "22222222-2222-4222-8222-222222222222"
CID_CLI_OUT = "33333333-3333-4333-8333-333333333333"
CID_CLI_UNPROVABLE = "44444444-4444-4444-8444-444444444444"
CID_CUSTOM_OK = "55555555-5555-4555-8555-555555555555"


def _varint(value: int) -> bytes:
    out = bytearray()
    while True:
        part = value & 0x7F
        value >>= 7
        out.append(part | (0x80 if value else 0))
        if not value:
            return bytes(out)


def _len_field(number: int, payload: bytes) -> bytes:
    return _varint((number << 3) | 2) + _varint(len(payload)) + payload


def _metadata_blob(workspace: str) -> bytes:
    uri = "file:///" + workspace.replace("\\", "/")
    return _len_field(1, _len_field(1, uri.encode("utf-8")))


def _write_transcript(brain_root: Path, cid: str, lines: list[dict]) -> Path:
    logs_dir = brain_root / cid / ".system_generated" / "logs"
    logs_dir.mkdir(parents=True, exist_ok=True)
    path = logs_dir / "transcript.jsonl"
    path.write_text("".join(json.dumps(x, ensure_ascii=False) + "\n" for x in lines), encoding="utf-8")
    return path


def _write_desktop_ag(root: Path, cid: str, workspace: str, text: str) -> None:
    _write_transcript(
        root / "brain",
        cid,
        [
            {"type": "USER_INPUT", "source": "USER_EXPLICIT", "content": f"<USER_REQUEST>\n{text}\n</USER_REQUEST>", "created_at": 1700000001, "step_index": 0},
            {"type": "PLANNER_RESPONSE", "source": "MODEL", "content": "桌面版已记录。", "created_at": 1700000002, "step_index": 1},
        ],
    )
    conv = root / "conversations"
    conv.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(conv / f"{cid}.db")
    db.execute("CREATE TABLE trajectory_metadata_blob (id TEXT, data BLOB)")
    db.execute("INSERT INTO trajectory_metadata_blob VALUES (?, ?)", ("main", _metadata_blob(workspace)))
    db.commit()
    db.close()


class DiscoveryAllowedWorkspacesAndAgCliTests(unittest.TestCase):
    def setUp(self) -> None:
        (ROOT / "_tmp").mkdir(exist_ok=True)
        self.tmp = tempfile.TemporaryDirectory(prefix="discovery-agcli-", dir=ROOT / "_tmp")
        self.root = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_allowed_workspaces_rejects_dangerous_roots_credentials_and_invalid_paths(self) -> None:
        bad_cases = [
            [],
            ["C:\\"],
            ["X:\\"],
            ["c:/"],
            ["relative\\path"],
            ["C:\\workspace\\hanlin\\..\\Secret"],
            ["\\\\server\\share\\folder"],
            ["C:\\workspace\\hanlin\\.env"],
            ["C:\\workspace\\hanlin\\.env.local"],
            ["C:\\workspace\\hanlin\\.credentials"],
            ["C:\\workspace\\hanlin\\project\\.ssh"],
            ["C:\\workspace\\hanlin\\credentials"],
        ]
        for bad in bad_cases:
            with self.subTest(bad=bad):
                with self.assertRaises(ServiceError) as caught:
                    discovery.resolve_allowed_workspaces(bad)
                self.assertEqual(caught.exception.code, "CONFIG_INVALID")

    def test_allowed_workspaces_rejects_symlink_if_supported(self) -> None:
        target = self.root / "real_ws"
        target.mkdir()
        link = self.root / "link_ws"
        try:
            os.symlink(target, link, target_is_directory=True)
        except OSError:
            self.skipTest("当前环境无创建目录符号链接权限")
        with self.assertRaises(ServiceError) as caught:
            discovery.resolve_allowed_workspaces([str(link)])
        self.assertEqual(caught.exception.code, "CONFIG_INVALID")

    def test_discovery_enabled_flag_is_strict_and_disables_without_enumerating(self) -> None:
        cfg = {
            "sources": [],
            "discovery": [
                {
                    "provider": "antigravity",
                    "source_id": "ag-paused",
                    "project_id": PROJECT,
                    "permission_scope": "local_audit",
                    "enabled": False,
                    "workspaces": ["C:\\workspace\\hanlin"],
                    "brain_root": str(self.root / "missing-brain"),
                }
            ],
        }
        rules, reports = discovery.expand(cfg)
        self.assertEqual(rules, [])
        self.assertEqual(reports, [])
        cfg["discovery"][0]["enabled"] = "yes"
        with self.assertRaises(ServiceError) as caught:
            discovery.expand(cfg)
        self.assertEqual(caught.exception.code, "CONFIG_INVALID")

    def test_custom_allowed_workspaces_allows_configured_and_blocks_outside(self) -> None:
        custom_ws = "D:\\CustomLab"
        ag_dir = self.root / "ag_custom"
        _write_desktop_ag(ag_dir, CID_CUSTOM_OK, f"{custom_ws}\\subproj", "自定义工作区测试")
        _write_desktop_ag(ag_dir, CID_CLI_OUT, "C:\\Private\\Other", "越界目录测试")

        # 未配置 allowed_workspaces 时，沿用默认边界（C:\workspace\hanlin、C:\workspace\research），拒绝 D:\CustomLab
        default_cfg = {
            "sources": [],
            "discovery": [
                {
                    "provider": "antigravity",
                    "source_id": "ag-default",
                    "project_id": PROJECT,
                    "permission_scope": "local_audit",
                    "workspaces": [custom_ws],
                    "brain_root": str(ag_dir / "brain"),
                    "conversations_root": str(ag_dir / "conversations"),
                }
            ],
        }
        with self.assertRaises(ServiceError) as caught:
            discovery.expand(default_cfg)
        self.assertEqual(caught.exception.code, "CONFIG_INVALID")

        # 显式配置全局 allowed_workspaces 时，放行 D:\CustomLab 子目录并拦截 C:\Private\Other
        custom_cfg = {
            "allowed_workspaces": ["d:/CustomLab/"],
            "sources": [],
            "discovery": [
                {
                    "provider": "antigravity",
                    "source_id": "ag-custom",
                    "project_id": PROJECT,
                    "permission_scope": "local_audit",
                    "workspaces": [custom_ws],
                    "brain_root": str(ag_dir / "brain"),
                    "conversations_root": str(ag_dir / "conversations"),
                }
            ],
        }
        rules, reports = discovery.expand(custom_cfg)
        self.assertEqual([r["conversation_id"] for r in rules], [CID_CUSTOM_OK])
        self.assertEqual(reports[0]["discovered"], 1)
        self.assertEqual(reports[0]["skipped"].get("outside_or_mixed_workspace"), 1)

    def test_ag_cli_auto_coexists_with_ag_auto_and_filters_by_workspace(self) -> None:
        desktop_root = self.root / "ag_desktop"
        cli_brain = self.root / "ag_cli" / "brain"
        _write_desktop_ag(desktop_root, CID_DESKTOP, "C:\\workspace\\hanlin\\Agent", "桌面版会话正文")

        # CLI 会话 1：合法工作区（通过 SYSTEM_MESSAGE 声明 Workspace Path）
        _write_transcript(
            cli_brain,
            CID_CLI_OK,
            [
                {"type": "SYSTEM_MESSAGE", "source": "SYSTEM", "content": "Workspace Path: C:\\workspace\\hanlin\\Agent\\wangchao-v2", "created_at": 1700000100, "step_index": 0},
                {"type": "USER_INPUT", "source": "USER_EXPLICIT", "content": "<USER_REQUEST>\nCLI 合法会话内容\n</USER_REQUEST>", "created_at": 1700000101, "step_index": 1},
                {"type": "PLANNER_RESPONSE", "source": "MODEL", "content": "CLI 已完成回复。", "created_at": 1700000102, "step_index": 2},
            ],
        )
        # CLI 会话 2：越界工作区，必须拦截
        _write_transcript(
            cli_brain,
            CID_CLI_OUT,
            [
                {"type": "SYSTEM_MESSAGE", "source": "SYSTEM", "content": "Workspace Path: C:\\Users\\temp\\random", "created_at": 1700000200, "step_index": 0},
                {"type": "USER_INPUT", "source": "USER_EXPLICIT", "content": "<USER_REQUEST>\n不应采集的临时目录\n</USER_REQUEST>", "created_at": 1700000201, "step_index": 1},
            ],
        )
        # CLI 会话 3：无任何工作区声明，必须 fail-closed 拦截
        _write_transcript(
            cli_brain,
            CID_CLI_UNPROVABLE,
            [
                {"type": "USER_INPUT", "source": "USER_EXPLICIT", "content": "<USER_REQUEST>\n无法证实工作区\n</USER_REQUEST>", "created_at": 1700000300, "step_index": 0},
            ],
        )

        cfg = {
            "strict_scope": True,
            "metrics": False,
            "sources": [],
            "discovery": [
                {
                    "provider": "antigravity",
                    "source_id": "ag-auto",
                    "project_id": PROJECT,
                    "permission_scope": "local_audit",
                    "workspaces": ["C:\\workspace\\hanlin", "C:\\workspace\\research"],
                    "brain_root": str(desktop_root / "brain"),
                    "conversations_root": str(desktop_root / "conversations"),
                },
                {
                    "provider": "antigravity",
                    "source_id": "ag-cli-auto",
                    "project_id": PROJECT,
                    "permission_scope": "local_audit",
                    "allowed_workspaces": ["C:\\workspace\\hanlin", "C:\\workspace\\research"],
                    "brain_root": str(cli_brain),
                },
            ],
        }
        data_dir = self.root / "vault"
        config_path = self.root / "config.json"
        config_path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")

        service = Service(data_dir, config_path)
        self.assertEqual(service.call("init", {})["schema_version"], 2)
        scan = service.call("scan", {})
        self.assertEqual(scan["failed"], 0, scan)

        convs = service.call("list_conversations", {})["items"]
        pairs = {(c["source_id"], c["conversation_id"]) for c in convs}
        self.assertEqual(pairs, {("ag-auto", CID_DESKTOP), ("ag-cli-auto", CID_CLI_OK)})

        # 验证快速归档读路径（load_archived_authorization）正常读取 ag-cli-auto 消息
        msgs = service.call("get_messages", {"provider": "antigravity", "source_id": "ag-cli-auto", "conversation_id": CID_CLI_OK})
        joined = "\n".join(m.get("content") or "" for m in msgs["items"])
        self.assertIn("CLI 合法会话内容", joined)
        self.assertIn("CLI 已完成回复。", joined)

        # 验证重复扫描零重复入库
        rescan = service.call("scan", {})
        self.assertEqual(rescan["failed"], 0)
        self.assertTrue(all(item.get("reused") for item in rescan["items"]))

        # 关闭采集只停止增量枚举，历史归档仍可经快速读路径读取（不删除、不失效）。
        cfg["discovery"][1]["enabled"] = False
        config_path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
        history = service.call("get_messages", {
            "provider": "antigravity", "source_id": "ag-cli-auto", "conversation_id": CID_CLI_OK,
        })
        self.assertIn("CLI 合法会话内容", "\n".join(m.get("content") or "" for m in history["items"]))
        disabled_scan = service.call("scan", {})
        self.assertEqual(disabled_scan["failed"], 0)
        after_disable = service.call("list_conversations", {})["items"]
        self.assertIn(("ag-cli-auto", CID_CLI_OK), {(c["source_id"], c["conversation_id"]) for c in after_disable})


if __name__ == "__main__":
    unittest.main()
