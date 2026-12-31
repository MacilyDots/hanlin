"""Unit tests for zero-dependency optional gateway/API summarizer (`llm_client.py`)."""

from __future__ import annotations

import json
from pathlib import Path
import tempfile
import unittest

from hanlin_service.llm_client import resolve_gateway_settings, summarize_recent_conversations
from hanlin_service.onboarding import run_onboarding
from hanlin_service.service import Service, ServiceError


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
                "content": [{"type": "input_text", "text": "我们决定所有新适配器必须保持零第三方依赖"}],
            },
        },
        {
            "timestamp": "2026-12-31T10:00:10Z",
            "type": "response_item",
            "payload": {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "同意，全部只使用 Python 标准库实现。"}],
            },
        },
    ]
    path.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8")
    return path


class LlmClientTests(unittest.TestCase):
    def test_resolve_gateway_settings_missing_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(ServiceError) as ctx:
                resolve_gateway_settings(Path(tmp), env={})
            self.assertEqual(ctx.exception.code, "MODEL_NOT_CONFIGURED")

    def test_resolve_gateway_settings_custom_api_requires_env_key(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(ServiceError) as ctx:
                resolve_gateway_settings(
                    Path(tmp),
                    base_url="https://api.example.com/v1",
                    api_key_env="MY_CUSTOM_KEY",
                    env={},
                )
            self.assertEqual(ctx.exception.code, "MODEL_API_KEY_MISSING")

            resolved = resolve_gateway_settings(
                Path(tmp),
                base_url="https://api.example.com/v1",
                api_key_env="MY_CUSTOM_KEY",
                env={"MY_CUSTOM_KEY": "sk-test-123456"},
            )
            self.assertEqual(resolved["api_key"], "sk-test-123456")

    def test_summarize_recent_conversations_enqueues_pending_only(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fake_home = root / "home"
            workspace = root / "ws"
            workspace.mkdir(parents=True)
            data_root = root / "data"
            config_path = data_root / "config.json"

            _write_codex_session(fake_home / ".codex" / "sessions", workspace, "22222222-3333-4444-5555-666666666666")
            run_onboarding(
                data_root=data_root,
                config_path=config_path,
                project_id="demo-proj",
                yes=True,
                skip_memory_import=True,
                home=fake_home,
                env={},
                probe_fn=lambda host, port, path: port == 3425,
            )

            def fake_request(url: str, *, method: str = "GET", payload=None, headers=None, timeout: int = 60) -> dict:
                if method == "GET" and url.endswith("/models"):
                    return {"data": [{"id": "mock/local-model"}]}
                return {
                    "choices": [
                        {
                            "message": {
                                "content": "```json\n" + json.dumps({
                                    "items": [
                                        {
                                            "layer": "M4",
                                            "kind": "Rule",
                                            "title": "适配器零依赖约束",
                                            "content": "所有新适配器必须保持纯 Python 标准库实现。",
                                            "rationale": "降低外部安装门槛",
                                        }
                                    ]
                                }, ensure_ascii=False) + "\n```"
                            }
                        }
                    ]
                }

            svc = Service(data_root, config_path, "demo-proj", require_strict=False)
            preview = summarize_recent_conversations(svc, project_id="demo-proj", dry_run=True, env={})
            self.assertTrue(preview["ok"])
            self.assertEqual(preview["conversations_planned"], 1)

            result = summarize_recent_conversations(
                svc,
                project_id="demo-proj",
                limit=5,
                env={},
                request_fn=fake_request,
            )
            self.assertTrue(result["ok"])
            self.assertEqual(result["model"], "mock/local-model")
            self.assertEqual(result["proposed_pending"], 1)

            # Must remain strictly Pending; approved memory.json stays empty
            approved = json.loads((data_root / "memory" / "memory.json").read_text(encoding="utf-8"))
            self.assertEqual(approved["entries"], [])
            proposals = list((data_root / "memory" / "proposals").glob("prop-*.json"))
            self.assertEqual(len(proposals), 1)


if __name__ == "__main__":
    unittest.main()
