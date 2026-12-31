import json
from pathlib import Path
import tempfile
import unittest

from hanlin_service.mcp_connect import apply_mcp_connect, discover_mcp_hosts


class McpConnectTests(unittest.TestCase):
    def test_discover_dry_run_apply_and_backup(self) -> None:
        with tempfile.TemporaryDirectory(prefix="hanlin-py-mcp-connect-") as tmp_str:
            home = Path(tmp_str) / "home"
            env = {"APPDATA": str(home / "AppData" / "Roaming")}

            cursor_dir = home / ".cursor"
            cursor_dir.mkdir(parents=True, exist_ok=True)
            cursor_cfg = cursor_dir / "mcp.json"
            cursor_cfg.write_text(
                json.dumps({"mcpServers": {"keep": {"command": "node", "args": ["x.js"]}}}, indent=2) + "\n",
                encoding="utf-8",
            )

            codex_dir = home / ".codex"
            codex_dir.mkdir(parents=True, exist_ok=True)
            codex_cfg = codex_dir / "config.toml"
            codex_cfg.write_text(
                '# Keep comment\nmodel = "gpt-5"\n\n[mcp_servers.other]\ncommand = "python"\nargs = ["-V"]\n',
                encoding="utf-8",
            )

            gemini_dir = home / ".gemini"
            gemini_dir.mkdir(parents=True, exist_ok=True)
            gemini_cfg = gemini_dir / "settings.json"
            gemini_cfg.write_text("{ malformed", encoding="utf-8")

            hosts = discover_mcp_hosts(home=home, env=env, platform="win32")
            by_id = {h["id"]: h for h in hosts}
            self.assertEqual(by_id["cursor"]["status"], "ready")
            self.assertEqual(by_id["codex"]["status"], "ready")
            self.assertEqual(by_id["windsurf"]["status"], "not_installed")

            spec = {"command": "python", "args": ["-B", "C:\\hanlin\\hanlin-entry.py", "mcp"]}

            dry = apply_mcp_connect(
                target_ids=["cursor", "codex", "gemini_cli"],
                mcp_server_spec=spec,
                dry_run=True,
                home=home,
                env=env,
                platform="win32",
            )
            self.assertTrue(dry["ok"])
            self.assertTrue(dry["dry_run"])
            res_map = {r["id"]: r for r in dry["results"]}
            self.assertEqual(res_map["cursor"]["action"], "merge")
            self.assertEqual(res_map["codex"]["action"], "merge")
            self.assertEqual(res_map["gemini_cli"]["action"], "error")

            applied = apply_mcp_connect(
                target_ids=["cursor", "codex", "gemini_cli"],
                mcp_server_spec=spec,
                dry_run=False,
                home=home,
                env=env,
                platform="win32",
            )
            applied_map = {r["id"]: r for r in applied["results"]}
            self.assertTrue(Path(applied_map["cursor"]["backup_file"]).exists())
            self.assertTrue(Path(applied_map["codex"]["backup_file"]).exists())

            cur_doc = json.loads(cursor_cfg.read_text(encoding="utf-8"))
            self.assertIn("keep", cur_doc["mcpServers"])
            self.assertEqual(cur_doc["mcpServers"]["wangchao"], spec)

            codex_text = codex_cfg.read_text(encoding="utf-8")
            self.assertIn("# Keep comment", codex_text)
            self.assertIn("[mcp_servers.other]", codex_text)
            self.assertIn("[mcp_servers.wangchao]", codex_text)
            self.assertEqual(gemini_cfg.read_text(encoding="utf-8"), "{ malformed")

            skipped = apply_mcp_connect(
                target_ids=["cursor", "codex"],
                mcp_server_spec=spec,
                dry_run=False,
                overwrite_existing=False,
                home=home,
                env=env,
                platform="win32",
            )
            self.assertEqual({r["id"]: r["action"] for r in skipped["results"]}, {
                "cursor": "skip_connected",
                "codex": "skip_connected",
            })


if __name__ == "__main__":
    unittest.main()
