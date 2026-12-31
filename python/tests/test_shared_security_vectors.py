"""Shared security vectors: Python frozen redaction/path/revocation rules."""

from __future__ import annotations

import json
import os
from pathlib import Path
import re
import unittest

from hanlin_service.access import Access
from hanlin_service.adapters._common import clean
from hanlin_service.discovery import _FORBIDDEN_WORKSPACE_PART
from hanlin_service.vault import ServiceError, policy_validate


def load_vectors() -> dict:
    override = os.environ.get("HANLIN_SECURITY_VECTORS", "").strip()
    candidates = []
    if override:
        candidates.append(Path(override))
    repository = Path(__file__).resolve().parents[1]
    candidates.append(repository.parent / "desktop" / "tests" / "security-vectors.json")
    for candidate in candidates:
        if candidate.is_file():
            return json.loads(candidate.read_text(encoding="utf-8"))
    raise FileNotFoundError(
        "shared security vectors not found; set HANLIN_SECURITY_VECTORS or keep "
        "desktop and python in the same Monorepo checkout"
    )


class SharedSecurityVectorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.vectors = load_vectors()

    def test_schema_version(self) -> None:
        self.assertEqual(self.vectors["schemaVersion"], 1)

    def test_redaction_vectors_match_python_frozen_rules(self) -> None:
        for entry in self.vectors["redaction"]:
            with self.subTest(vector=entry["id"]):
                redacted, hits = clean(entry["input"])
                self.assertEqual(redacted, entry["expectedText"])
                self.assertEqual(dict(hits), entry["expectedHits"])
                self.assertEqual(bool(hits), entry["expectedSensitive"])

    def test_credential_path_vectors_match_discovery_policy(self) -> None:
        for entry in self.vectors["credentialPaths"]:
            with self.subTest(path=entry["path"]):
                parts = [part for part in re.split(r"[\\/]+", entry["path"]) if part]
                blocked = any(_FORBIDDEN_WORKSPACE_PART.match(part) for part in parts)
                self.assertEqual(bool(blocked), entry["blocked"])

    def test_revocation_vectors_match_fail_closed_semantics(self) -> None:
        for entry in self.vectors["revocation"]:
            with self.subTest(vector=entry["id"]):
                kind = entry["storeKind"]
                authorized = False
                if kind == "missing":
                    policy = policy_validate({"version": 1, "denials": []})
                    rule = {
                        "provider": "dsh",
                        "source_id": "src-shared",
                        "conversation_id": entry["sessionId"],
                        "project_id": "proj-shared",
                    }
                    access = Access([rule], policy, "proj-shared")
                    authorized = not access.denied(rule, entry["sessionId"])
                elif kind == "ready":
                    denials = [
                        {
                            "provider": "dsh",
                            "source_id": "src-shared",
                            "conversation_id": session_id,
                            "project": None,
                            "revoked_at": "2026-12-28T00:00:00+00:00",
                        }
                        for session_id in entry["revokedSessionIds"]
                    ]
                    policy = policy_validate({"version": 1, "denials": denials})
                    rule = {
                        "provider": "dsh",
                        "source_id": "src-shared",
                        "conversation_id": entry["sessionId"],
                        "project_id": "proj-shared",
                    }
                    access = Access([rule], policy, "proj-shared")
                    authorized = not access.denied(rule, entry["sessionId"])
                elif kind == "corrupt":
                    with self.assertRaises(json.JSONDecodeError):
                        json.loads("{not-json")
                elif kind == "invalid":
                    with self.assertRaises(ServiceError):
                        policy_validate({"version": 1, "denials": "bad"})
                elif kind == "unsupported":
                    with self.assertRaises(ServiceError):
                        policy_validate({"version": 2, "denials": []})
                else:
                    self.fail(f"unknown storeKind in shared vector: {kind}")
                self.assertEqual(authorized, entry["expectedAuthorized"])


if __name__ == "__main__":
    unittest.main()
