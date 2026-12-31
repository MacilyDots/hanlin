import hashlib
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
import unittest
from contextlib import closing
from pathlib import Path

from service_fixtures import (
    ANCHOR, CONVERSATION, FILTERED, LEGACY, SEARCH_TEXT, SOURCE,
    fake_sources, real_sources, to_zip,
)
from service_harness import ROOT, TMP, Harness, elapsed_ms, temporary_run, write_json


TOOLS = {
    "list_sources", "list_conversations", "get_conversation", "get_messages", "search_messages",
    "trace_evidence", "list_memories", "search_memories", "get_memory", "propose_memory",
    "refresh_source", "get_scan_status", "get_service_health", "get_project_handoff",
}
NON_READONLY_TOOLS = {"refresh_source", "propose_memory"}
SELECTOR = {"provider": "chatgpt_official", "conversation_id": CONVERSATION, "source_id": SOURCE}


def cli_flags(**arguments):
    return [value for key, arg in arguments.items() for value in ("--" + key.replace("_", "-"), str(arg))]


def database_paths(data):
    state = json.loads((data / "state.json").read_bytes())["payload"]
    generation = state["generation"]
    return data / "normalized" / generation / "archive.sqlite3", data / "index" / generation / "search.sqlite3"


def evidence(name, payload):
    if os.environ.get("HANLIN_TEST_EVIDENCE") == "1":
        (TMP / name).write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


class ServiceStdioTests(unittest.TestCase):
    def setUp(self):
        temp = temporary_run()
        self.h = Harness(temp.name)
        self.report = None

        def clean_run():
            temp.cleanup()
            self.assertFalse(Path(temp.name).exists())
            if self.report:
                evidence(*self.report)

        self.addCleanup(clean_run)

    def tool(self, mcp, name, **kwargs):
        ok, result = mcp.call(name, **kwargs)
        self.assertTrue(ok, (name, result))
        return result

    def tool_error(self, mcp, name, code, **kwargs):
        ok, result = mcp.call(name, **kwargs)
        self.assertFalse(ok, name)
        if isinstance(code, int):
            self.assertEqual(result["code"], code)
        else:
            self.assertEqual(result["error"]["code"], code)

    def cli_error(self, name, code, **kwargs):
        result = self.h.run(name, *cli_flags(**kwargs))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        self.assertEqual(json.loads(result.stderr)["error"]["code"], code)

    def assert_data_omits(self, tokens):
        needles = [token.encode() for token in tokens]
        for path in self.h.data.rglob("*"):
            if path.is_file():
                raw = path.read_bytes()
                for needle in needles:
                    self.assertTrue(needle not in raw, f"Filtered test marker present in {path.relative_to(self.h.data)}")

    def test_subprocess_environment_blocks_network(self):
        result = subprocess.run(
            [sys.executable, "-B", "-c", "import os, socket; "
             "assert not any(k.upper().startswith(('DSH', 'ANTIGRAVITY')) for k in os.environ); "
             "socket.socket()"],
            cwd=ROOT, env=self.h.env, text=True, encoding="utf-8", capture_output=True, timeout=5,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Network disabled in service integration tests", result.stderr)

    def test_cli_and_live_stdio_access_contract(self):
        fake_sources(self.h)
        h = self.h
        h.cli("init")
        self.assertEqual(h.cli("scan")["failed"], 0)
        self.assertEqual(h.cli("doctor")["checks"], {"integrity": "ok", "fts5_trigram": "ok"})
        self.assertEqual(h.cli("status")["health"], "ok")
        self.assertEqual(h.cli("get-conversation", *cli_flags(**SELECTOR))["conversation_id"], CONVERSATION)
        page = h.cli("list-conversations", "--limit", 1, "--offset", 1)
        self.assertEqual((page["total"], page["offset"], page["limit"], len(page["items"])), (2, 1, 1, 1))
        project_page = h.cli("list-conversations", project="permitted-project")
        self.assertEqual([item["conversation_id"] for item in project_page["items"]], [CONVERSATION])
        self.cli_error("search-messages", "INVALID_ARGUMENT", query=SEARCH_TEXT, limit=0)
        self.cli_error("get-conversation", "ACCESS_DENIED", **{**SELECTOR, "conversation_id": "unlisted-chat"})
        backup = h.root / "before-revoke.zip"
        self.assertEqual(h.cli("backup", "--path", backup)["bytes"], backup.stat().st_size)

        with h.mcp() as mcp:
            self.assertEqual(mcp.request("tools/list")["error"]["code"], -32000)
            initial = mcp.initialize()
            self.assertEqual(initial["protocolVersion"], "2024-11-05")
            self.assertIn("tools", initial["capabilities"])
            self.assertEqual(initial["serverInfo"]["name"], "hanlin-service")
            tools = {tool["name"]: tool for tool in mcp.request("tools/list")["result"]["tools"]}
            self.assertEqual(set(tools), TOOLS)
            for name, tool in tools.items():
                self.assertEqual(tool["inputSchema"]["type"], "object")
                self.assertFalse(tool["inputSchema"]["additionalProperties"])
                self.assertEqual(tool["annotations"]["readOnlyHint"], name not in NON_READONLY_TOOLS)
            self.assertEqual(self.tool(mcp, "list_sources"), h.cli("list-sources"))
            self.assertEqual(self.tool(mcp, "list_conversations", limit=1, offset=1), page)
            self.assertEqual(self.tool(mcp, "get_conversation", **SELECTOR)["conversation_id"], CONVERSATION)
            messages = self.tool(mcp, "get_messages", **SELECTOR, start=1, end=2, track="main")
            self.assertEqual([row["node_key"] for row in messages["items"]], ["first", ANCHOR])
            self.assertEqual([row["main_seq"] for row in messages["items"]], [1, 2])
            self.assertIn("[已脱敏/", messages["items"][1]["content"])
            self.assertTrue(FILTERED[0] not in messages["items"][1]["content"])
            filtered = self.tool(mcp, "get_messages", **SELECTOR, start=3, end=5)["items"]
            self.assertEqual([row["content"] for row in filtered], [None, None, None])
            self.assertEqual(filtered[-1]["role"], "system")
            for token in FILTERED:
                self.assertEqual(self.tool(mcp, "search_messages", query=token)["total"], 0)
            for offset in (0, 1):
                hits = self.tool(mcp, "search_messages", **SELECTOR, query=SEARCH_TEXT, limit=1, offset=offset)
                self.assertEqual((hits["total"], hits["offset"], len(hits["items"])), (3, offset, 1))
                self.assertNotIn("content", hits["items"][0])
                self.assertEqual(hits, h.cli("search-messages", *cli_flags(
                    **SELECTOR, query=SEARCH_TEXT, limit=1, offset=offset)))
            self.assertEqual(self.tool(mcp, "search_messages", query="翰林")["total"], 3)
            self.assertEqual(self.tool(mcp, "search_messages", query='" OR *')["total"], 0)
            anchor = self.tool(mcp, "trace_evidence", **SELECTOR, node_key=ANCHOR)
            self.assertTrue(anchor["original_text_verified"])
            self.assertTrue(anchor["whole_source_digest_matches"])
            self.assertEqual(anchor["current_locator"]["pointer"], f"/0/mapping/{ANCHOR}")
            self.assertTrue(FILTERED[0] not in anchor["message"]["content"])
            self.assertEqual(anchor, h.cli("trace-evidence", *cli_flags(**SELECTOR, node_key=ANCHOR)))
            scan = self.tool(mcp, "get_scan_status", provider=SELECTOR["provider"], source_id=SOURCE)
            self.assertEqual(scan["items"][0]["last_scan"]["status"], "ok")
            health_before = self.tool(mcp, "get_service_health")
            self.assertEqual(health_before["checks"]["fts5_trigram"], "ok")
            self.assertEqual(health_before["revocations_active"], 0)
            self.assertRegex(health_before["revocation_revision"], r"^[0-9a-f]{64}$")
            self.tool_error(mcp, "refresh_source", "REFRESH_DISABLED", provider=SELECTOR["provider"], source_id=SOURCE)
            self.tool_error(mcp, "get_messages", -32602, **SELECTOR, start=True)
            self.tool_error(mcp, "get_messages", "INVALID_ARGUMENT", **SELECTOR, start=3, end=1)
            self.tool_error(mcp, "search_messages", -32602, query="")
            self.tool_error(mcp, "search_messages", -32602, query=SEARCH_TEXT, path=str(h.data))
            self.tool_error(mcp, "get_conversation", "ACCESS_DENIED", **{**SELECTOR, "conversation_id": "unlisted-chat"})
            self.tool_error(mcp, "trace_evidence", "ACCESS_DENIED", **SELECTOR, node_key="system")
            self.assertEqual(mcp.request("resources/list")["error"]["code"], -32601)
            self.assert_data_omits(FILTERED)

            with h.mcp("--allow-refresh") as refresh:
                refresh.initialize()
                result = self.tool(refresh, "refresh_source", provider=SELECTOR["provider"], source_id=SOURCE)
                self.assertTrue(result["items"][0]["reused"])
                self.tool_error(refresh, "refresh_source", "ACCESS_DENIED", provider=SELECTOR["provider"], source_id="invented")

            pid = mcp.process.pid
            self.assertIsNone(mcp.process.poll())
            h.cli("revoke", "--provider", SELECTOR["provider"], "--source-id", SOURCE)
            health_after = self.tool(mcp, "get_service_health")
            self.assertEqual(health_after["revocations_active"], 1)
            self.assertNotEqual(health_after["revocation_revision"], health_before["revocation_revision"])
            for name, args in (
                ("get_conversation", SELECTOR), ("get_messages", SELECTOR),
                ("search_messages", {**SELECTOR, "query": SEARCH_TEXT}),
                ("trace_evidence", {**SELECTOR, "node_key": ANCHOR}),
            ):
                self.tool_error(mcp, name, "ACCESS_DENIED", **args)
            self.assertEqual(self.tool(mcp, "search_messages", query=SEARCH_TEXT)["total"], 0)
            self.assertEqual(self.tool(mcp, "list_conversations")["total"], 1)
            self.assertTrue(SOURCE not in json.dumps(self.tool(mcp, "list_sources")))
            self.assertEqual(h.cli("restore", "--path", backup)["retained_denials"], 1)
            self.assertGreater(h.cli("rebuild-index")["indexed_rows"], 0)
            self.tool_error(mcp, "trace_evidence", "ACCESS_DENIED", **SELECTOR, node_key=ANCHOR)
            self.assertEqual(self.tool(mcp, "search_messages", query=SEARCH_TEXT)["total"], 0)
            self.assertEqual(mcp.process.pid, pid)
            self.assertIsNone(mcp.process.poll())
            self.assert_data_omits(FILTERED)

        self.assertEqual(mcp.process.poll(), 0)
        self.assertEqual(refresh.process.poll(), 0)
        with h.mcp() as restarted:
            restarted.initialize()
            self.tool_error(restarted, "get_conversation", "ACCESS_DENIED", **SELECTOR)
        self.assertEqual(restarted.process.poll(), 0)
        self.cli_error("get-conversation", "ACCESS_DENIED", **SELECTOR)
        self.report = ("stdio-verification.json", {
            "passed": True, "tool_names": sorted(TOOLS), "mcp_pid_before_and_after_revoke": pid,
            "same_mcp_process_denial": True, "denial_after_restore_and_restart": True,
            "filtered_tokens_absent_from_data_root": len(FILTERED),
            "mcp_processes_exited_on_eof": [process.pid for process in (mcp.process, refresh.process, restarted.process)],
            "metrics": h.metrics,
        })

    def test_conversation_revocation_preserves_other_conversation_in_same_source(self):
        h = self.h
        fake_sources(h)
        config = json.loads(h.config.read_bytes())
        del config["sources"][0]["conversation_id"]
        write_json(h.config, config)
        h.cli("init")
        self.assertEqual(h.cli("scan")["failed"], 0)
        sibling = {**SELECTOR, "conversation_id": "unlisted-chat"}
        with h.mcp(project="permitted-project") as mcp:
            mcp.initialize()
            self.assertEqual(self.tool(mcp, "list_conversations")["total"], 2)
            self.assertEqual(self.tool(mcp, "get_conversation", **sibling)["conversation_id"], "unlisted-chat")
            self.assertTrue(h.cli("revoke", "--provider", SELECTOR["provider"],
                                  "--conversation-id", CONVERSATION, project="permitted-project")["revoked"])
            self.tool_error(mcp, "get_conversation", "ACCESS_DENIED", **SELECTOR)
            listing = self.tool(mcp, "list_conversations")
            self.assertEqual([item["conversation_id"] for item in listing["items"]], ["unlisted-chat"])
            self.assertEqual(self.tool(mcp, "search_messages", **sibling, query="外部字串")["total"], 1)
        self.assertEqual(mcp.process.poll(), 0)
        self.report = ("conversation-revocation.json", {
            "passed": True, "source_id": SOURCE, "conversation_id_revoked": CONVERSATION,
            "sibling_conversation_visible": "unlisted-chat", "project_id": "permitted-project",
            "mcp_process_exited_on_eof": mcp.process.pid, "metrics": h.metrics,
        })

    @unittest.skipUnless((LEGACY / "authorization.json").exists(), "local legacy authorization is unavailable")
    def test_authorized_real_sources_and_incremental_scan(self):
        h = self.h
        start = time.perf_counter()
        fixture = real_sources(h)
        fixture_ms = elapsed_ms(start)
        chat, dsh, agi = fixture["sources"]
        selectors = [{key: source[key] for key in ("provider", "source_id", "conversation_id")}
                     for source in (chat, dsh, agi)]
        h.cli("init")
        baseline = h.cli("scan")
        self.assertEqual(baseline["failed"], 0)
        self.assertEqual(h.cli("list-conversations")["total"], 3)
        chat_key = fixture["targets"][0][1]
        self.cli_error("trace-evidence", "NOT_FOUND", **selectors[0], node_key=chat_key)
        positions = h.cli("get-messages", *cli_flags(**selectors[0], start=1, end=500))
        self.assertEqual(positions["total"], len(fixture["full"]["mapping"]) - 1)

        path = Path(chat["path"])
        to_zip(path, fixture["member"], fixture["full"])
        full_sha = hashlib.sha256(path.read_bytes()).hexdigest()
        self.assertNotEqual(full_sha, fixture["baseline_sha256"])
        continuation = h.cli("scan", "--provider", chat["provider"], "--source-id", chat["source_id"])
        self.assertEqual(continuation["failed"], 0)
        self.assertEqual([item["inserted"] for item in continuation["items"]], [1])
        self.assertEqual([item["unchanged"] for item in continuation["items"]], [positions["total"]])
        self.assertEqual(h.cli("get-messages", *cli_flags(**selectors[0], start=1, end=500))["total"], positions["total"] + 1)
        term = "候选实验设计"
        cli_results = h.cli("search-messages", *cli_flags(**selectors[0], query=term, limit=100))
        self.assertIn(chat_key, [row["node_key"] for row in cli_results["items"]])

        lookups = []
        start = time.perf_counter()
        with h.mcp() as mcp:
            mcp.initialize()
            init_ms = elapsed_ms(start)
            start = time.perf_counter()
            self.assertEqual(self.tool(mcp, "search_messages", **selectors[0], query=term, limit=100), cli_results)
            mcp_fts_ms = elapsed_ms(start)
            for (_, key, quote), selector in zip(fixture["targets"], selectors, strict=True):
                start = time.perf_counter()
                result = self.tool(mcp, "trace_evidence", **selector, node_key=key)
                trace_ms = elapsed_ms(start)
                self.assertTrue(result["original_text_verified"])
                self.assertTrue(result["whole_source_digest_matches"])
                message = result["message"]
                self.assertEqual(message["node_key"], key)
                self.assertTrue(quote in message["content"], f"Saved anchor mismatch for {selector['provider']}")
                seq = message["seq"]
                page = self.tool(mcp, "get_messages", **selector, start=seq, end=seq)
                self.assertEqual([row["node_key"] for row in page["items"]], [key])
                lookups.append({**selector, "node_key": key, "seq": seq, "verified": True,
                                "locator": result["current_locator"], "trace_ms": trace_ms})
            dsh_page = self.tool(mcp, "get_messages", **selectors[1], start=1, end=150)
            host_rows = [row for row in dsh_page["items"] if row["source_reference"].get("host_injected")]
            self.assertGreater(len(host_rows), 0)
            for host in host_rows:
                self.assertEqual(host["role"], "system")
                self.assertIsNone(host["content"])
                self.assertFalse(host["extraction_eligible"])
            self.tool_error(mcp, "trace_evidence", "ACCESS_DENIED", **selectors[1], node_key=host_rows[0]["node_key"])
        self.assertEqual(mcp.process.poll(), 0)

        archive, index = database_paths(h.data)
        with closing(sqlite3.connect(index.as_uri() + "?mode=ro", uri=True)) as db:
            definition = db.execute("SELECT sql FROM sqlite_schema WHERE name='text_search'").fetchone()[0]
            self.assertRegex(definition, re.compile(r"\bfts5\b.*\btrigram\b", re.I))
            n_rows = db.execute("SELECT count(*) FROM text_search").fetchone()[0]
        self.assertGreater(n_rows, 0)
        self.report = ("real-benchmark.json", {
            "passed": True, "fixture_prepare_ms": fixture_ms,
            "official_source": {"member": fixture["member"], "member_bytes": fixture["original_member_bytes"],
                "original_pointer": fixture["original_pointer"],
                "expected_original_sha256_from_authorization": fixture["original_expected_sha256"],
                "original_whole_zip_digest_checked": False, "baseline_subset_sha256": fixture["baseline_sha256"],
                "continuation_subset_sha256": full_sha, "baseline_nodes": positions["total"],
                "continuation_nodes": positions["total"] + 1},
            "baseline_scan": baseline, "incremental_scan": continuation, "lookups": lookups,
            "mcp_initialize_ms": init_ms, "mcp_fts_roundtrip_ms": mcp_fts_ms,
            "dsh_host_metadata_rows_without_content_in_first_150_positions": len(host_rows),
            "mcp_process_exited_on_eof": mcp.process.pid,
            "cli_subprocess_ms_includes_startup": True, "archive_sqlite_bytes": archive.stat().st_size,
            "fts_sqlite_bytes": index.stat().st_size, "fts_rows": n_rows,
            "peak_memory_measure": "Windows GetProcessMemoryInfo PeakWorkingSetSize" if os.name == "nt" else None,
            "metrics": h.metrics,
        })


if __name__ == "__main__":
    unittest.main()
