#!/usr/bin/env python3
"""A private Tor network on localhost: 3 authorities, 9 relays, a bridge and an ordinary client (SOCKS 9250).

    network.py up      create on the first run, start and wait until it is ready
    network.py down    stop
    network.py clean   stop and delete

Needs tor and tor-gencert (Debian, Ubuntu: apt install tor).
"""
import json, os, re, shutil, signal, subprocess, sys, time

BASE = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".network")
# name -> (kind, OrPort). Ports from 15000: Windows often holds 5000-5020, and WSL may share its ports.
NODES = {f"auth{i}": ("auth", 15000 + i) for i in range(3)}
NODES |= {f"relay{i}": ("relay", 15003 + i) for i in range(9)}
NODES |= {"bridge0": ("bridge", 15020), "client": ("client", 0)}

AUTHORITY = """AuthoritativeDirectory 1
V3AuthoritativeDirectory 1
V3AuthVotingInterval 120
V3AuthVoteDelay 4
V3AuthDistDelay 4
TestingV3AuthInitialVotingInterval 20
TestingV3AuthInitialVoteDelay 4
TestingV3AuthInitialDistDelay 4
TestingDirAuthVoteGuard *
TestingDirAuthVoteHSDir *
TestingDirAuthVoteExit *
TestingMinExitFlagThreshold 0
MinUptimeHidServDirectoryV2 0
AuthDirMaxServersPerAddr 0
ConsensusParams cc_alg=2 hsdir_interval=48
ExitPolicy reject *:*
"""
ROLE = {
    "auth": AUTHORITY,
    "relay": "ExitRelay 1\nExitPolicy accept 127.0.0.0/8:*\nExitPolicyRejectPrivate 0\n",
    "bridge": "BridgeRelay 1\nPublishServerDescriptor 0\nExitPolicy reject *:*\n",
    "client": "SocksPort 127.0.0.1:9250\n",
}


def path(name, *rest):
    return os.path.join(BASE, name, *rest)


def read(*parts):
    with open(path(*parts)) as f:
        return f.read()


def run(*args, **options):
    return subprocess.run(args, check=True, capture_output=True, text=True, **options).stdout


def common(name, port):
    text = f"""TestingTorNetwork 1
DataDirectory {path(name)}
PidFile {path(name, "pid")}
Log notice file {path(name, "log")}
RunAsDaemon 1
"""
    if port:
        text += f"""Nickname {name}
Address 127.0.0.1
OrPort 127.0.0.1:{port}
SocksPort 0
ShutdownWaitLength 0
AssumeReachable 1
ContactInfo test
"""
    return text


def create():
    lines = ""
    for name in NODES:
        os.makedirs(path(name, "keys"), mode=0o700)
        os.chmod(path(name), 0o700)
    for name, (kind, port) in NODES.items():
        if kind != "auth":
            continue
        dir_port = port + 2000
        run("tor-gencert", "--create-identity-key", "--passphrase-fd", "0", "-m", "12",
            "-a", f"127.0.0.1:{dir_port}",
            "-i", path(name, "keys", "authority_identity_key"),
            "-s", path(name, "keys", "authority_signing_key"),
            "-c", path(name, "keys", "authority_certificate"), input="test\n")
        v3ident = re.search(r"^fingerprint (\w+)", read(name, "keys", "authority_certificate"), re.M)[1]
        with open(path(name, "torrc"), "w") as f:
            f.write(common(name, port) + f"DirPort 127.0.0.1:{dir_port}\n")
        listing = run("tor", "-f", path(name, "torrc"), "--DirAuthority", "x 127.0.0.1:1 " + "A" * 40,
                      "--list-fingerprint")
        fingerprint = re.search(r"^\S+((?: [0-9A-F]{4}){10})$", listing, re.M)[1].replace(" ", "")
        lines += (f"DirAuthority {name} orport={port} no-v2 v3ident={v3ident} "
                  f"127.0.0.1:{dir_port} {fingerprint}\n")
    for name, (kind, port) in NODES.items():
        with open(path(name, "torrc"), "w") as f:
            f.write(common(name, port) + lines + ROLE[kind])
            if kind == "auth":
                f.write(f"DirPort 127.0.0.1:{port + 2000}\n")
    open(path("created"), "w").close()


def wait(what, ready, seconds=240):
    print(f"Waiting: {what}", flush=True)
    deadline = time.time() + seconds
    while time.time() < deadline:
        try:
            if ready():
                return
        except OSError:
            pass  # the file does not exist yet
        time.sleep(2)
    sys.exit(f"Gave up waiting: {what}. Logs: {BASE}/*/log")


def fresh_consensus():
    # The bridge gives the directory to the tabs and sometimes lags: it keeps the first directory, with almost no relays.
    now = time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime())
    for name in ("relay0", "bridge0"):
        text = read(name, "cached-microdesc-consensus")
        until = re.search(r"^valid-until (.+)$", text, re.M)[1]
        if text.count("\nr ") != 12 or until <= now:
            return False
    return True


def up():
    if not os.path.exists(path("created")):
        shutil.rmtree(BASE, ignore_errors=True)
        create()
    down()
    for name in NODES:
        if os.path.exists(path(name, "log")):
            os.remove(path(name, "log"))
        if name != "client":
            run("tor", "-f", path(name, "torrc"), "--quiet")
    wait("the relays agree on the directory, about a minute", fresh_consensus)
    run("tor", "-f", path("client", "torrc"), "--quiet")
    wait("the ordinary client connects", lambda: "Bootstrapped 100%" in read("client", "log"))
    print("The network is ready")


def down():
    for name in NODES:
        try:
            pid = int(read(name, "pid"))
            if name.encode() in open(f"/proc/{pid}/cmdline", "rb").read():  # the number may belong to another program now
                os.kill(pid, signal.SIGINT)
        except (OSError, ValueError):
            pass
    time.sleep(2)


def clean():
    down()
    shutil.rmtree(BASE, ignore_errors=True)


commands = {"up": up, "down": down, "clean": clean}
if len(sys.argv) != 2 or sys.argv[1] not in commands:
    sys.exit(__doc__)
commands[sys.argv[1]]()
