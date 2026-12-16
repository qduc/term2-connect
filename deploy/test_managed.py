import os
import tempfile
import unittest
from unittest.mock import patch

import managed as cd

SHA = 'b' * 40
TAG = 'v0.1.0-preview.1'
BASE = '    image: term2-managed-edge:old\n      context: ./release-old\n'


class ManagedRelease(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(directory.name)
        cd.CONFIG.write_text(BASE)

    def test_tags(self):
        self.assertIsNone(cd.version('main'))
        self.assertIsNone(cd.version('v1.2.3-test'))
        self.assertGreater(cd.version('v1.0.0'), cd.version('v1.0.0-preview.9'))
        refs = f"{SHA} refs/tags/v1.2.3\n{'a'*40} refs/tags/v1.10.0\n{SHA} refs/tags/v1.10.0^{{}}"
        with patch.object(cd, 'output', return_value=refs):
            self.assertEqual(cd.latest(), ('v1.10.0', SHA))

    def test_gate(self):
        jobs = [dict(name=n, conclusion='success') for n in ['standalone', 'term2', 'self-host']]
        self.assertFalse(cd.ready(jobs))
        jobs.append(dict(name='Deploy to vul2', status='in_progress', conclusion=None, steps=[]))
        self.assertFalse(cd.ready(jobs))
        jobs[-1]['steps'].append(dict(name='Confirm release tag and main ancestry', conclusion='success'))
        self.assertTrue(cd.ready(jobs))
        jobs[1]['conclusion'] = 'failure'
        self.assertFalse(cd.ready(jobs))

    @patch.object(cd, 'start')
    @patch.object(cd, 'healthy', return_value=True)
    def test_switch_and_manual_rollback(self, health, start):
        cd.activate(TAG, SHA)
        self.assertEqual(cd.image(cd.CONFIG.read_text()), SHA)
        self.assertEqual(cd.LIVE.read_text().split(), [TAG, SHA])
        self.assertFalse(cd.PENDING.exists())
        cd.rollback()
        self.assertEqual(cd.CONFIG.read_text(), BASE)
        self.assertTrue(cd.PAUSE.exists())

    @patch.object(cd, 'start')
    @patch.object(cd, 'healthy', return_value=False)
    def test_failed_rollout(self, health, start):
        with self.assertRaises(RuntimeError):
            cd.activate(TAG, SHA)
        self.assertEqual(start.call_count, 2)
        self.assertEqual(cd.CONFIG.read_text(), BASE)
        self.assertTrue(cd.PAUSE.exists())
        self.assertFalse(cd.LIVE.exists())
