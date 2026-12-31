import errno
from pathlib import Path
from shutil import copyfileobj
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch
from zipfile import ZipFile

from hanlin_service.vault import Vault, file_sha


class BackupFallback(TestCase):
    def test_exclusive_copy_when_links_are_unavailable(self):
        tmp = Path(__file__).resolve().parents[1] / '_tmp'
        tmp.mkdir(exist_ok=True)
        with TemporaryDirectory(dir=tmp, prefix='backup-fallback-') as directory:
            base = Path(directory).resolve()
            vault = Vault(base / 'vault')
            vault.initialize()
            target = base / 'backup.zip'
            policy = vault.policy()

            with patch('hanlin_service.vault.os.link', side_effect=PermissionError(errno.EACCES, 'links denied')):
                result = vault.backup(target, policy)
            self.assertEqual(result['sha256'], file_sha(target))
            self.assertEqual(result['bytes'], target.stat().st_size)
            with ZipFile(target) as bundle:
                self.assertIsNone(bundle.testzip())
            self.assertTrue(vault.restore(target, policy)['restored'])

            def race(_source, destination):
                destination.write_bytes(b'competing backup')
                raise OSError(errno.ENOTSUP, 'links unsupported')

            concurrent = base / 'concurrent.zip'
            with patch('hanlin_service.vault.os.link', side_effect=race), self.assertRaises(FileExistsError):
                vault.backup(concurrent, policy)
            self.assertEqual(concurrent.read_bytes(), b'competing backup')

            failed = base / 'failed.zip'

            def broken_copy(source, destination, *args):
                if destination.name != str(failed):
                    return copyfileobj(source, destination, *args)
                destination.write(b'partial zip')
                raise OSError(errno.ENOSPC, 'disk full')

            with (patch('hanlin_service.vault.os.link', side_effect=OSError(errno.ENOTSUP, 'links unsupported')),
                  patch('hanlin_service.vault.shutil.copyfileobj', side_effect=broken_copy),
                  self.assertRaisesRegex(OSError, 'disk full')):
                vault.backup(failed, policy)
            self.assertFalse(failed.exists())
