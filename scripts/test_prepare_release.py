import base64
import hashlib
import io
import json
import tarfile
import unittest
from unittest.mock import patch

import prepare_release as release

VERSION = "1.0.142"
MANIFEST = ("package.json", b'{"name":"diffio","version":"1.0.142"}')
SOURCE = ("dist/version.js", b'exports.DIFFIO_SDK_VERSION = "1.0.142";')
README = ("README.md", b"Install the SDK")


def pack(*files, mtime=1, mode=0o644):
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w:gz") as archive:
        for name, data in files:
            entry = tarfile.TarInfo("package/" + name)
            entry.size = len(data)
            entry.mode = mode
            entry.mtime = mtime
            archive.addfile(entry, io.BytesIO(data))
    return output.getvalue()


def registry(raw):
    dist = {
        "tarball": f"{release.REGISTRY}/-/diffio-{VERSION}.tgz",
        "integrity": "sha512-" + base64.b64encode(hashlib.sha512(raw).digest()).decode(),
    }
    info = {"name": "diffio", "version": VERSION, "dist": dist}
    return {"dist-tags": {"latest": VERSION}, "versions": {VERSION: info}}


class ReleaseTests(unittest.TestCase):
    def test_compare_contents_not_archive_headers(self):
        expected = release.contents(pack(MANIFEST, SOURCE, README), VERSION)
        reordered = pack(README, SOURCE, MANIFEST, mtime=321, mode=0o600)
        self.assertEqual(expected, release.contents(reordered, VERSION))
        for changed in (
            pack(MANIFEST, SOURCE),
            pack(MANIFEST, SOURCE, README, ("dist/extra.js", b"")),
            pack(MANIFEST, SOURCE, ("README.md", b"new docs")),
            pack(MANIFEST, ("dist/version.js", SOURCE[1] + b"// new"), README),
            pack(MANIFEST, SOURCE, README, mode=0o755),
        ):
            self.assertNotEqual(expected, release.contents(changed, VERSION))

    def test_invalid_archives(self):
        for raw in (pack(MANIFEST, MANIFEST), pack(MANIFEST, ("../outside", b""))):
            with self.assertRaises(ValueError):
                release.contents(raw, VERSION)
        with self.assertRaises(ValueError):
            release.contents(pack(MANIFEST), "1.0.141")

    def test_missing_registry_or_invalid_digest_cannot_release(self):
        for error in (OSError(), TimeoutError()):
            with patch.object(release, "download", side_effect=error), self.assertRaises(OSError):
                release.prepare()
        with (
            patch.object(
                release, "download", side_effect=[json.dumps(registry(b"other")), pack(MANIFEST)]
            ),
            self.assertRaisesRegex(ValueError, "integrity"),
        ):
            release.prepare()

    def test_build_uses_latest_and_only_changes_get_a_version(self):
        raw = pack(MANIFEST, SOURCE, README)
        reference = registry(raw)
        for added, expected in [(False, None), (True, "1.0.143")]:
            candidate = release.contents(raw, VERSION)
            if added:
                candidate["package/dist/new.js"] = (0, b"new file")
            with (
                patch.object(release, "download", side_effect=[json.dumps(reference), raw]),
                patch.object(release, "build", return_value=candidate) as build,
                patch.object(release, "stamp") as stamp,
                patch.object(release.Path, "read_text", return_value='{"version":"1.0.0"}'),
            ):
                self.assertEqual(release.prepare(), (VERSION, expected))
                build.assert_called_once_with(VERSION)
                if expected:
                    stamp.assert_called_once_with(expected)
                else:
                    stamp.assert_not_called()

    def test_preserves_newer_version_and_rejects_conflicts(self):
        self.assertEqual(release.target("2.0.0", VERSION), "2.0.0")
        self.assertEqual(release.target(VERSION, VERSION), "1.0.143")
        with self.assertRaises(ValueError):
            release.target("1.0.143-rc.1", VERSION)
        with (
            patch.object(
                release, "published_package", return_value=(VERSION, {}, {"1.0.143": {}})
            ),
            patch.object(release, "build", return_value={"new": b""}),
            patch.object(release.Path, "read_text", return_value='{"version":"1.0.0"}'),
            self.assertRaisesRegex(ValueError, "already exists"),
        ):
            release.prepare()
