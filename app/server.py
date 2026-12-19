#!/usr/bin/env python3
"""Theme Studio: local web service.

Standard library only (Python 3.10+). Serves the browser editor from ./static
and a small JSON API. Projects live under $STUDIO_DATA (default ../data).

Environment:
  STUDIO_HOST   bind address (default 127.0.0.1; the container uses 0.0.0.0)
  STUDIO_PORT   port (default 8484)
  STUDIO_DATA   data folder
  EPKG_MODE     local  = epkg is on PATH (inside the SDK container)
                docker = run each build with `docker run EPKG_IMAGE` (host mode)
  EPKG_IMAGE    SDK image for docker mode (default: the newest one found in Docker)
"""

import io
import json
import mimetypes
import os
import re
import shutil
import subprocess
import threading
import time
import traceback
import uuid
import zipfile
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse

import packager

HERE = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(HERE, "static")
DATA = os.path.abspath(os.environ.get("STUDIO_DATA", os.path.join(HERE, "..", "data")))
PROJECTS = os.path.join(DATA, "projects")
HOST = os.environ.get("STUDIO_HOST", "127.0.0.1")
PORT = int(os.environ.get("STUDIO_PORT", "8484"))
EPKG_MODE = os.environ.get("EPKG_MODE") or ("local" if shutil.which("epkg") else "docker")
EPKG_IMAGE = os.environ.get("EPKG_IMAGE", "")
MAX_UPLOAD = 80 * 1024 * 1024

SLOTS = ("desktopBackgroundImage", "productImage", "brandImage", "welcomeBackgroundImage")
ID_RE = re.compile(r"^[a-z0-9]{8,40}$")

os.makedirs(PROJECTS, exist_ok=True)
locks = {}
builds = {}  # project id -> {"state", "log", "artifacts", "started", "error"}


def lock_for(pid):
    return locks.setdefault(pid, threading.Lock())


def new_id():
    return uuid.uuid4().hex[:12]


def project_dir(pid):
    if not ID_RE.match(pid):
        raise ApiError(404, "Unknown project")
    return os.path.join(PROJECTS, pid)


def load_project(pid):
    path = os.path.join(project_dir(pid), "project.json")
    if not os.path.isfile(path):
        raise ApiError(404, "Unknown project")
    with open(path, encoding="utf-8") as fh:
        return migrate(json.load(fh))


def save_project(pid, data):
    d = project_dir(pid)
    os.makedirs(d, exist_ok=True)
    data["updated"] = time.time()
    tmp = os.path.join(d, "project.json.tmp")
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh, indent=2)
    os.replace(tmp, os.path.join(d, "project.json"))


def default_slot(key):
    return {
        "desktopBackgroundImage": {"width": 3840, "height": 2160, "format": "jpg", "scaling": "crop"},
        "welcomeBackgroundImage": {"width": 1920, "height": 1080, "format": "png", "scaling": "crop"},
        "productImage": {"width": 660, "height": 660, "format": "png", "scaling": "contain"},
        "brandImage": {"width": 342, "height": 64, "format": "png", "scaling": "contain"},
    }[key] | {"rendered": False, "source": None, "transform": None, "background": None}


def clean_name(text, fallback):
    text = re.sub(r"[^a-z0-9_]+", "_", (text or "").strip().lower()).strip("_")
    if text.startswith("custom_"):
        text = text[len("custom_"):]
    if not text or not text[0].isalpha():
        text = fallback + ("_" + text if text else "")
    return text


def migrate(pr):
    """Bring projects saved by older versions up to date."""
    pkg = pr.setdefault("package", {})
    pkg["name"] = clean_name(pkg.get("name"), "branding")
    pkg.pop("category", None)
    if pr.get("themeOwner") not in packager.OWNERS:
        pr["themeOwner"] = "package"  # what every project did before the setting existed
    if pkg.get("vendor") == packager.DEFAULT_VENDOR:
        pkg["vendor"] = ""  # empty = default, filled in when packaging
    for b in pr.get("brandings", []):
        if "key" not in b:
            key = clean_name(b.get("themeName"), "brand")
            if key.startswith(pkg["name"] + "_"):
                key = key[len(pkg["name"]) + 1:]
            b["key"] = key
        b.pop("themeName", None)
        b.pop("label", None)
    return pr


def new_branding(key):
    return {
        "id": new_id(),
        "key": key,
        "accentColor": "#154EC7",
        "welcomeBackgroundLayout": "none",
        "slots": {k: default_slot(k) for k in SLOTS},
    }


# The images of the OS default theme (unicon_default), native sizes.
DEFAULT_IMAGES = {"desktopBackgroundImage": ("jpg", 4000, 2100), "productImage": ("png", 660, 660),
                  "brandImage": ("png", 171, 32)}


def add_default_images(pdir, b):
    """Start a new branding from the OS default theme instead of empty slots."""
    for slot, (ext, w, h) in DEFAULT_IMAGES.items():
        src = os.path.join(HERE, "defaults", f"{slot}.{ext}")
        for kind in ("source", "render"):
            folder = os.path.join(pdir, kind, b["id"])
            os.makedirs(folder, exist_ok=True)
            shutil.copyfile(src, os.path.join(folder, f"{slot}.{ext}"))
        b["slots"][slot].update(
            width=w, height=h, format=ext, rendered=True, renderedBytes=os.path.getsize(src),
            background="#000000" if ext == "jpg" else None,
            source={"name": f"{slot}.{ext}", "width": w, "height": h, "default": True,
                    "type": "image/jpeg" if ext == "jpg" else "image/png"},
            transform={"scale": 1, "cx": w / 2, "cy": h / 2})


def _run(*cmd):
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return r.stdout if r.returncode == 0 else None


def sdk_images():
    """Local images that may hold epkg, official SDK names with the newest tag first."""
    fmt = ("--format", "{{.Repository}}:{{.Tag}}")
    names = (_run("docker", "images", *fmt) or "").split()
    labelled = (_run("docker", "images", "--filter", "label=org.opencontainers.image.title=epkg Build Environment", *fmt) or "").split()
    official = sorted((n for n in names if "sdk-epkg:" in n), reverse=True,
                      key=lambda n: [int(x) for x in re.findall(r"\d+", n.rsplit(":", 1)[1])])
    found = dict.fromkeys(official + [n for n in names if "epkg" in n.lower()] + labelled)
    return [n for n in found if not n.startswith(("uniconos-theme-studio:", "elux-theme-studio:")) and "<none>" not in n]


_epkg = {}


def epkg_status():
    """Can packages be built here? Runs epkg to be sure. Only a positive answer is remembered."""
    if _epkg.get("ready"):
        return _epkg
    if EPKG_MODE == "local":
        tries = [(EPKG_IMAGE, ("epkg", "--epkgversion"))]
    else:
        tries = [(i, ("docker", "run", "--rm", "--pull", "never", "--network", "none", "--platform", "linux/amd64",
                      i, "epkg", "--epkgversion")) for i in ([EPKG_IMAGE] if EPKG_IMAGE else sdk_images())]
    for image, cmd in tries:
        out = _run(*cmd)
        if out and "epkg" in out:
            _epkg.update(ready=True, mode=EPKG_MODE, image=image, version=out.strip().splitlines()[0])
            return _epkg
    return {"ready": False, "mode": EPKG_MODE, "image": "", "version": ""}


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


class Handler(BaseHTTPRequestHandler):
    server_version = "ThemeStudio/1.1"

    def log_message(self, fmt, *args):  # quieter console
        if "/api/" in (args[0] if args else ""):
            super().log_message(fmt, *args)

    # ------------------------------------------------------------ plumbing
    def send_json(self, obj, status=200):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_bytes(self, data, ctype, filename=None, cache=False):
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "max-age=3600" if cache else "no-store")
        if filename:
            self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.end_headers()
        self.wfile.write(data)

    def send_file(self, path, filename=None):
        if not os.path.isfile(path):
            raise ApiError(404, "Not found")
        ctype = mimetypes.guess_type(path)[0] or "application/octet-stream"
        with open(path, "rb") as fh:
            self.send_bytes(fh.read(), ctype, filename)

    def read_body(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_UPLOAD:
            raise ApiError(413, "Upload too large")
        return self.rfile.read(length) if length else b""

    def read_json(self):
        raw = self.read_body()
        try:
            return json.loads(raw or b"{}")
        except ValueError:
            raise ApiError(400, "Invalid JSON")

    def dispatch(self, method):
        url = urlparse(self.path)
        parts = [unquote(p) for p in url.path.strip("/").split("/") if p]
        try:
            # Only accept requests aimed at this host (basic DNS-rebinding guard)
            host = (self.headers.get("Host") or "").split(":")[0]
            if HOST in ("127.0.0.1", "localhost") and host not in ("127.0.0.1", "localhost", "[::1]"):
                raise ApiError(403, "Forbidden host")
            if parts[:1] == ["api"]:
                self.api(method, parts[1:])
            elif method == "GET":
                self.static(url.path)
            else:
                raise ApiError(405, "Method not allowed")
        except ApiError as e:
            self.send_json({"error": e.message}, e.status)
        except packager.PackageError as e:
            self.send_json({"error": str(e)}, 400)
        except BrokenPipeError:
            pass
        except Exception as e:  # pragma: no cover
            traceback.print_exc()
            self.send_json({"error": f"{type(e).__name__}: {e}"}, 500)

    do_GET = lambda self: self.dispatch("GET")
    do_POST = lambda self: self.dispatch("POST")
    do_PUT = lambda self: self.dispatch("PUT")
    do_DELETE = lambda self: self.dispatch("DELETE")

    def static(self, path):
        if path in ("", "/"):
            path = "/index.html"
        full = os.path.normpath(os.path.join(STATIC, path.lstrip("/")))
        if not full.startswith(STATIC + os.sep):
            raise ApiError(404, "Not found")
        self.send_file(full)

    # ------------------------------------------------------------ API
    def api(self, method, p):
        if p == ["info"] and method == "GET":
            return self.send_json({"epkg": epkg_status(), "dataDir": DATA})

        if p == ["projects"]:
            if method == "GET":
                out = []
                for pid in sorted(os.listdir(PROJECTS)):
                    try:
                        pr = load_project(pid)
                    except Exception:
                        continue
                    out.append({"id": pid, "name": "custom_" + pr["package"]["name"], "updated": pr.get("updated", 0),
                                "brandings": len(pr.get("brandings", []))})
                out.sort(key=lambda x: -x["updated"])
                return self.send_json(out)
            if method == "POST":
                body = self.read_json()
                name = clean_name(body.get("name"), "branding")
                pid = new_id()
                b = new_branding(clean_name(body.get("key"), "brand") if body.get("key") else "default")
                pr = {
                    "id": pid,
                    "package": {"name": name, "version": "1.0.0", "majorVersion": "", "vendor": "",
                                "summary": f"{name} branding",
                                "description": "Provides theme assets for customer branding"},
                    "brandings": [b],
                    "activeBrandingId": b["id"],
                    "themeOwner": "package",
                    "created": time.time(),
                }
                add_default_images(project_dir(pid), b)
                save_project(pid, pr)
                return self.send_json(pr, 201)

        if len(p) >= 2 and p[0] == "projects":
            pid = p[1]
            pdir = project_dir(pid)
            rest = p[2:]
            with lock_for(pid):
                if not rest:
                    if method == "GET":
                        return self.send_json(load_project(pid))
                    if method == "PUT":
                        body = self.read_json()
                        load_project(pid)  # must exist
                        body["id"] = pid
                        save_project(pid, body)
                        return self.send_json({"ok": True, "updated": body["updated"]})
                    if method == "DELETE":
                        shutil.rmtree(pdir, ignore_errors=True)
                        builds.pop(pid, None)
                        return self.send_json({"ok": True})

                if rest == ["validate"] and method == "GET":
                    pr = load_project(pid)
                    return self.send_json({
                        "errors": packager.validate(pr),
                        "warnings": packager.warnings(pr, pdir),
                        "sizes": {b["id"]: packager.branding_size(pr, pdir, b) for b in pr.get("brandings", [])},
                        "sizeWarn": packager.SIZE_WARN,
                    })

                if rest == ["brandings"] and method == "POST":
                    body = self.read_json()
                    pr = load_project(pid)
                    copy_of = body.get("copyOf")
                    if copy_of:
                        src = next((b for b in pr["brandings"] if b["id"] == copy_of), None)
                        if not src:
                            raise ApiError(404, "Unknown branding")
                        b = json.loads(json.dumps(src))
                        b["id"] = new_id()
                        b["key"] = clean_name(body.get("key"), "brand") if body.get("key") else src["key"] + "_copy"
                        for kind in ("source", "render"):
                            s = os.path.join(pdir, kind, src["id"])
                            if os.path.isdir(s):
                                shutil.copytree(s, os.path.join(pdir, kind, b["id"]))
                    else:
                        b = new_branding(clean_name(body.get("key"), "brand") if body.get("key")
                                         else "brand_" + str(len(pr["brandings"]) + 1))
                        add_default_images(pdir, b)
                    pr["brandings"].append(b)
                    save_project(pid, pr)
                    return self.send_json(pr, 201)

                if len(rest) == 2 and rest[0] == "brandings" and method == "DELETE":
                    pr = load_project(pid)
                    pr["brandings"] = [b for b in pr["brandings"] if b["id"] != rest[1]]
                    if pr.get("activeBrandingId") == rest[1]:
                        pr["activeBrandingId"] = pr["brandings"][0]["id"] if pr["brandings"] else None
                    for kind in ("source", "render"):
                        shutil.rmtree(os.path.join(pdir, kind, rest[1]), ignore_errors=True)
                    save_project(pid, pr)
                    return self.send_json(pr)

                # /brandings/<bid>/(source|render)/<slot>[.ext]
                if len(rest) == 4 and rest[0] == "brandings" and rest[2] in ("source", "render"):
                    bid, kind, slot = rest[1], rest[2], rest[3]
                    if not ID_RE.match(bid):
                        raise ApiError(404, "Unknown branding")
                    slot_key = slot.split(".")[0]
                    if slot_key not in SLOTS:
                        raise ApiError(404, "Unknown slot")
                    folder = os.path.join(pdir, kind, bid)
                    if method == "GET":
                        hits = [f for f in os.listdir(folder)] if os.path.isdir(folder) else []
                        hits = [f for f in hits if f.split(".")[0] == slot_key]
                        if not hits:
                            raise ApiError(404, "No image")
                        return self.send_file(os.path.join(folder, hits[0]))
                    if method == "PUT":
                        data = self.read_body()
                        ext = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp",
                               "image/gif": "gif", "image/svg+xml": "svg", "image/bmp": "bmp"}.get(
                            (self.headers.get("Content-Type") or "").split(";")[0])
                        if not ext:
                            raise ApiError(415, "Unsupported image type")
                        if kind == "render" and ext not in ("png", "jpg"):
                            raise ApiError(415, "Rendered images must be PNG or JPEG")
                        os.makedirs(folder, exist_ok=True)
                        for f in os.listdir(folder):
                            if f.split(".")[0] == slot_key:
                                os.remove(os.path.join(folder, f))
                        with open(os.path.join(folder, f"{slot_key}.{ext}"), "wb") as fh:
                            fh.write(data)
                        return self.send_json({"ok": True, "bytes": len(data)})
                    if method == "DELETE":
                        if os.path.isdir(folder):
                            for f in os.listdir(folder):
                                if f.split(".")[0] == slot_key:
                                    os.remove(os.path.join(folder, f))
                        return self.send_json({"ok": True})

                if rest == ["build"]:
                    if method == "GET":
                        st = builds.get(pid)
                        if not st:
                            return self.send_json({"state": "idle", "log": "",
                                                   "package": packager.last_package(pdir)})
                        return self.send_json(st)
                    if method == "POST":
                        body = self.read_json()
                        rt = body.get("releaseType", "release")
                        if rt not in ("test", "release"):
                            raise ApiError(400, "releaseType must be test or release")
                        if builds.get(pid, {}).get("state") == "running":
                            raise ApiError(409, "A build is already running")
                        if not epkg_status()["ready"]:
                            raise ApiError(409, "The epkg SDK was not found, see README.md")
                        pr = load_project(pid)
                        errors = packager.validate(pr)
                        if errors:
                            return self.send_json({"error": "Fix these first", "errors": errors}, 400)
                        st = {"state": "running", "log": "", "package": None, "unchanged": False,
                              "started": time.time(), "releaseType": rt, "error": None}
                        builds[pid] = st
                        threading.Thread(target=build_worker, args=(pid, pr, rt, st), daemon=True).start()
                        return self.send_json(st, 202)

            # downloads (outside the lock: may be large)
            if rest == ["package"] and method == "GET":
                name = packager.last_package(pdir)
                if not name:
                    raise ApiError(404, "Build the package first")
                return self.send_file(os.path.join(pdir, "packages", name), name)
            if rest == ["download", "source.zip"] and method == "GET":
                pr = load_project(pid)
                with lock_for(pid):
                    ws = packager.write_workspace(pr, pdir)
                data = packager.zip_dir(ws, lambda r: r.split("/")[0] in ("input", "elux") or r == ".gitignore")
                return self.send_bytes(data, "application/zip", f"{packager.epm_name(pr)}-epkg-source.zip")
            if rest == ["download", "scout.zip"] and method == "GET":
                pr = load_project(pid)
                with lock_for(pid):
                    data = packager.scout_bundle(pr, pdir)
                return self.send_bytes(data, "application/zip", f"{packager.epm_name(pr)}-scout.zip")
            if rest == ["export"] and method == "GET":
                pr = load_project(pid)
                with lock_for(pid):
                    data = packager.zip_dir(pdir, export_filter)
                return self.send_bytes(data, "application/zip", f"{packager.epm_name(pr)}.theme.zip")

        if p == ["import"] and method == "POST":
            pid = import_project(self.read_body())
            return self.send_json(load_project(pid), 201)

        raise ApiError(404, "Unknown API route")


EXPORT_TOP = ("project.json", "source/", "render/", "workspace/elux/", "workspace/input/ebkepm")


def export_filter(rel):
    """What goes into a saved project file: settings, images and epkg release history."""
    return rel.startswith(EXPORT_TOP) and not rel.endswith(".tmp")


def import_project(data):
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile:
        raise ApiError(400, "That is not a saved project (.theme.zip)")
    names = zf.namelist()
    if "project.json" not in names:
        raise ApiError(400, "No project.json in that file")
    pid = new_id()
    dest = project_dir(pid)
    os.makedirs(dest)
    for n in names:
        if n.endswith("/"):
            continue
        norm = os.path.normpath(n)
        if norm.startswith("..") or os.path.isabs(norm) or not export_filter(n.replace(os.sep, "/")):
            continue
        target = os.path.join(dest, norm)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with zf.open(n) as src, open(target, "wb") as out:
            shutil.copyfileobj(src, out)
    pr = load_project(pid)
    pr["id"] = pid
    for b in pr.get("brandings", []):
        if not ID_RE.match(b.get("id", "")):
            raise ApiError(400, "Project file is damaged")
    save_project(pid, pr)
    return pid


def build_worker(pid, project, release_type, st):
    def log(text):
        st["log"] += text
    try:
        sdk = epkg_status()
        log(f"Building {packager.epm_name(project)} ({release_type}, unsigned) with {sdk['version']} from {sdk['image'] or 'PATH'}\n")
        name, unchanged = packager.run_build(project, project_dir(pid), release_type, EPKG_MODE, sdk["image"], log)
        st["package"] = name
        st["unchanged"] = unchanged
        st["state"] = "done"
        log("\nBuild finished.\n")
    except Exception as e:
        st["state"] = "failed"
        st["error"] = str(e)
        log(f"\nBuild failed: {e}\n")
    st["finished"] = time.time()


def main():
    mimetypes.add_type("text/javascript", ".js")
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    shown = "localhost" if HOST in ("0.0.0.0", "127.0.0.1") else HOST
    print(f"Theme Studio on http://{shown}:{PORT}  (epkg mode: {EPKG_MODE}, data: {DATA})", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
