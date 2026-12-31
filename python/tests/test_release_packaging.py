"""Release packaging and install/init boundary regressions (standard library only)."""

from __future__ import annotations

import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from zipfile import ZipFile

from hanlin_service.access import load_grants
from hanlin_service.vault import ServiceError, Vault

VERSION = "0.1.0"
PACKAGE_NAME = f"hanlin-service-{VERSION}"


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


class ReleasePackagingTests(unittest.TestCase):
    @staticmethod
    def load_build_release():
        root = Path(__file__).resolve().parents[1]
        script = root / "packaging" / "build_release.py"
        if not script.is_file():
            return None
        spec = importlib.util.spec_from_file_location("hanlin_build_release", script)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def test_explicit_production_whitelist_blocks_experiment_and_wangchao(self) -> None:
        module = self.load_build_release()
        if module is None:
            self.skipTest("packaging/build_release.py is not part of the Python subpackage")
        files = module.selected_source_files()
        self.assertTrue(files)
        self.assertFalse(any("experiment" in path.casefold() for path in files))
        self.assertFalse(any("wangchao" in path.casefold() for path in files))
        self.assertNotIn("hanlin_service/experiment.py", files)
        self.assertNotIn("WANGCHAO-INTEGRATION-EVAL.json", files)
        self.assertFalse(any(path.startswith("integrations/wangchao/") for path in files))
        self.assertFalse(any(path.startswith("tests/") for path in files))
        mapping = module.dist_mapping(files)
        self.assertFalse(any(
            "experiment" in path.casefold() or "wangchao" in path.casefold()
            for path in mapping
        ))
        for required in (
            "hanlin_service/service.py",
            "hanlin_service/memory.py",
            "install.ps1",
            "schedule-task.ps1",
        ):
            self.assertIn(required, mapping)

    def test_init_accepts_only_installer_copied_config(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "config.json").write_text('{"sources":[]}', encoding="utf-8")
            result = Vault(root).initialize()
            self.assertEqual(result, {"initialized": True, "schema_version": 2})
            self.assertTrue((root / ".service.lock").is_file())

    def test_init_rejects_other_preexisting_entry(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "config.json").write_text('{"sources":[]}', encoding="utf-8")
            (root / "unexpected.txt").write_text("do not overwrite", encoding="utf-8")
            with self.assertRaises(ServiceError) as caught:
                Vault(root).initialize()
            self.assertEqual(caught.exception.code, "ALREADY_INITIALIZED")
            self.assertEqual((root / "unexpected.txt").read_text(encoding="utf-8"), "do not overwrite")

    def test_backup_accepts_the_documented_data_backups_directory(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            vault = Vault(root)
            vault.initialize()
            backups = root / "backups"
            target = backups / "before-change.zip"
            result = vault.backup(target, vault.policy())
            self.assertTrue(target.is_file())
            self.assertEqual(result["bytes"], target.stat().st_size)

    def test_init_creates_empty_backups_directory(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            vault = Vault(Path(directory))
            vault.initialize()
            self.assertEqual(list((vault.root / "backups").iterdir()), [])

    def test_example_config_is_structural_only_and_has_no_real_source(self) -> None:
        root = Path(__file__).resolve().parents[1]
        rules = load_grants(root / "config.example.json")
        self.assertEqual({rule["provider"] for rule in rules}, {
            "chatgpt_official", "chatgpt_incremental", "dot", "dsh", "antigravity",
        })
        self.assertTrue(all(rule["description"].startswith("EXAMPLE ONLY:") for rule in rules))
        self.assertTrue(all(Path(rule["path"]).is_absolute() for rule in rules))
        self.assertTrue(all(rule["path"].startswith("C:\\Hanlin\\authorized\\") for rule in rules))

    def test_release_manifest_archive_and_source_tree_hashes(self) -> None:
        root = Path(__file__).resolve().parents[1]
        package = root / "dist" / PACKAGE_NAME
        archive = root / "dist" / f"{PACKAGE_NAME}.zip"
        if not package.is_dir() or not archive.is_file():
            self.skipTest("distribution has not been assembled in this checkout")
        manifest_path = package / "RELEASE-MANIFEST.json"
        self.assertEqual(manifest_path.read_bytes(), (root / "RELEASE-MANIFEST.json").read_bytes())
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        self.assertEqual(manifest["version"], VERSION)
        self.assertTrue(manifest["self_excluded"])
        listed = {item["path"]: item for item in manifest["files"]}
        actual = {
            path.relative_to(package).as_posix()
            for path in package.rglob("*")
            if path.is_file() and path.name != "RELEASE-MANIFEST.json"
        }
        self.assertEqual(set(listed), actual)
        for relative in actual:
            self.assertNotIn("experiment", relative.casefold(), relative)
            self.assertNotIn("wangchao", relative.casefold(), relative)
        for relative, item in listed.items():
            target = package / relative
            self.assertEqual(target.stat().st_size, item["size"], relative)
            self.assertEqual(digest(target), item["sha256"], relative)
        self.assertFalse(any(part in {"_tmp", "hanlin-data", "__pycache__"} for path in actual for part in Path(path).parts))
        self.assertNotIn("config.json", actual)
        self.assertNotIn("INSTALL-RECEIPT.json", actual)
        for item in manifest["source_tree"]["files"]:
            self.assertNotIn("experiment", item["path"].casefold(), item["path"])
            self.assertNotIn("wangchao", item["path"].casefold(), item["path"])
            target = root / item["path"]
            self.assertEqual(target.stat().st_size, item["size"], item["path"])
            self.assertEqual(digest(target), item["sha256"], item["path"])
        with ZipFile(archive) as bundle:
            expected = sorted(f"{PACKAGE_NAME}/{path}" for path in actual | {"RELEASE-MANIFEST.json"})
            self.assertEqual(sorted(bundle.namelist()), expected)
            for name in bundle.namelist():
                self.assertEqual(hashlib.sha256(bundle.read(name)).hexdigest(),
                                 digest(package / name.removeprefix(PACKAGE_NAME + "/")), name)


if __name__ == "__main__":
    unittest.main()
