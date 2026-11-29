#!/usr/bin/env python3
"""Offline Docker-export identity regressions."""

import gzip
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "verify", Path(__file__).with_name("verify-chat-smoke-export.py")
)
verifier = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verifier)
SOURCE = "1" * 40
LABEL = "org.opencontainers.image.revision"


def digest(payload):
    return "sha256:" + hashlib.sha256(payload).hexdigest()


def fixture(path, arch, *, compressed=False, tamper=False, duplicate=False, missing_layer=False):
    files = {"oci-layout": b'{"imageLayoutVersion":"1.0.0"}'}

    def add(payload, media_type):
        if isinstance(payload, dict):
            payload = json.dumps(payload).encode()
        identity = digest(payload)
        files["blobs/sha256/" + identity[7:]] = payload
        return {"digest": identity, "size": len(payload), "mediaType": media_type}

    raw_layer = b"synthetic layer stream"
    layer = add(
        gzip.compress(raw_layer) if compressed else raw_layer,
        verifier.LAYER + ("+gzip" if compressed else ""),
    )
    diff_id = digest(raw_layer)
    config = add({
        "os": "linux",
        "architecture": arch,
        "config": {"Labels": {LABEL: SOURCE}},
        "rootfs": {"type": "layers", "diff_ids": [diff_id]},
    }, verifier.CONFIG)
    manifest = add({"schemaVersion": 2, "layers": [layer], "config": config}, verifier.MANIFEST)
    files["index.json"] = json.dumps({"schemaVersion": 2, "manifests": [manifest]}).encode()
    if tamper:
        name = "blobs/sha256/" + layer["digest"][7:]
        files[name] = b"x" * layer["size"]
    if missing_layer:
        del files["blobs/sha256/" + layer["digest"][7:]]
    entries = list(files.items())
    if duplicate:
        entries.append(("index.json", files["index.json"]))
    with tarfile.open(path, "w") as tar:
        for name, payload in entries:
            entry = tarfile.TarInfo(name)
            entry.size = len(payload)
            tar.addfile(entry, io.BytesIO(payload))
    docker = {
        "Id": config["digest"], "Os": "linux", "Architecture": arch,
        "Config": {"Labels": {LABEL: SOURCE}}, "RootFS": {"Layers": [diff_id]},
    }
    return docker, manifest


class VerifyTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "image.tar"

    def test_native_receipts(self):
        for arch, compressed in [("amd64", False), ("arm64", True)]:
            with self.subTest(arch=arch):
                docker, manifest = fixture(self.path, arch, compressed=compressed)
                raw, receipt = verifier.verify(self.path, docker, arch, SOURCE)
                self.assertEqual(receipt["runnerPlatformManifestDigest"], digest(raw))
                self.assertEqual(receipt["runnerPlatformManifestDigest"], manifest["digest"])
                self.assertEqual(receipt["runnerConfigDigest"], docker["Id"])
                self.assertNotEqual(receipt["runnerConfigDigest"], manifest["digest"])
                self.assertEqual(receipt["exportArchiveDigest"], digest(self.path.read_bytes()))

    def test_encoded_and_decoded_limits_are_independent(self):
        docker, _ = fixture(self.path, "amd64", compressed=True)
        _, receipt = verifier.verify(self.path, docker, "amd64", SOURCE)
        expected = len(b"synthetic layer stream")
        self.assertEqual(receipt["decodedLayerSizesBytes"], [expected])
        with patch.object(verifier, "MAX_DECODED_LAYER", expected - 1):
            with self.assertRaisesRegex(ValueError, "decoded layer 1 exceeds evidence size limit"):
                verifier.verify(self.path, docker, "amd64", SOURCE)
        with patch.object(verifier, "MAX_DECODED_IMAGE", expected - 1):
            with self.assertRaisesRegex(ValueError, "decoded layer 1 exceeds evidence size limit"):
                verifier.verify(self.path, docker, "amd64", SOURCE)
        with patch.object(verifier, "MAX_ENCODED_LAYER", expected):
            with self.assertRaisesRegex(ValueError, "tar member exceeds evidence size limit"):
                verifier.verify(self.path, docker, "amd64", SOURCE)

    def test_wrong_image_revision_or_platform(self):
        docker, _ = fixture(self.path, "amd64")
        with self.assertRaisesRegex(ValueError, "source revision"):
            verifier.verify(self.path, docker, "amd64", "2" * 40)
        with self.assertRaisesRegex(ValueError, "platform mismatch"):
            verifier.verify(self.path, docker, "arm64", SOURCE)
        with self.assertRaisesRegex(ValueError, "not the tested"):
            verifier.verify(self.path, {**docker, "Id": digest(b"other")}, "amd64", SOURCE)

    def test_missing_export_blob_rejected(self):
        docker, _ = fixture(self.path, "amd64", missing_layer=True, compressed=True)
        with self.assertRaisesRegex(ValueError, "missing tar member: blobs/sha256/"):
            verifier.verify(self.path, docker, "amd64", SOURCE)

    def test_tampered_layer_and_duplicate_rejected(self):
        docker, _ = fixture(self.path, "amd64", tamper=True)
        with self.assertRaisesRegex(ValueError, "descriptor digest"):
            verifier.verify(self.path, docker, "amd64", SOURCE)
        docker, _ = fixture(self.path, "amd64", duplicate=True)
        with self.assertRaisesRegex(ValueError, "duplicate tar member"):
            verifier.verify(self.path, docker, "amd64", SOURCE)


if __name__ == "__main__":
    unittest.main()
