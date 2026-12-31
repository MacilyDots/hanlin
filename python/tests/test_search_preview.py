"""Tests for search_messages include_preview mode (snippet, title fallback, dedup, security)."""

from __future__ import annotations

from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

from service_fixtures import CONVERSATION, FILTERED, SEARCH_TEXT, SOURCE, fake_sources
from service_harness import Harness, write_json


def _archive_db(data_root: Path) -> Path:
    gen = json.loads((data_root / "state.json").read_bytes())["payload"]["generation"]
    return data_root / "normalized" / gen / "archive.sqlite3"


class SearchPreviewTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="hanlin-sp-")
        self.addCleanup(self._tmp.cleanup)
        self.h = Harness(self._tmp.name)

    def _tool(self, mcp, name, **kwargs):
        ok, res = mcp.call(name, **kwargs)
        self.assertTrue(ok, (name, res))
        return res

    def test_preview_default_false_preserves_contract_and_true_returns_snippet_title_dedup(self):
        fake_sources(self.h)
        h = self.h
        h.cli("init")
        self.assertEqual(h.cli("scan")["failed"], 0)

        # 验证 conversations.title 为 NULL 时回退首条 human 消息；并插入 tool 噪音行验证默认屏蔽
        db_path = _archive_db(h.data)
        with closing(sqlite3.connect(db_path)) as conn:
            conn.row_factory = sqlite3.Row
            row = conn.execute(
                "SELECT binding, conversation_id, source_reference, redactions FROM revisions "
                "WHERE conversation_id=? AND is_head=1 LIMIT 1",
                (CONVERSATION,),
            ).fetchone()
            conn.execute(
                "UPDATE conversations SET title=NULL WHERE binding=? AND conversation_id=?",
                (row["binding"], CONVERSATION),
            )
            conn.execute(
                """INSERT INTO revisions(binding,conversation_id,node_key,message_id,parent_key,parent_message_id,
                   role,timestamp,changed,kind,seq,main_seq,content,content_hash,source_reference,original_hash,
                   signature,revision,is_head,redactions)
                   VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)""",
                (
                    row["binding"], CONVERSATION, "tool-noise-1", "tool-msg-1", None, None,
                    "tool", "2099-01-01T00:00:00+00:00", None, "pwsh", 999, 999,
                    f"TOOL_NOISE {SEARCH_TEXT} api_key=sk-shouldneverleak1234567890 .credentials.yaml",
                    "hash-tool", row["source_reference"], "orig-tool", "sig-tool", 1, row["redactions"],
                ),
            )
            conn.commit()
        h.cli("rebuild-index")

        with h.mcp() as mcp:
            mcp.initialize()
            tools = {t["name"]: t for t in mcp.request("tools/list")["result"]["tools"]}
            sm = tools["search_messages"]
            self.assertTrue(sm["annotations"]["readOnlyHint"])
            self.assertEqual(sm["inputSchema"]["properties"]["include_preview"], {"type": "boolean"})

            # 1) 默认 include_preview=False 保持既有契约（无 content/snippet/conversation_title）
            plain = self._tool(mcp, "search_messages", query=SEARCH_TEXT, limit=5)
            self.assertGreaterEqual(len(plain["items"]), 1)
            for item in plain["items"]:
                self.assertNotIn("content", item)
                self.assertNotIn("snippet", item)
                self.assertNotIn("conversation_title", item)

            # 2) include_preview=True 返回脱敏 snippet、可读标题回退、过滤 tool、同会话去重且仍无 content
            prev = self._tool(mcp, "search_messages", query=SEARCH_TEXT, limit=5, include_preview=True)
            self.assertEqual(len(prev["items"]), 1, "同会话多条命中应去重为 1 条")
            hit = prev["items"][0]
            self.assertNotIn("content", hit)
            self.assertIn(hit["role"], ("human", "assistant"))
            self.assertNotEqual(hit["role"], "tool")
            self.assertIn(SEARCH_TEXT, hit["snippet"])
            self.assertNotIn("TOOL_NOISE", hit["snippet"])
            self.assertNotIn("sk-shouldneverleak", hit["snippet"])
            self.assertTrue(hit["conversation_title"])
            self.assertEqual(hit["provider_label"], "ChatGPT")
            self.assertIsInstance(prev["has_more"], bool)

            # 3) 短词（<3 字符）在 include_preview=True 下正常命中并去重
            short = self._tool(mcp, "search_messages", query="翰林", limit=5, include_preview=True)
            self.assertEqual(len(short["items"]), 1)
            self.assertIn("翰林", short["items"][0]["snippet"])

            # 4) 敏感过滤词与非法参数均被拦截
            for token in FILTERED:
                self.assertEqual(
                    len(self._tool(mcp, "search_messages", query=token, include_preview=True)["items"]),
                    0,
                )
            ok, err = mcp.call("search_messages", query=SEARCH_TEXT, include_preview="yes")
            self.assertFalse(ok)
            self.assertEqual(err["code"], -32602)

            # 5) 撤权 fail-closed：撤销会话后 include_preview=True 立即不可见
            h.cli("revoke", "--provider", "chatgpt_official", "--source-id", SOURCE)
            after_revoke = self._tool(mcp, "search_messages", query=SEARCH_TEXT, include_preview=True)
            self.assertEqual(after_revoke["items"], [])
            after_short = self._tool(mcp, "search_messages", query="翰林", include_preview=True)
            self.assertEqual(after_short["items"], [])

    def test_preview_respects_dot_isolation_and_sanitizes_credentials_text(self):
        fake_sources(self.h)
        h = self.h
        h.cli("init")
        self.assertEqual(h.cli("scan")["failed"], 0)

        # 插入一条包含疑似 .env / .credentials / 密钥文本的 human 消息，验证预览 snippet 脱敏
        db_path = _archive_db(h.data)
        with closing(sqlite3.connect(db_path)) as conn:
            conn.row_factory = sqlite3.Row
            row = conn.execute(
                "SELECT binding, conversation_id, source_reference, redactions FROM revisions "
                "WHERE conversation_id=? AND is_head=1 LIMIT 1",
                (CONVERSATION,),
            ).fetchone()
            conn.execute(
                """INSERT INTO revisions(binding,conversation_id,node_key,message_id,parent_key,parent_message_id,
                   role,timestamp,changed,kind,seq,main_seq,content,content_hash,source_reference,original_hash,
                   signature,revision,is_head,redactions)
                   VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)""",
                (
                    row["binding"], CONVERSATION, "sec-check-1", "sec-msg-1", None, None,
                    "human", "2099-02-01T00:00:00+00:00", None, "text", 998, 998,
                    "关于游戏策划请不要读取 .credentials.yaml 或 .env 里 api_key=sk-testsecret999999999999 的配置",
                    "hash-sec", row["source_reference"], "orig-sec", "sig-sec", 1, row["redactions"],
                ),
            )
            conn.commit()
        h.cli("rebuild-index")

        # 启用 strict_scope=True 并补全 chatgpt 来源 sha256，同时加入一个合法 Dot 来源，真实检验 --read-only 下 Dot 硬隔离 + 脱敏
        cfg = json.loads(h.config.read_bytes())
        cfg["strict_scope"] = True
        strict_sources = []
        for s in cfg["sources"]:
            if s.get("project_id") == "permitted-project" and s.get("conversation_id"):
                s = dict(s)
                if not s.get("sha256") and s.get("provider", "").startswith("chatgpt_"):
                    s["sha256"] = hashlib.sha256(Path(s["path"]).read_bytes()).hexdigest()
                strict_sources.append(s)
        dot_file = Path(self._tmp.name) / "dot-export.json"
        dot_file.write_text(json.dumps({
            "conversation_id": "dot-conv-1",
            "title": "Dot 隐私日记",
            "messages": [{"id": "d1", "role": "unknown", "content": "Dot 游戏策划机密内容", "timestamp": "2026-10-18T00:00:00Z"}],
        }, ensure_ascii=False), encoding="utf-8")
        strict_sources.append({
            "provider": "dot",
            "source_id": "dot-strict",
            "path": str(dot_file),
            "project_id": "permitted-project",
            "conversation_id": "dot-conv-1",
            "permission_scope": "local_audit",
        })
        cfg["sources"] = strict_sources
        write_json(h.config, cfg)

        with h.mcp("--read-only", project="permitted-project") as mcp:
            mcp.initialize()
            ok, err = mcp.call("search_messages", provider="dot", query="游戏策划", include_preview=True)
            self.assertFalse(ok)
            self.assertEqual(err["error"]["code"], "ACCESS_DENIED")

            res = self._tool(mcp, "search_messages", query="游戏策划", include_preview=True)
            self.assertEqual(len(res["items"]), 1)
            self.assertNotEqual(res["items"][0]["provider"], "dot")
            snip = res["items"][0]["snippet"]
            self.assertIn("游戏策划", snip)
            self.assertNotIn("sk-testsecret999999999999", snip)
            self.assertNotIn(".credentials.yaml", snip)
            self.assertNotIn(".env", snip)


if __name__ == "__main__":
    unittest.main()
