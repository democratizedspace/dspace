#!/usr/bin/env python3
"""Bind an offline native smoke run to a build export's OCI descriptors."""

import argparse
import gzip
import hashlib
import json
from pathlib import Path
import re
import tarfile

SHA256 = re.compile(r"sha256:[0-9a-f]{64}")
COMMIT = re.compile(r"[0-9a-f]{40}")
MAX_ARCHIVE = 4 * 1024**3
MAX_METADATA = 1024**2
MAX_LAYER = 2 * 1024**3
MANIFEST = "application/vnd.oci.image.manifest.v1+json"
CONFIG = "application/vnd.oci.image.config.v1+json"
LAYER = "application/vnd.oci.image.layer.v1.tar"


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def checksum(stream, limit):
    digest = hashlib.sha256()
    size = 0
    for chunk in iter(lambda: stream.read(1024**2), b""):
        size += len(chunk)
        require(size <= limit, "stream exceeds evidence size limit")
        digest.update(chunk)
    return "sha256:" + digest.hexdigest()


def verify(path, docker, arch, source):
    require(arch in {"amd64", "arm64"} and COMMIT.fullmatch(source), "invalid source or platform")
    require(path.stat().st_size <= MAX_ARCHIVE, "archive exceeds evidence size limit")
    with tarfile.open(path, "r:") as archive:
        members = {}
        for entry in archive:
            require(len(members) < 512, "too many tar members")
            require(entry.name not in members, "duplicate tar member")
            members[entry.name] = entry

        def member(name, limit):
            entry = members.get(name)
            require(entry is not None, f"missing tar member: {name}")
            require(entry.isfile(), f"tar member is not a regular file: {name}")
            require(entry.size <= limit, f"tar member exceeds evidence size limit: {name}")
            return entry

        def metadata(name):
            with archive.extractfile(member(name, MAX_METADATA)) as stream:
                return stream.read()

        def descriptor_path(desc, types, cap):
            digest = desc["digest"]
            require(SHA256.fullmatch(digest), "invalid descriptor digest")
            require(desc["mediaType"] in types, "unexpected descriptor media type")
            name = "blobs/sha256/" + digest.split(":")[1]
            entry = member(name, cap)
            require(type(desc["size"]) is int and entry.size == desc["size"], "descriptor size mismatch")
            with archive.extractfile(entry) as stream:
                require(checksum(stream, cap) == digest, "descriptor digest mismatch")
            return name

        require(json.loads(metadata("oci-layout"))["imageLayoutVersion"] == "1.0.0",
                "unsupported OCI layout")
        index = json.loads(metadata("index.json"))
        descs = index["manifests"]
        require(index["schemaVersion"] == 2 and len(descs) == 1, "expected exactly one manifest")
        desc = descs[0]
        platform = desc.get("platform")
        if platform is not None:
            require(platform["os"] == "linux" and platform["architecture"] == arch,
                    "descriptor platform mismatch")

        # The OCI layout can contain Docker media types.
        raw = metadata(descriptor_path(
            desc, {MANIFEST, "application/vnd.docker.distribution.manifest.v2+json"}, MAX_METADATA
        ))
        manifest = json.loads(raw)
        require(manifest["schemaVersion"] == 2, "unsupported image manifest")
        config_desc = manifest["config"]
        config = json.loads(metadata(descriptor_path(
            config_desc, {CONFIG, "application/vnd.docker.container.image.v1+json"}, MAX_METADATA
        )))
        require(config_desc["digest"] == docker["Id"], "export is not the tested Docker image")
        require(config["os"] == docker["Os"] == "linux" and
                config["architecture"] == docker["Architecture"] == arch, "config platform mismatch")
        label = "org.opencontainers.image.revision"
        require(config["config"]["Labels"][label] == docker["Config"]["Labels"][label] == source,
                "source revision mismatch")

        layers = manifest["layers"]
        diff_ids = config["rootfs"]["diff_ids"]
        require(config["rootfs"]["type"] == "layers" and isinstance(diff_ids, list) and
                diff_ids == docker["RootFS"]["Layers"] and 0 < len(diff_ids) == len(layers),
                "root filesystem mismatch")
        gzip_types = {LAYER + "+gzip", "application/vnd.docker.image.rootfs.diff.tar.gzip"}
        plain_types = {LAYER, "application/vnd.docker.image.rootfs.diff.tar"}
        for layer, diff_id in zip(layers, diff_ids):
            name = descriptor_path(layer, plain_types | gzip_types, MAX_LAYER)
            if layer["mediaType"] in gzip_types:
                with archive.extractfile(members[name]) as stream, gzip.GzipFile(fileobj=stream) as data:
                    require(checksum(data, MAX_LAYER) == diff_id, "layer DiffID mismatch")
            else:
                require(layer["digest"] == diff_id, "layer DiffID mismatch")

    with path.open("rb") as stream:
        archive_digest = checksum(stream, MAX_ARCHIVE)
    return raw, {
        "schemaVersion": 1,
        "platform": "linux/" + arch,
        "runnerSourceSha": source,
        "runnerPlatformManifestDigest": desc["digest"],
        "runnerConfigDigest": config_desc["digest"],
        "exportArchiveDigest": archive_digest,
        "rootfsDiffIds": diff_ids,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("inspect", type=Path)
    parser.add_argument("arch")
    parser.add_argument("source")
    parser.add_argument("evidence_dir", type=Path)
    args = parser.parse_args()
    require(args.inspect.stat().st_size <= MAX_METADATA, "Docker inspect exceeds evidence size limit")
    docker, = json.loads(args.inspect.read_text(encoding="utf-8"))
    raw, receipt = verify(args.archive, docker, args.arch, args.source)
    (args.evidence_dir / "platform-manifest.json").write_bytes(raw)
    (args.evidence_dir / "runner-image.json").write_text(
        json.dumps(receipt, indent=2) + "\n", encoding="utf-8"
    )
    print(receipt["runnerPlatformManifestDigest"])


if __name__ == "__main__":
    main()
