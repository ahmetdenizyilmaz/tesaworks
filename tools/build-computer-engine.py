"""Pack the desktop controller that TesaWorks carries inside its executable.

    python tools/build-computer-engine.py                     the pinned version from GitHub
    python tools/build-computer-engine.py --source <folder>   a local copy, for development

Writes src-tauri/resources/computer-engine/engine.pack and engine.id. The Rust
build embeds them (src-tauri/build.rs) and the app unpacks them on first use
(src-tauri/src/computer/bundle.rs).

Everything downloaded is pinned: Python's own files and the packages by SHA-256,
the controller by its commit. Needs Windows and any Python 3.10+ with pip.
"""
import argparse, hashlib, io, os, shutil, subprocess, sys, tempfile, urllib.request, zipfile
from pathlib import Path

CONTROLLER = "https://github.com/ahmetdenizyilmaz/desktop-control-mcp.git"
COMMIT = "0f704353d526bd4522f6d1290bbc8db39b85e4c7"
PYTHON = "https://www.python.org/ftp/python/3.12.10/"
EMBED = ("python-3.12.10-embed-amd64.zip", "4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3")
#: The embeddable Python leaves Tk out; the controller's on-screen border needs it.
TCLTK = ("amd64/tcltk.msi", "55c96ffad69b1c834aa52e11b9ce41637a178ba6ad6607e83956044834276e2a")
ZSTD = "zstandard==0.26.0"

REPO = Path(__file__).resolve().parents[1]
OUT = REPO / "src-tauri" / "resources" / "computer-engine"
#: What mcp_bridge.py can reach. No user interface, tests, saved jobs or benchmarks.
SOURCE = ["lock_manager.py", "overlay.py", "agent/__init__.py", "agent/mcp_bridge.py", "agent/light_mcp.py",
          "agent/tools_sdk.py", "agent/core/*.py", "pipeline/__init__.py", "pipeline/cursor.py",
          "pipeline/script/*.py", "pipeline/vision/*.py"]


def run(*command, **options):
    subprocess.run([str(c) for c in command], check=True, **options)


def fetch(name: str, digest: str, cache: Path) -> Path:
    target = cache / Path(name).name
    if not target.is_file() or hashlib.sha256(target.read_bytes()).hexdigest() != digest:
        with urllib.request.urlopen(PYTHON + name, timeout=60) as reply:
            data = reply.read()
        if hashlib.sha256(data).hexdigest() != digest:
            raise SystemExit(f"{name} does not match its pinned SHA-256")
        target.write_bytes(data)
    return target


def controller(work: Path, source: Path | None) -> Path:
    if source:
        return source
    folder = work / "controller"
    folder.mkdir()
    run("git", "init", "-q", cwd=folder)
    run("git", "fetch", "-q", "--depth", "1", CONTROLLER, COMMIT, cwd=folder)
    run("git", "-c", "core.autocrlf=false", "checkout", "-q", "FETCH_HEAD", cwd=folder)
    return folder


def assemble(work: Path, cache: Path, source: Path | None) -> Path:
    root = work / "engine"
    python, packages, app = root / "python", root / "python" / "site-packages", root / "app"
    with zipfile.ZipFile(fetch(*EMBED, cache)) as archive:
        archive.extractall(python)
    (python / "python312._pth").write_text("python312.zip\n.\nlib\nsite-packages\n", "ascii")

    # An administrative install only unpacks the files: nothing is registered on this PC.
    tk = work / "tk"
    run("msiexec", "/a", fetch(*TCLTK, cache), "/qn", f"TARGETDIR={tk}")
    for name in ("_tkinter.pyd", "tcl86t.dll", "tk86t.dll", "zlib1.dll"):
        shutil.copy2(tk / "DLLs" / name, python / name)
    shutil.copytree(tk / "Lib" / "tkinter", python / "lib" / "tkinter", ignore=shutil.ignore_patterns("test", "__pycache__"))
    for name in ("tcl8.6", "tk8.6"):
        shutil.copytree(tk / "tcl" / name, python / "tcl" / name,
                        ignore=shutil.ignore_patterns("demos", "tzdata", "msgs", "images", "*.lib"))

    run(sys.executable, "-m", "pip", "install", "-q", "--disable-pip-version-check", "--no-deps", "--no-compile",
        "--require-hashes", "--only-binary=:all:", "--platform", "win_amd64", "--implementation", "cp",
        "--python-version", "3.12", "--target", packages, "-r", REPO / "tools" / "computer-engine-requirements.txt")
    for unused in ["PIL/_avif.cp312-win_amd64.pyd", "comtypes/test", "psutil/tests", "bin"]:
        path = packages / unused
        shutil.rmtree(path) if path.is_dir() else path.unlink(missing_ok=True)

    for pattern in ("*.pyi", "*.dist-info/RECORD", "*.dist-info/INSTALLER", "*.dist-info/REQUESTED"):
        for file in packages.rglob(pattern):
            file.unlink()

    found = controller(work, source)
    for pattern in SOURCE:
        files = [f for f in found.glob(pattern) if f.is_file()]
        if not files:
            raise SystemExit(f"{pattern} is missing from the controller")
        for file in files:
            target = app / file.relative_to(found)
            target.parent.mkdir(parents=True, exist_ok=True)
            # Line endings differ between checkouts and would change the id.
            target.write_bytes(file.read_bytes().replace(b"\r\n", b"\n"))
    return root


def check(root: Path, work: Path) -> None:
    """Start it the way TesaWorks does, with nothing from this PC's own Python."""
    environment = {k: v for k, v in os.environ.items() if not k.upper().startswith("PYTHON") and k.upper() != "PATH"}
    environment |= {"PATH": r"C:\Windows\System32", "AGI_AGENT_OWNER": "build", "DESKTOP_AGENT_DATA": str(work / "data")}
    copy = work / "tried"
    shutil.copytree(root, copy)
    hello = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_windows","arguments":{}}}\n'
    done = subprocess.run([copy / "python" / "python.exe", "agent/mcp_bridge.py"], cwd=copy / "app", env=environment,
                          input=hello, capture_output=True, text=True, encoding="utf-8", timeout=90)
    lines = done.stdout.splitlines()
    if len(lines) != 2 or '"serverInfo"' not in lines[0] or '"isError": false' not in lines[1]:
        raise SystemExit(f"The packed controller does not start:\n{done.stdout[:2000]}\n{done.stderr[-3000:]}")
    run(copy / "python" / "python.exe", "-c", "import sys; sys.path.append('.'); import tkinter, PIL.Image, mss, psutil, winocr, uiautomation, overlay; w = tkinter.Tk(); w.withdraw(); w.destroy()",
        cwd=copy / "app", env=environment | {"PYTHONDONTWRITEBYTECODE": "1"})


def pack(root: Path, work: Path) -> None:
    # Ready-made bytecode: the first start must not spend its time compiling.
    run(root / "python" / "python.exe", "-m", "compileall", "-q", "--invalidation-mode", "unchecked-hash",
        "-x", r"python312\.zip", root / "app", root / "python" / "lib", root / "python" / "site-packages")
    plain, identity = io.BytesIO(), hashlib.sha256()
    with zipfile.ZipFile(plain, "w", zipfile.ZIP_STORED) as archive:
        for file in sorted((f for f in root.rglob("*") if f.is_file()), key=lambda f: f.relative_to(root).as_posix()):
            name, data = file.relative_to(root).as_posix(), file.read_bytes()
            archive.writestr(zipfile.ZipInfo(name, (2020, 1, 1, 0, 0, 0)), data)
            # Bytecode varies from run to run. The id must not: an unchanged
            # controller is not unpacked again after an app update.
            if not name.endswith(".pyc"):
                identity.update(f"{name}\0{hashlib.sha256(data).hexdigest()}\n".encode())
    tool = work / "zstd"
    run(sys.executable, "-m", "pip", "install", "-q", "--disable-pip-version-check", "--target", tool, ZSTD)
    sys.path.insert(0, str(tool))
    import zstandard
    settings = zstandard.ZstdCompressionParameters.from_level(19, window_log=27, enable_ldm=True)
    data = zstandard.ZstdCompressor(compression_params=settings).compress(plain.getvalue())
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "engine.pack").write_bytes(data)
    (OUT / "engine.id").write_text(identity.hexdigest(), "ascii")
    print(f"engine.pack: {len(data) / 1e6:.1f} MB, {len(plain.getvalue()) / 1e6:.1f} MB unpacked")


def main() -> None:
    options = argparse.ArgumentParser()
    options.add_argument("--source", type=Path)
    source = options.parse_args().source
    cache = REPO / ".tmp" / "engine"
    cache.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="tesaworks-engine-", ignore_cleanup_errors=True) as folder:
        work = Path(folder)
        root = assemble(work, cache, source.resolve() if source else None)
        check(root, work)
        pack(root, work)


if __name__ == "__main__":
    main()
