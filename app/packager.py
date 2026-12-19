"""Turn a theme-studio project into an epkg workspace and build it.

Package layout (one EPM, several brandings, exactly one active):

  custom_<name>                    EPM
  └─ custom_<name>_<branding> (×N) FPM per branding. Holds the theme folder
                                   /usr/share/elux/themes/<name>_<branding>/;
                                   postInst activates it, postUninst falls back
                                   to the system default theme.

Who sets the active theme is a project setting (themeOwner):

  package  The FPMs conflict with each other, so only one can be installed.
           The active branding is preselected (installoption=1), the rest are
           off (0). Its postInst writes [Layout] CurrentTheme to terminal.ini.
  scout    Every FPM is preselected and only installs its theme folder: no
           install scripts, no conflicts, terminal.ini is never touched.
           Scout picks the theme per OU with [Layout] CurrentTheme=<theme>.
"""

import configparser
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import zipfile

NAME_RE = re.compile(r"^[a-z][a-z0-9_]*$")
DEFAULT_VENDOR = "%CITRIX%"  # epkg macro, used when the vendor field is empty
EPM_PREFIX = "custom_"
CATEGORY = "Miscellanious"  # sic: spelling used by Citrix/Unicon packages
OWNERS = ("package", "scout")
SYSTEM_THEMES = ("unicon_default",)  # shipped with the OS in /usr/share/elux/themes
SIZE_WARN = 5 * 1024 * 1024  # per branding; soft limit, never blocks a build
SCOUT_THEME_DIR = "/setup/elux/themes"  # where Scout's file transfer puts themes

SLOT_FILES = {
    "desktopBackgroundImage": "desktopBackgroundImage",
    "productImage": "productImage",
    "brandImage": "brandImage",
    "welcomeBackgroundImage": "welcomeBackgroundImage",
}

EPM_KEYS = [
    "category", "conflicts", "containers", "copyright", "corrupts", "description",
    "licence", "majorVersion", "name", "pkgoption", "postinstall", "postuninstall",
    "preinstall", "preuninstall", "provides", "release", "requires", "summary",
    "vendor", "version",
]
FPM_KEYS = [
    "conflicts", "containers", "copyright", "corrupts", "description",
    "hasGzArchive", "hasXzArchive", "hasXzArchiveWithGzSuffix", "installoption",
    "majorVersion", "name", "provides", "release", "requires", "size", "sort",
    "summary", "vendor", "version",
]


class PackageError(Exception):
    pass


# --------------------------------------------------------------------------- validation

def validate(project):
    """Return a list of human readable problems. Empty list means buildable."""
    errors = []
    pkg = project.get("package", {})
    if not NAME_RE.match(pkg.get("name", "")):
        errors.append("Package name must start with a lowercase letter and use only a-z, 0-9 and _.")
    if not pkg.get("version"):
        errors.append("Package version is empty.")
    brandings = project.get("brandings", [])
    if project.get("themeOwner", "package") not in OWNERS:
        errors.append("Choose who sets the active theme: this package or Scout.")
    if not brandings:
        errors.append("Add at least one branding.")
    seen = set()
    for b in brandings:
        t = b.get("key", "")
        label = t or "(unnamed)"
        if not NAME_RE.match(t):
            errors.append(f"Branding '{label}': name must start with a lowercase letter and use only a-z, 0-9 and _.")
        if t in seen:
            errors.append(f"Branding name '{t}' is used twice.")
        theme = f"{pkg.get('name', '')}_{t}"
        if theme in SYSTEM_THEMES:
            errors.append(f"Branding '{label}': the theme folder {theme} would replace the UniconOS default theme. "
                          "Pick another package or branding name.")
        seen.add(t)
        if not re.match(r"^#[0-9A-Fa-f]{6}$", b.get("accentColor", "")):
            errors.append(f"Branding '{label}': accent colour must look like #RRGGBB.")
        slots = b.get("slots", {})
        for req in ("desktopBackgroundImage", "productImage", "brandImage"):
            if not slots.get(req, {}).get("rendered"):
                errors.append(f"Branding '{label}': {req} has no image yet.")
        if b.get("welcomeBackgroundLayout", "none") != "none" and not slots.get("welcomeBackgroundImage", {}).get("rendered"):
            errors.append(f"Branding '{label}': welcome layout needs a welcomeBackgroundImage.")
    if (owner(project) == "package" and brandings
            and not any(b.get("id") == project.get("activeBrandingId") for b in brandings)):
        errors.append("Pick which branding is active.")
    return errors


def warnings(project, project_dir):
    """Things worth a second look that never block a build."""
    out = []
    for b in project.get("brandings", []):
        size = branding_size(project, project_dir, b)
        if size > SIZE_WARN:
            out.append(f"Branding '{b.get('key')}' is {mb(size)} (the UniconOS default theme is about 1.8 MB). "
                       "Every device downloads it, and large images can make the login screen appear more slowly. "
                       f"Try to stay under {mb(SIZE_WARN)}, for example with a smaller desktop background image.")
    return out


def mb(n):
    return f"{n / 1024 / 1024:.1f} MB"


# --------------------------------------------------------------------------- helpers

def owner(project):
    return "scout" if project.get("themeOwner") == "scout" else "package"

def epm_name(project):
    return EPM_PREFIX + project["package"]["name"]


def theme_name(project, b):
    """Theme folder name on the device: <name>_<branding>, e.g. acme_blue."""
    return f"{project['package']['name']}_{b['key']}"


def fpm_names(project):
    """Branding id -> FPM name: custom_<name>_<branding>."""
    epm = epm_name(project)
    return {b["id"]: f"{epm}_{b['key']}" for b in project["brandings"]}


def theme_config(project, b):
    slots = b.get("slots", {})
    cfg = {"name": theme_name(project, b), "accentColor": b["accentColor"].upper()}
    for key in ("desktopBackgroundImage", "productImage", "brandImage"):
        s = slots[key]
        cfg[key] = {"type": s.get("format", "png"), "scaling": s.get("scaling", "contain")}
    layout = b.get("welcomeBackgroundLayout", "none")
    w = slots.get("welcomeBackgroundImage", {})
    if layout != "none" and w.get("rendered"):
        cfg["welcomeBackgroundImage"] = {"type": w.get("format", "png"), "scaling": w.get("scaling", "crop")}
        cfg["welcomeBackgroundLayout"] = layout
    return cfg


def config_json(project, b):
    cfg = theme_config(project, b)
    # Same compact style as unicon_default/config.json
    rows = [f"  {json.dumps(k)}: {json.dumps(v, separators=(', ', ': '))}" for k, v in cfg.items()]
    return ("{\n" + ",\n".join(rows) + "\n}\n").encode()


def theme_files(project, project_dir, b, strict=True):
    """The files of one theme folder: [(file name, bytes or source path)]."""
    cfg = theme_config(project, b) if strict else {}
    files = [("config.json", config_json(project, b))] if strict else []
    for key in SLOT_FILES:
        s = b.get("slots", {}).get(key, {})
        if strict and key not in cfg:
            continue
        if not strict and (not s.get("rendered") or (key == "welcomeBackgroundImage"
                                                      and b.get("welcomeBackgroundLayout", "none") == "none")):
            continue
        fmt = s.get("format", "png")
        src = os.path.join(project_dir, "render", b["id"], f"{key}.{fmt}")
        if not os.path.isfile(src):
            if strict:
                raise PackageError(f"Rendered image missing: {theme_name(project, b)}/{key}.{fmt}")
            continue
        files.append((f"{key}.{fmt}", src))
    return files


def branding_size(project, project_dir, b):
    """Bytes in the theme folder on the device (images plus a small config.json)."""
    return sum(os.path.getsize(src) for _, src in theme_files(project, project_dir, b, strict=False)) + 300


def read_existing_releases(ebkepm_path):
    """Keep release numbers epkg bumped in earlier release builds."""
    releases = {}
    if not os.path.isfile(ebkepm_path):
        return releases
    cp = configparser.ConfigParser(interpolation=None, strict=False)
    cp.optionxform = str
    try:
        cp.read(ebkepm_path, encoding="utf-8")
    except configparser.Error:
        return releases
    for sec in cp.sections():
        name = cp[sec].get("name")
        if name:
            releases[name] = cp[sec].get("release", "0")
    return releases


def ini_section(title, keys, values):
    lines = [f"[{title}]"]
    for k in keys:
        lines.append(f"{k}={values.get(k, '')}")
    return "\n".join(lines) + "\n"


def activate_script(theme):
    return f"""#!/bin/bash
# Generated by Theme Studio: activates theme "{theme}".

readonly theme="{theme}"
readonly theme_dir="/usr/share/elux/themes/$theme"
readonly boot_theme_dir="/boot/theme/"

# Boot/plymouth branding is read from /boot/theme
if [[ ! -e $boot_theme_dir ]]; then
    mkdir "$boot_theme_dir"
fi
cp "$theme_dir"/* "$boot_theme_dir"

# Enable theme during update
if [[ -f /setup/terminal.ini ]]; then
    ucinitool -f /setup/terminal.ini -s Layout CurrentTheme="$theme"
fi

# Enable theme during first boot / factory reset
ucinitool -f /usr/setup/terminal.ini -s Layout CurrentTheme="$theme"

# Apply to the running desktop if the settings daemon is available
ucsettingsctl -o Desktop -v CurrentTheme="$theme" || true
"""


def deactivate_script(theme):
    return f"""#!/bin/bash
# Generated by Theme Studio: falls back to unicon_default when "{theme}"
# is removed and was the active theme.

# Upgrade (or switch where this FPM is reinstalled): nothing to do
if [[ $1 -ne 0 ]]; then
    exit 0
fi

readonly theme="{theme}"
readonly fallback="unicon_default"
readonly boot_theme_dir="/boot/theme/"
was_active=0

for ini in /setup/terminal.ini /usr/setup/terminal.ini; do
    if [[ -f $ini ]]; then
        currentTheme="$(ucinitool -f "$ini" -s Layout CurrentTheme)"
        if [[ "$currentTheme" = "$theme" ]]; then
            ucinitool -f "$ini" -s Layout CurrentTheme="$fallback"
            was_active=1
        fi
    fi
done

if [[ $was_active -eq 1 ]]; then
    if [[ -d /usr/share/elux/themes/$fallback ]]; then
        mkdir -p "$boot_theme_dir"
        cp /usr/share/elux/themes/$fallback/* "$boot_theme_dir"
    fi
    ucsettingsctl -o Desktop -v CurrentTheme="$fallback" || true
fi
"""


# --------------------------------------------------------------------------- workspace

def write_workspace(project, project_dir):
    """Generate <project_dir>/workspace: input/, elux/ ready for epkg."""
    errors = validate(project)
    if errors:
        raise PackageError("\n".join(errors))

    ws = os.path.join(project_dir, "workspace")
    elux_dir = os.path.join(ws, "elux")
    input_dir = os.path.join(ws, "input")
    os.makedirs(elux_dir, exist_ok=True)
    os.makedirs(input_dir, exist_ok=True)

    pkg = project["package"]
    epm = epm_name(project)
    fpms = fpm_names(project)
    releases = read_existing_releases(os.path.join(input_dir, "ebkepm"))

    # The workspace belongs to the studio: regenerate every FPM input folder
    # and install script (brandings may have been renamed or removed).
    for entry in os.listdir(input_dir):
        p = os.path.join(input_dir, entry)
        if os.path.isdir(p):
            shutil.rmtree(p)
    # epkg's change tracking (.md5/.size) is dropped too: every build rebuilds
    # every FPM. Partial release builds would need .sig files for the skipped
    # FPMs, which unsigned builds never have. The studio detects "nothing
    # changed" itself (see input_fingerprint).
    for entry in os.listdir(elux_dir):
        if os.path.splitext(entry)[1] in (".postInst", ".postUninst", ".md5", ".size", ".sig"):
            os.remove(os.path.join(elux_dir, entry))

    for b in project["brandings"]:
        theme = theme_name(project, b)
        tdir = os.path.join(input_dir, fpms[b["id"]], "usr", "share", "elux", "themes", theme)
        os.makedirs(tdir, exist_ok=True)
        for fname, data in theme_files(project, project_dir, b):
            if isinstance(data, bytes):
                with open(os.path.join(tdir, fname), "wb") as fh:
                    fh.write(data)
            else:
                shutil.copyfile(data, os.path.join(tdir, fname))

    # elux/ meta files
    with open(os.path.join(elux_dir, "control"), "w") as fh:
        fh.write("[Global]\ncheckMissingFiles=true\n")
    if not os.path.isfile(os.path.join(elux_dir, "version")):
        with open(os.path.join(elux_dir, "version"), "w") as fh:
            fh.write("9")
    with open(os.path.join(elux_dir, "variables"), "w") as fh:
        fh.write("")

    scout = owner(project) == "scout"
    for b in project["brandings"] if not scout else []:  # Scout mode: no install scripts
        name = fpms[b["id"]]
        theme = theme_name(project, b)
        for suffix, body in ((".postInst", activate_script(theme)),
                             (".postUninst", deactivate_script(theme))):
            path = os.path.join(elux_dir, name + suffix)
            with open(path, "w", newline="\n") as fh:
                fh.write(body)
            os.chmod(path, 0o755)

    # input/ebkepm
    vendor = pkg.get("vendor") or DEFAULT_VENDOR
    major = pkg.get("majorVersion", "")
    common = {"containers": "2048", "copyright": vendor, "vendor": vendor, "majorVersion": major}
    out = []
    out.append(ini_section("EPM", EPM_KEYS, dict(common,
        category=CATEGORY,
        description=pkg.get("description") or "Provides theme assets for customer branding",
        name=epm, pkgoption="0", release=releases.get(epm, "0"),
        requires="%ELUX_BASEREQ", summary=pkg.get("summary") or f"{pkg['name']} branding",
        version=pkg["version"])))

    fpm_common = dict(common, hasGzArchive="false", hasXzArchive="false",
                      hasXzArchiveWithGzSuffix="false", size="0", version=pkg["version"])
    all_fpms = [fpms[b["id"]] for b in project["brandings"]]
    for i, b in enumerate(project["brandings"], start=1):
        name = fpms[b["id"]]
        theme = theme_name(project, b)
        others = "|".join(n for n in all_fpms if n != name)
        if scout:
            # Theme files only. Scout activates one with [Layout] CurrentTheme.
            fields = dict(conflicts="", corrupts="", installoption="1",
                          description=f"Installs the theme {theme}. Activate it in Scout with [Layout] CurrentTheme={theme}.",
                          summary=f"Branding {b['key']}")
        else:
            active = b["id"] == project["activeBrandingId"]
            fields = dict(conflicts=others, corrupts="elux_theme", installoption="1" if active else "0",
                          description=f"Installs and activates the theme {theme}. Select only one branding.",
                          summary=f"Branding {b['key']}" + (" (default)" if active else ""))
        out.append(ini_section(f"FPM{i}", FPM_KEYS, dict(fpm_common, **fields,
            name=name, release=releases.get(name, "0"), requires="elux_desktop", sort=str(i))))

    with open(os.path.join(input_dir, "ebkepm"), "w", newline="\n") as fh:
        fh.write("\n".join(out))

    with open(os.path.join(ws, ".gitignore"), "w") as fh:
        fh.write("/output\n/tmp\n/.devcontainer\n/input/ebkworkspace\nepkg.log\n")
    return ws


# --------------------------------------------------------------------------- build

NO_CHANGE_MARK = "neither a fpm nor the epm has changed"


def epkg_command(ws, script, mode, image):
    if mode == "local":
        # Running inside the SDK container: point /workspace at the project
        return ["bash", "-c", script.replace("/workspace", ws)]
    uid = []
    if hasattr(os, "getuid"):
        uid = ["--user", f"{os.getuid()}:{os.getgid()}"]
    return ["docker", "run", "--rm", "--platform", "linux/amd64",
            "-v", f"{ws}:/workspace", *uid, image, "bash", "-c", script]


def run_step(cmd, ws, log):
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, cwd=ws)
    text = []
    for line in iter(proc.stdout.readline, b""):
        line = line.decode("utf-8", "replace")
        text.append(line)
        log(line)
    proc.wait()
    return proc.returncode, "".join(text)


def last_package(project_dir):
    d = os.path.join(project_dir, "packages")
    zips = sorted(f for f in os.listdir(d) if f.endswith(".zip")) if os.path.isdir(d) else []
    return zips[-1] if zips else None


def input_fingerprint(ws, release_type):
    """Hash of everything that goes into a package, minus release numbers
    (epkg bumps those itself), so an unchanged project is not rebuilt."""
    h = hashlib.sha256(release_type.encode())
    roots = [os.path.join(ws, "input"), os.path.join(ws, "elux")]
    for root in roots:
        for dirpath, dirs, files in os.walk(root):
            dirs.sort()
            for f in sorted(files):
                if f == "ebkworkspace":  # epkg's own state, rewritten by each build
                    continue
                path = os.path.join(dirpath, f)
                h.update(os.path.relpath(path, ws).encode())
                with open(path, "rb") as fh:
                    data = fh.read()
                if f == "ebkepm":
                    data = re.sub(rb"(?m)^release=.*$", b"", data)
                h.update(hashlib.sha256(data).digest())
    return h.hexdigest()


def run_build(project, project_dir, release_type, mode, image, log, sign=False):
    """Write the workspace, run epkg Build + Install --createZip.

    Returns (package_zip_name, unchanged). The zip is kept in <project_dir>/packages/.
    """
    ws = write_workspace(project, project_dir)
    log(f"Workspace written to {ws}\n\n")
    pkg_dir = os.path.join(project_dir, "packages")
    stamp = os.path.join(pkg_dir, ".fingerprint")
    fp = input_fingerprint(ws, release_type)
    prev = last_package(project_dir)
    if prev and os.path.isfile(stamp) and open(stamp).read().strip() == fp:
        log(f"Nothing changed since the last {release_type} build: keeping {prev}\n")
        return prev, True

    build = (f"cd /workspace && epkg -m Build --container elux7 --releaseType {release_type} --log"
             + (" --autoIncrementVersion" if release_type == "release" else "")
             + ("" if sign else " --skipSign"))
    rc, text = run_step(epkg_command(ws, build, mode, image), ws, log)
    if NO_CHANGE_MARK in text:
        raise PackageError("epkg found nothing to build. Change the version or try a test build.")
    if rc != 0:
        raise PackageError(f"epkg Build exited with code {rc}")

    # Every FPM was just rebuilt (see write_workspace), so a clean
    # development container is all Install needs.
    dev = os.path.join(ws, ".devcontainer")
    shutil.rmtree(dev, ignore_errors=True)
    os.makedirs(os.path.join(dev, "UC_ELUX7-1.0-1"))
    install = ("cd /workspace && "
               f"epkg -m Install --releaseType {release_type} --createZip --force "
               "--development-container /workspace/.devcontainer")
    rc, _ = run_step(epkg_command(ws, install, mode, image), ws, log)
    if rc != 0:
        raise PackageError(f"epkg Install exited with code {rc}")

    zips = [a for a in list_artifacts(ws) if a.endswith(".zip")]
    if not zips:
        raise PackageError("epkg did not create a zip")
    shutil.rmtree(pkg_dir, ignore_errors=True)
    os.makedirs(pkg_dir)
    name = os.path.basename(zips[0])
    shutil.copyfile(os.path.join(ws, zips[0]), os.path.join(pkg_dir, name))
    with open(stamp, "w") as fh:
        fh.write(fp)
    return name, False


def list_artifacts(ws):
    found = []
    root = os.path.join(ws, "output", "container")
    if os.path.isdir(root):
        for dirpath, _, files in os.walk(root):
            for f in sorted(files):
                if f.endswith((".epm", ".fpm", ".sig", ".zip")):
                    found.append(os.path.relpath(os.path.join(dirpath, f), ws).replace(os.sep, "/"))
    return found


# --------------------------------------------------------------------------- Scout bundle

def scout_entries(project):
    """Text that tells a Scout admin what to configure, for the bundle and the Build tab."""
    pkg_mode = owner(project) == "package"
    lines = [
        f"Scout setup for {epm_name(project)}",
        "=" * (16 + len(epm_name(project))),
        "",
        "Two ways to get a theme onto devices:",
        "",
        "A. Install the package. Its themes land in /usr/share/elux/themes/.",
        ("   This package activates its active branding itself. A CurrentTheme entry in\n"
         "   Scout overrides that, so leave it out unless you want to switch themes there.")
        if pkg_mode else
        ("   The package only installs the theme files. Activate one theme per OU with\n"
         "   the Advanced file entry from step 2 below."),
        "",
        "B. No package: transfer the theme files with Scout (folders in this zip).",
        "",
        "1. Files to transfer (only for B). Upload each file and set its destination:",
        "",
    ]
    for b in project["brandings"]:
        theme = theme_name(project, b)
        lines.append(f"   Branding {b['key']}:")
        for fname in theme_file_names(b):
            lines.append(f"     themes/{theme}/{fname}  ->  {SCOUT_THEME_DIR}/{theme}/{fname}")
        lines.append("")
    lines += [
        ("2. Activate one theme with an Advanced file entry (needed for B; for A only to override"
         " the package):" if pkg_mode else "2. Activate one theme with an Advanced file entry (needed for A and B):"),
        "",
        "   File:    /setup/terminal.ini",
        "   Section: Layout",
        "   Entry:   CurrentTheme",
        "   Value:   one of",
    ]
    lines += [f"            {theme_name(project, b)}" for b in project["brandings"]]
    lines += [
        "",
        "   As ini text:",
    ]
    lines += [f"     [Layout] CurrentTheme={theme_name(project, b)}" for b in project["brandings"]]
    lines += [
        "",
        "Reboot the devices after the files arrive and again after changing CurrentTheme.",
        "To go back to the standard look, set CurrentTheme=unicon_default.",
        "",
    ]
    return "\n".join(lines)


def theme_file_names(b):
    names = ["config.json"]
    for key in SLOT_FILES:
        if key == "welcomeBackgroundImage" and b.get("welcomeBackgroundLayout", "none") == "none":
            continue
        names.append(f"{key}.{b.get('slots', {}).get(key, {}).get('format', 'png')}")
    return names


def scout_bundle(project, project_dir):
    """Zip: themes/<theme>/<files> per branding plus SCOUT-SETUP.txt."""
    errors = validate(project)
    if errors:
        raise PackageError("\n".join(errors))
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("SCOUT-SETUP.txt", scout_entries(project).replace("\n", "\r\n"))
        for b in project["brandings"]:
            theme = theme_name(project, b)
            for fname, data in theme_files(project, project_dir, b):
                arc = f"themes/{theme}/{fname}"
                if isinstance(data, bytes):
                    zf.writestr(arc, data)
                else:
                    zf.write(data, arc)
    return buf.getvalue()


def zip_dir(path, include=None):
    """Zip a directory into memory. include(relpath) -> bool filters entries."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for dirpath, _, files in os.walk(path):
            for f in files:
                full = os.path.join(dirpath, f)
                rel = os.path.relpath(full, path).replace(os.sep, "/")
                if include is None or include(rel):
                    zf.write(full, rel)
    return buf.getvalue()
