"""Compare an npm pack at the public version, then stamp a release only on change."""

import base64
import hashlib
import io
import json
import os
import re
import subprocess
import tarfile
import tempfile
from pathlib import Path
from urllib.request import urlopen

REGISTRY = "https://registry.npmjs.org/diffio"
LIMIT = 16 * 1024 * 1024


def download(url):
    with urlopen(url, timeout=30) as response:
        data = response.read(LIMIT + 1)
        if response.geturl() != url or len(data) > LIMIT:
            raise ValueError("Unexpected npm response")
        return data


def version(value):
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", value):
        raise ValueError("Expected a stable major.minor.patch version")
    return tuple(map(int, value.split(".")))


def target(current, published):
    major, minor, patch = version(published)
    if version(current) > (major, minor, patch):
        return current
    return f"{major}.{minor}.{patch + 1}"


def published_package():
    registry = json.loads(download(REGISTRY))
    latest = registry["dist-tags"]["latest"]
    version(latest)
    info = registry["versions"][latest]
    url = f"{REGISTRY}/-/diffio-{latest}.tgz"
    if info["name"] != "diffio" or info["version"] != latest or info["dist"]["tarball"] != url:
        raise ValueError("Unexpected npm package")
    raw = download(url)
    digest = base64.b64encode(hashlib.sha512(raw).digest()).decode("ascii")
    if info["dist"]["integrity"] != "sha512-" + digest:
        raise ValueError("npm archive integrity mismatch")
    return latest, contents(raw, latest), registry["versions"]


def contents(raw, expected):
    # Compare file names, executable bits and bytes. Never extract registry files.
    files = {}
    total = 0
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as archive:
        for entry in archive:
            if entry.isdir():
                continue
            path = entry.name
            total += entry.size
            if (
                not entry.isfile()
                or total > LIMIT
                or path in files
                or not path.startswith("package/")
                or "\\" in path
                or set(path.split("/")) & {"", ".", ".."}
            ):
                raise ValueError("Invalid npm archive member")
            files[path] = (entry.mode & 0o111, archive.extractfile(entry).read())
    manifest = json.loads(files["package/package.json"][1])
    if manifest["name"] != "diffio" or manifest["version"] != expected:
        raise ValueError("Incorrect npm manifest")
    return files


def stamp(value):
    version(value)
    subprocess.run(
        ["npm", "version", value, "--no-git-tag-version", "--allow-same-version"], check=True
    )
    path = Path("src/version.ts")
    source, count = re.subn(
        r'(?m)^export const DIFFIO_SDK_VERSION = "[^"]+";$',
        f'export const DIFFIO_SDK_VERSION = "{value}";',
        path.read_text(),
    )
    if count != 1:
        raise ValueError("Expected one SDK version constant")
    path.write_text(source)


def build(value):
    stamp(value)
    subprocess.run(["npm", "run", "build"], check=True)
    with tempfile.TemporaryDirectory() as folder:
        subprocess.run(["npm", "pack", "--pack-destination", folder, "--silent"], check=True)
        return contents((Path(folder) / f"diffio-{value}.tgz").read_bytes(), value)


def prepare():
    current = json.loads(Path("package.json").read_text())["version"]
    latest, published, versions = published_package()
    candidate = build(latest)
    if candidate == published:
        print(f"Unchanged from diffio@{latest} ({len(candidate)} files)")
        return latest, None
    release = target(current, latest)
    if release in versions:
        raise ValueError(f"diffio@{release} already exists, check npm tags")
    stamp(release)
    print(f"Package changed since diffio@{latest}, testing diffio@{release}")
    return latest, release


if __name__ == "__main__":
    latest, release = prepare()
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        print(f"baseline={latest}", f"release={release or ''}", sep="\n", file=output)
