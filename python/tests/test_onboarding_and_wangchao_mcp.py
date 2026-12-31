"""Tests for unified Wangchao Protocol v1 MCP profiles and zero-model-first onboarding."""

from __future__ import annotations

import io
import json
from pathlib import Path
import tempfile
import unittest

from hanlin_service.mcp import MCP_PROFILES, serve_stdio
from hanlin_service.onboarding import (
    classify_memory_item,
    detect_model_gateways,
    discover_local_agents,
    discover_memory_plugins,
    run_onboarding,
)
from hanlin_service.service import Service


def _write_codex_session(sessions_root: Path, workspace: Path, session_id: str) -> Path:
    day_dir = sessions_root / "2026" / "12" / "31"
    day_dir.mkdir(parents=True, exist_ok=True)
    path = day_dir / f"rollout-2026-12-31T10-00-00-{session_id}.jsonl"
    rows = [
        {
            "timestamp": "2026-12-31T10:00:00Z",
            "type": "session_meta",
            "payload": {"id": session_id, "cwd": str(workspace), "timestamp": "2026-12-31T10:00:00Z"},
        },
        {
            "timestamp": "2026-12-31T10:00:05Z",
            "type": "response_item",
            "payload": {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": "我们决定采用 WangchaoProtocol 统一 MCP 网关架构"}],
            },
        },
        {
            "timestamp": "2026-12-31T10:00:10Z",
            "type": "response_item",
            "payload": {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "已确认采用 WangchaoProtocol v1，对外统一入口，对内双内核解耦。"}],
            },
        },
    ]
    path.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8")
    return path


def _rpc_roundtrip(service: Service, messages: list[dict], **kwargs) -> list[dict]:
    stdin = io.BytesIO(("\n".join(json.dumps(m) for m in messages) + "\n").encode("utf-8"))
    stdout = io.StringIO()
    serve_stdio(service, stdin, stdout, **kwargs)
    return [json.loads(line) for line in stdout.getvalue().splitlines() if line.strip()]


class OnboardingAndWangchaoMcpTests(unittest.TestCase):
    def test_classify_memory_item_deterministic(self) -> None:
        self.assertEqual(classify_memory_item("安全红线", "严禁在配置中落盘明文密钥"), ("M4", "Rule"))
        self.assertEqual(classify_memory_item("架构选型", "决定采用统一王朝协议 MCP 接口"), ("M2", "Decision"))
        self.assertEqual(classify_memory_item("验收结论", "独立审计复核通过"), ("M2", "Verdict"))
        self.assertEqual(classify_memory_item("待验证", "假设并发写入可能导致覆盖"), ("M1", "Hypothesis"))
        self.assertEqual(classify_memory_item("项目背景", "翰林使用 Python 标准库与 SQLite FTS5"), ("M1", "Fact"))

    def test_detect_model_gateways_magpie_and_zero_model_fallback(self) -> None:
        magpie_hits = detect_model_gateways(
            env={},
            probe_fn=lambda host, port, path: port == 3425 and path.endswith("/models"),
        )
        self.assertEqual(len(magpie_hits), 1)
        self.assertEqual(magpie_hits[0]["kind"], "magpie")

        no_hits = detect_model_gateways(env={}, probe_fn=lambda host, port, path: False)
        self.assertEqual(no_hits, [])

    def test_onboarding_e2e_zero_model_trace_and_wangchao_mcp(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fake_home = root / "home"
            workspace = root / "my-project"
            workspace.mkdir(parents=True)
            data_root = root / "hanlin-data"
            config_path = data_root / "config.json"

            # Create a Codex session + a DSH nested v4 session + a Claude Code marker + workspace CLAUDE.md
            codex_sessions = fake_home / ".codex" / "sessions"
            _write_codex_session(codex_sessions, workspace, "11111111-2222-3333-4444-555555555555")

            dsh_nested = fake_home / ".dsh" / "sessions" / "--demo-ws--" / "session-11111111"
            dsh_nested.mkdir(parents=True)
            (dsh_nested / "session.v4.jsonl.zstd").write_bytes(b"")

            claude_proj = fake_home / ".claude" / "projects" / "demo"
            claude_proj.mkdir(parents=True)
            (claude_proj / "session.jsonl").write_text(
                json.dumps(
                    {
                        "type": "user",
                        "sessionId": "session",
                        "uuid": "claude-u1",
                        "timestamp": "2026-12-31T10:00:00Z",
                        "message": {"role": "user", "content": "Claude Code test message"},
                    },
                    ensure_ascii=False,
                )
                + "\n",
                encoding="utf-8",
            )

            (workspace / "CLAUDE.md").write_text(
                "# 项目规范\n"
                "- 严禁在 config.json 中保存明文 API Key\n"
                "- 架构决定：采用 WangchaoProtocol 统一 MCP 入口\n",
                encoding="utf-8",
            )

            # Verify discovery sees supported Codex, nested DSH, and Claude Code
            agents = discover_local_agents(home=fake_home, env={})
            providers = {a["provider"]: a for a in agents}
            self.assertIn("codex", providers)
            self.assertTrue(providers["codex"]["supported_adapter"])
            self.assertIn("dsh", providers)
            self.assertEqual(providers["dsh"]["session_count"], 1)
            self.assertIn("claude_code", providers)
            self.assertTrue(providers["claude_code"]["supported_adapter"])

            plugins = discover_memory_plugins(workspaces=[str(workspace)], home=fake_home, env={})
            self.assertTrue(any(p["plugin"] == "claude-md" for p in plugins))

            # Run full onboarding non-interactively with mock Magpie gateway
            result = run_onboarding(
                data_root=data_root,
                config_path=config_path,
                project_id="demo-proj",
                profile="hanlin-compact",
                yes=True,
                home=fake_home,
                env={},
                probe_fn=lambda host, port, path: port == 3425,
            )

            self.assertTrue(result["ok"])
            self.assertEqual(result["protocol"], "wangchao/v1")
            self.assertEqual(result["domains"], ["hanlin"])
            self.assertIn("codex", result["selected_agents"])
            self.assertEqual(result["model_setup"]["mode"], "gateway")
            self.assertEqual(result["model_setup"]["gateway"]["kind"], "magpie")
            self.assertIn("wangchao", result["mcp_config"]["mcpServers"])
            self.assertIn("--profile", result["mcp_config"]["mcpServers"]["wangchao"]["args"])

            # Memory import must enqueue strictly to Pending proposals, never auto-approve memory.json
            mem_import = result["memory_import"]
            self.assertEqual(mem_import["imported"], 2)
            self.assertGreaterEqual(mem_import["traced"], 1)
            self.assertGreaterEqual(mem_import["imported_unverified"], 1)

            approved_store = json.loads((data_root / "memory" / "memory.json").read_text(encoding="utf-8"))
            self.assertEqual(approved_store["version"], 1)
            self.assertEqual(approved_store["entries"], [])
            proposal_files = list((data_root / "memory" / "proposals").glob("prop-*.json"))
            self.assertEqual(len(proposal_files), 2)

            # Verify Wangchao Protocol v1 MCP with --profile hanlin-compact
            svc = Service(data_root, config_path, "demo-proj", require_strict=False)
            responses = _rpc_roundtrip(
                svc,
                [
                    {
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "initialize",
                        "params": {
                            "protocolVersion": "2025-11-25",
                            "capabilities": {},
                            "clientInfo": {"name": "test-host", "version": "1.0"},
                        },
                    },
                    {"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}},
                    {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
                    {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "list_sources", "arguments": {}}},
                    {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "list_memories", "arguments": {}}},
                    {"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "get_service_health", "arguments": {}}},
                ],
                read_only=False,
                allow_propose=True,
                profile="hanlin-compact",
            )

            init_res = responses[0]["result"]
            self.assertEqual(init_res["_meta"]["wangchao/protocol"], "v1")
            self.assertEqual(init_res["_meta"]["wangchao/domains"], ["hanlin"])
            self.assertEqual(init_res["_meta"]["wangchao/profile"], "hanlin-compact")

            tools = responses[1]["result"]["tools"]
            tool_names = {t["name"] for t in tools}
            self.assertEqual(tool_names, set(MCP_PROFILES["hanlin-compact"]))
            for tool in tools:
                self.assertIn("wangchao/outputSafetyMode", tool["_meta"])
                self.assertIn("alma/outputSafetyMode", tool["_meta"])
                self.assertEqual(tool["_meta"]["wangchao/outputSafetyMode"], tool["_meta"]["alma/outputSafetyMode"])

            # Calling a tool outside hanlin-compact profile must fail cleanly
            blocked = json.loads(responses[2]["result"]["content"][0]["text"])
            self.assertTrue(responses[2]["result"]["isError"])
            self.assertEqual(blocked["error"]["code"], "TOOL_DISABLED_BY_PROFILE")

            # Empty initialized memory.json must be immediately readable and healthy
            memories_res = json.loads(responses[3]["result"]["content"][0]["text"])
            self.assertFalse(responses[3]["result"]["isError"])
            self.assertEqual(memories_res["items"], [])
            health_res = json.loads(responses[4]["result"]["content"][0]["text"])
            self.assertFalse(responses[4]["result"]["isError"])
            self.assertEqual(health_res["status"], "ok")

            # Verify hanlin-readonly hides propose_memory even when allow_propose=True
            ro_responses = _rpc_roundtrip(
                svc,
                [
                    {
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "initialize",
                        "params": {
                            "protocolVersion": "2025-11-25",
                            "capabilities": {},
                            "clientInfo": {"name": "test-host", "version": "1.0"},
                        },
                    },
                    {"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}},
                    {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
                ],
                read_only=False,
                allow_propose=True,
                profile="hanlin-readonly",
            )
            ro_names = {t["name"] for t in ro_responses[1]["result"]["tools"]}
            self.assertNotIn("propose_memory", ro_names)
            self.assertNotIn("refresh_source", ro_names)


if __name__ == "__main__":
    unittest.main()
