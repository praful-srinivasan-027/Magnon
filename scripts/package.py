"""Create an allowlisted VSIX and checksum from the compiled extension and npm lock."""
import argparse
import hashlib
import json
from pathlib import Path
from xml.sax.saxutils import escape
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

root = Path(__file__).resolve().parent.parent
parser = argparse.ArgumentParser()
parser.add_argument("--preview", action="store_true", help="Write a separate local preview")
args = parser.parse_args()
package = json.loads((root / "package.json").read_text())
lock = json.loads((root / "package-lock.json").read_text())["packages"]
if package["version"] != lock[""]["version"]:
    raise ValueError("package.json and the npm lock disagree")
suffix = "project-preview" if args.preview else package["version"]
out = root / f"{package['name']}-{suffix}.vsix"
manifest = (root / "scripts/extension.vsixmanifest").read_text()
for key, value in {
    "VERSION": package["version"], "ENGINE": package["engines"]["vscode"],
    "DESCRIPTION": package["description"], "NAME": package["name"],
    "PUBLISHER": package["publisher"], "DISPLAY": package["displayName"]
}.items():
    manifest = manifest.replace("@"+key+"@", escape(value))

entries = {"extension.vsixmanifest": manifest.encode()}


def include(file):
    if file.is_symlink() or not file.is_file() or not file.resolve().is_relative_to(root):
        raise ValueError(f"Missing or unsafe package entry: {file}")
    entries["extension/" + file.relative_to(root).as_posix()] = file.read_bytes()


for name in ["media/room.svg", "package.json", "README.md", "DEMO.md", "LICENSE",
             "PRIVACY.md", "SECURITY.md", "CHANGELOG.md", "CONTRIBUTING.md", "RELEASING.md"]:
    include(root / name)
for src in (root / "src").glob("*.ts"):
    include(root / "dist" / (src.stem + ".js"))

# Package only locked production dependencies. Include their licenses and
# embedded third-party notices, including the PDF.js notices shipped by unpdf.
for location, dependency in lock.items():
    if not location or dependency.get("dev"):
        continue
    directory = root / location
    if not location.startswith("node_modules/") or directory.is_symlink():
        raise ValueError(f"Unexpected package location: {location}")
    actual = json.loads((directory / "package.json").read_text())
    if actual["version"] != dependency["version"]:
        raise ValueError(f"Run npm ci before packaging: {location}")
    for file in directory.rglob("*"):
        relative = file.relative_to(directory)
        if not file.is_file() or any(part.startswith(".") or part in {
            "node_modules", "test", "tests", "examples", "docs", "benchmarks"
        } for part in relative.parts):
            continue
        if (file.suffix.lower() in {".js", ".cjs", ".mjs", ".json"} or
                file.name.lower().startswith(("license", "licence", "notice", "copying", "readme"))):
            include(file)

types = (root / "scripts/[Content_Types].xml").read_text()
overrides = []
for name in sorted(entries):
    if name.startswith("extension/") and "." not in Path(name).name:
        overrides.append(f'  <Override PartName="/{escape(name)}" ContentType="text/plain" />')
entries["[Content_Types].xml"] = types.replace("</Types>", "\n".join(overrides)+"\n</Types>").encode()
with ZipFile(out, "w") as vsix:
    for name, content in sorted(entries.items()):
        info = ZipInfo(name, (2000, 1, 1, 0, 0, 0))
        info.create_system = 3
        info.external_attr = 0o100644 << 16
        vsix.writestr(info, content, compress_type=ZIP_DEFLATED, compresslevel=9)
with ZipFile(out) as vsix:
    if vsix.testzip():
        raise ValueError("VSIX failed its integrity check")
    for name in ["dist/extension.js", "dist/documentExtract.js", "node_modules/unpdf/dist/pdfjs.mjs",
                 "node_modules/mammoth/package.json", "LICENSE"]:
        vsix.getinfo("extension/" + name)
digest = hashlib.sha256(out.read_bytes()).hexdigest()
out.with_suffix(".vsix.sha256").write_text(f"{digest}  {out.name}\n")
print(f"{out.name} ({out.stat().st_size:,} bytes)\nSHA-256 {digest}")
