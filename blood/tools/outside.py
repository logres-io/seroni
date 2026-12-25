"""Whether a project outside this repository can use the packages, at the commit that is checked out.

    python3 blood/tools/outside.py           # makes such a project, compiles it and runs it
    python3 blood/tools/outside.py --write   # writes /workspace.blood, after a change of blood/workspace.blood

Blood finds a package of a repository by the workspace.blood at its top, so there is one there beside the one in blood/.
"""
import os
import re
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
NEEDS = {"core": "seroni", "data": "seroni.data", "http": "seroni.http", "auth": "seroni.auth", "logres": "seroni.logres", "redis": "seroni.redis"}
ALL = "[.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]"


def top():
    inner = open(ROOT + "/blood/workspace.blood").read()
    members = re.search(r"members: \[(.*?)\]", inner, re.S)[1]
    toolchain = re.search(r'toolchain: "([^"]+)"', inner)[1]
    names = ["blood/" + m for m in re.findall(r'"([^"]+)"', members)]
    return ("// Lets a project elsewhere depend on a package in blood/. Written by blood/tools/outside.py --write; work in blood/.\n"
            "Workspace {\n    members: [" + ", ".join(f'"{n}"' for n in names) + "]\n"
            f'    toolchain: "{toolchain}"\n' + "}\n"), toolchain


def caps_of(where):
    """What a package says it may do. A dependency on it has to say the same."""
    return re.search(r"^    caps: (\[.*?\])", open(f"{ROOT}/blood/{where}/package.blood").read(), re.M | re.S)[1]


def lock(folder, env):
    """Approves what the packages ask for, as `blood pkg lock` says it, and locks."""
    path = folder + "/package.blood"
    for _ in range(30):
        ran = subprocess.run(["blood", "pkg", "lock"], cwd=folder, env=env, capture_output=True, text=True)
        said = ran.stdout + ran.stderr
        if ran.returncode == 0:
            return
        manifest = open(path).read()
        asked = re.findall(r"grants:\s+(Grant \{.*\})", said)
        if not asked:
            sys.exit(said)
        for grant in asked:
            way = re.search(r"via: \[[^\]]*\]", grant)[0]
            manifest = re.sub(r" *Grant \{ " + re.escape(way) + r".*\}\n", "", manifest)
            manifest = manifest.replace("grants: [\n", "grants: [\n        " + grant + "\n", 1)
        open(path, "w").write(manifest)
    sys.exit("it asks for ever more grants")


def main():
    wanted, toolchain = top()
    if "--write" in sys.argv:
        open(ROOT + "/workspace.blood", "w").write(wanted)
        return
    if open(ROOT + "/workspace.blood").read() != wanted:
        sys.exit("/workspace.blood is not that of blood/workspace.blood: run python3 blood/tools/outside.py --write")
    rev = subprocess.run(["git", "-C", ROOT, "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()
    # A repository on this machine is for tests only, so Blood wants to be told.
    env = dict(os.environ, BLOOD_PKG_ALLOW_LOCAL="1")
    with tempfile.TemporaryDirectory() as folder:
        deps = "".join(f'        Dep {{ name: "{name}", source: .Git {{ url: "file://{ROOT}", rev: "{rev}", path: "blood/{where}" }}, caps: {caps_of(where)} }}\n'
                       for where, name in NEEDS.items())
        with open(folder + "/package.blood", "w") as f:
            f.write(f'Package {{\n    name: "shop"\n    version: "0.1.0"\n    entry: "shop.main"\n    toolchain: "{toolchain}"\n    caps: {ALL}\n'
                    f"    deps: [\n{deps}    ]\n    grants: [\n    ]\n}}\n")
        with open(folder + "/main.blood", "w") as f:
            f.write('namespace shop\n\nfn main() needs { std.sys.Stdio } {\n    let route = seroni.http.get("shop.ping", "/ping", .Public)\n'
                    '    provide { seroni.http.RequestLog.Stderr } { seroni.http.RequestLog.line("a project elsewhere has ${route.pattern}") }\n}\n')
        lock(folder, env)
        ran = subprocess.run(["blood", "run"], cwd=folder, env=env, capture_output=True, text=True)
        if ran.returncode != 0 or "a project elsewhere has /ping" not in ran.stdout + ran.stderr:
            sys.exit(ran.stdout + ran.stderr)
        print(f"ok: a project elsewhere uses {', '.join(NEEDS.values())}")


main()
