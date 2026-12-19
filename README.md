# UniconOS Theme Studio

A local web tool for building UniconOS 7 (formerly eLux) branding packages. It runs anywhere Docker runs (Windows, macOS, Linux) and opens in a normal browser.

- Upload the theme images, then drag, zoom and frame each one at its exact output size.
- Preview the desktop, start menu, login/welcome and boot screens (approximate, based on OS 7.2611). Neutral placeholders are shown where a slot is still empty.
- Light, dark or system colour mode, with the switch at the top right.
- Keep several brandings in one package. Choose whether the package or Scout sets the active one.
- **Download Scout bundle** gives each branding's theme files plus a `SCOUT-SETUP.txt` with the Scout entries, for rolling a theme out without a package.
- **Export…** saves the package as a `custom_<name>.theme.zip` you can keep in any local folder; **Import…** opens it again.
- **Build & save package** runs `epkg` Build + Install `--createZip` in the container and saves the package zip, ready to import in ELIAS.
- **Advanced** offers the generated `elux/` and `input/` folders, so a customer can build with the epkg SDK themselves.

## Start

1. Install Docker: [Docker Desktop](https://docs.docker.com/get-docker/) on Windows and macOS, Docker Engine with the Compose plugin on Linux.
2. [Install the epkg SDK](#install-the-epkg-sdk). You can skip this and do it later: without it you can design, preview and export, but not build packages.
3. Download or clone this repository and run the start script in its folder.

| System | Command |
|---|---|
| macOS, Linux | `./start.sh` |
| Windows | `start.cmd` (or double-click it) |

Then open http://localhost:8484. Projects, uploads and build workspaces are stored in `./data`.

### How the SDK is found

The start script looks through your local Docker images and runs `epkg --epkgversion` in each candidate until one answers:

1. `EPKG_IMAGE`, if you set it as an environment variable or in `.env`
2. images named `...sdk-epkg`, newest tag first
3. other images with `epkg` in the name, or built on the SDK image

The studio is then built on top of that image, and the choice is saved in `.env`. After that, `docker compose up -d --build` uses the same image. To switch to another one, for example after loading a newer SDK, change or remove the `EPKG_IMAGE` line in `.env` and run the start script again.

`./start.sh --check` (Windows: `start.cmd -Check`) only reports what it finds:

```
epkg SDK:    citrix/uniconos7-sdk-epkg:7.2609.0-5 (epkg version git9da8cea)
epkg alias:  found
```

The studio shows the same result at the top right: "epkg ready" or "epkg not found".

## Install the epkg SDK

epkg comes as a Docker image from Citrix. It is not on Docker Hub and is not part of this repository.

### 1. Get the image and load it

Request the download link as described on the [Citrix epkg page](https://www.citrix.com/downloads/Elux-Download-Pages/Elux-Scout-Tool/eLux_packaging_tool_epkg.html). Then load the file you get and check its name:

```bash
docker load -i <downloaded-file>
```

```bash
docker images
```

### 2. Check that epkg runs

Use the name and tag from the list:

```bash
docker run --rm --platform linux/amd64 citrix/uniconos7-sdk-epkg:7.2609.0-5 epkg --epkgversion
```

It should print a line such as `epkg version git9da8cea`. Now run the start script, and the studio can build packages.

### 3. Create the epkg alias

The studio does not need the alias. It is for running `epkg` yourself, for example on the sources from **Advanced**. The alias starts the container in the current folder. Change the image name if yours is different.

**macOS** (zsh): add this to `~/.zshrc`, then open a new terminal.

```bash
alias epkg='docker run -it --rm --platform linux/amd64 -v "$(pwd)":/workspace -w /workspace citrix/uniconos7-sdk-epkg:7.2609.0-5 epkg'
```

**Linux** (bash): add this to `~/.bashrc`, then open a new terminal. `--user` makes the created files belong to you instead of root.

```bash
alias epkg='docker run -it --rm --user "$(id -u):$(id -g)" -v "$(pwd)":/workspace -w /workspace citrix/uniconos7-sdk-epkg:7.2609.0-5 epkg'
```

**Windows** (PowerShell): a PowerShell alias can't hold arguments, so use a function. Open your profile with the first command, add the function, and open a new PowerShell window.

```powershell
if (!(Test-Path $PROFILE)) { New-Item -ItemType File -Force $PROFILE }; notepad $PROFILE
```

```powershell
function epkg { docker run -it --rm --platform linux/amd64 -v "${PWD}:/workspace" -w /workspace citrix/uniconos7-sdk-epkg:7.2609.0-5 epkg @args }
```

If PowerShell refuses to load the profile, allow local scripts once with `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

Test it on any system:

```bash
epkg --epkgversion
```

### Build the sources by hand

Under **Build > Advanced** you can download the `elux/` and `input/` folders. Unzip them into an empty folder and run these there, one after the other:

```bash
epkg -m Build --container elux7 --releaseType release --skipSign --autoIncrementVersion
```

```bash
mkdir -p .devcontainer/UC_ELUX7-1.0-1
```

```bash
epkg -m Install --releaseType release --createZip --force --development-container /workspace/.devcontainer
```

The finished zip is in the `output` folder. In Windows PowerShell, leave out `-p` in the second command.

## Run without the container (development)

```bash
EPKG_MODE=docker python3 app/server.py
```

The web service then runs on the host (Python 3.10+, standard library only). It finds the SDK image in the same order and runs each build with `docker run`.

## Naming

You type only two names. Everything else is derived:

| You type | Becomes |
|---|---|
| Package name `acme` | EPM `custom_acme` |
| Branding name `blue` | FPM `custom_acme_blue`, theme folder `/usr/share/elux/themes/acme_blue/` |

The EPM category is always `Miscellanious`. An empty vendor field becomes the SDK macro `%CITRIX%`.

A branding whose theme folder would be `unicon_default` (package `unicon`, branding `default`) is refused, because it would replace the OS default theme.

## Who sets the active theme

A package setting, **Active theme set by**, decides who writes `[Layout] CurrentTheme`, so the package and Scout don't fight over it.

| | This package (default) | Scout |
|---|---|---|
| FPMs | conflict with each other, one preselected | all preselected, no conflicts |
| Install scripts | postInst activates, postUninst falls back to `unicon_default` | none: terminal.ini is never touched |
| Active theme | the preselected branding | `unicon_default` until Scout sets one |
| Switching | select another FPM in ELIAS | change one Advanced file entry per OU |

In package mode a `CurrentTheme` entry in Scout still overrides the package; the Build tab says so. In Scout mode the Build tab lists the entry for each branding (file `/setup/terminal.ini`, section `Layout`, entry `CurrentTheme`, value `<name>_<branding>`), with a Copy button.

### Scout bundle

**Download Scout bundle** (Build tab) works without the SDK. The zip holds `themes/<name>_<branding>/` for each branding and `SCOUT-SETUP.txt`, which lists every file with its destination under `/setup/elux/themes/<name>_<branding>/` and the `CurrentTheme` entry, as in the Citrix theming guide.

### Size

The Build tab shows each branding's size. Above 5 MB it warns (it never blocks a build): every device downloads the theme, and large images can make the login screen appear more slowly. `unicon_default` is about 1.8 MB.

## What gets built (package mode)

```
custom_<name>                 EPM
├─ custom_<name>_<brandingA>  FPM, preselected (installoption=1)
│  └─ /usr/share/elux/themes/<name>_<brandingA>/   config.json + images
├─ custom_<name>_<brandingB>  FPM, off (installoption=0)
│  └─ /usr/share/elux/themes/<name>_<brandingB>/   config.json + images
└─ …
```

Each FPM has corrupts=elux_theme and requires=elux_desktop. The FPMs list each other in `conflicts=`, so only one can be installed. To switch branding on a device, an admin selects another FPM in ELIAS. No rebuild is needed.

The postInst does the same as a hand-made branding package:
- copies the theme to `/boot/theme/`
- sets `[Layout] CurrentTheme` in `/setup/terminal.ini` (if present) and `/usr/setup/terminal.ini`
- runs `ucsettingsctl -o Desktop -v CurrentTheme=<theme>`

The postUninst runs only on real removal (`$1 == 0`). If the removed theme was active, it switches back to `unicon_default`.

### Builds

- Packages are **not signed** for now (`--skipSign`).
- Release builds (the default) use `--autoIncrementVersion`. Every build rebuilds every FPM: a partial release build would need `.sig` files for the skipped FPMs, which unsigned builds don't have.
- If nothing changed since the last build of the same type, the studio skips epkg and offers the previous zip again.
- Release numbers are kept in the project's `input/ebkepm`, which also travels inside a saved project.

## Image slots

A new package or branding starts with the images of the OS default theme (`app/defaults/`), so it can be built right away. Replace the ones you want. The Build tab shows how many are still the default.

| Slot | File | Default output | Notes |
|---|---|---|---|
| Desktop background | desktopBackgroundImage.jpg | 3840×2160 JPEG, crop | unicon_default ships 4000×2100 |
| Product image | productImage.png | 660×660 PNG, contain | Citrix guide says 330×330; unicon_default ships 660×660 |
| Brand image | brandImage.png | 342×64 PNG, contain | Guide: 32 px high. unicon_default is 171×32 |
| Welcome background | welcomeBackgroundImage.png | 1920×1080 PNG, crop | Only with `welcomeBackgroundLayout` leftImage/fullImage (UniconOS 2611+) |

Sources: the Citrix UniconOS theming guides (2611, 2603 LTSR CU1), the `elux_theme` FPM from the 7.2507 container.

## Not verified yet

- How ELIAS shows `installoption=1` for an optional FPM (expected: preselected but can be deselected).
- Installing on a device and switching between branding FPMs.
- Scout mode: whether the boot splash follows a theme that Scout activates (the package no longer copies it to `/boot/theme/`).

## License

[MIT](LICENSE). The images in `app/defaults/` are the UniconOS default theme images. They belong to their owner, are included with permission and are not covered by the MIT license. The epkg SDK is Citrix software with its own license.

This is an independent project, not an official Citrix or Unicon product.
