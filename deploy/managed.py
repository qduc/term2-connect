#!/usr/bin/env python3
"""Pull the newest verified release. Run from the private managed Compose directory."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
from urllib.request import urlopen

REPO = 'qduc/term2-connect'
REMOTE = f'https://github.com/{REPO}.git'
SITE = 'https://connect.term2.dev'
IMAGE = 'term2-managed-edge'
CONFIG = Path('compose.yaml')
PREVIOUS = Path('compose.previous.yaml')
PAUSE = Path('deploy.paused')
PENDING = Path('deploy.pending')
LIVE = Path('deploy.live')
UI = Path('managed-ui.json')
UI_SHA = 'af85397b02af83b53f52649cefd9dae84167dd7e1367ae2213a48eeb1452b578'
AGENT_UI = Path('managed-agent-ui.json')
AGENT_UI_SHA = 'b63e25b6772736e10050c8b0a9d5c2fc836b18a4acca3d68a04a40a8356d25b3'


def run(*args, timeout=120, **options):
    return subprocess.run(args, check=True, timeout=timeout, **options)


def output(*args):
    return run(*args, stdout=subprocess.PIPE, text=True).stdout.strip()


def write(path, data):
    tmp = path.with_suffix(path.suffix + '.tmp')
    tmp.write_text(data)
    tmp.replace(path)


def fetch(url):
    with urlopen(url, timeout=15) as response:
        return json.load(response)


def version(tag):
    match = re.fullmatch(r'v(\d+)\.(\d+)\.(\d+)(?:-preview\.(\d+))?', tag)
    if not match:
        return None
    major, minor, patch, preview = match.groups()
    return int(major), int(minor), int(patch), preview is None, int(preview or 0)


def latest():
    refs = output('git', 'ls-remote', '--tags', REMOTE, 'refs/tags/v*')
    tags = {}
    for row in refs.splitlines():
        sha, ref = row.split()
        tag = ref.removeprefix('refs/tags/').removesuffix('^{}')
        if version(tag):
            tags[tag] = sha  # Git prints the peeled commit after an annotated tag.
    if not tags:
        return None
    tag = max(tags, key=version)
    return tag, tags[tag]


def ready(jobs):
    passed = {j['name'] for j in jobs if j['conclusion'] == 'success'}
    return {'standalone', 'self-host', 'term2'} <= passed and any(
        j['name'] == 'Deploy to vul2' and j['status'] == 'in_progress'
        and any(s['name'] == 'Confirm release tag and main ancestry'
                and s['conclusion'] == 'success' for s in j['steps'])
        for j in jobs)


def approved(tag, sha):
    api = f'https://api.github.com/repos/{REPO}/actions'
    runs = fetch(f'{api}/workflows/ci.yml/runs?event=push&head_sha={sha}')['workflow_runs']
    for item in runs:
        if (item['head_sha'] == sha and item['head_branch'] == tag
                and item['status'] == 'in_progress' and item['head_repository']['full_name'] == REPO):
            return ready(fetch(f"{api}/runs/{item['id']}/jobs")['jobs'])
    return False


def image(config):
    match = re.search(rf'^    image: {IMAGE}:([a-z0-9-]+)$', config, re.M)
    if not match:
        raise RuntimeError('Unexpected managed Compose image')
    return match[1]


def candidate(config, sha):
    old = image(config)
    context = f'context: ./release-{old}\n'
    if config.count(context) != 1:
        raise RuntimeError('Unexpected managed build context')
    return config.replace(f'image: {IMAGE}:{old}\n', f'image: {IMAGE}:{sha}\n').replace(
        context, f'context: ./release-{sha}\n')


def stage(sha):
    if hashlib.sha256(UI.read_bytes()).hexdigest() != UI_SHA:
        raise RuntimeError('Unexpected managed web client bundle')
    if hashlib.sha256(AGENT_UI.read_bytes()).hexdigest() != AGENT_UI_SHA:
        raise RuntimeError('Unexpected managed agent client bundle')
    target = Path('release-' + sha)
    if not target.exists():
        with tempfile.TemporaryDirectory(dir='.') as work:
            repo = Path(work) / 'repo'
            files = Path(work) / 'files'
            files.mkdir()
            run('git', 'clone', '-q', '--bare', '--single-branch', '--branch', 'main', REMOTE, repo)
            run('git', '-C', repo, 'merge-base', '--is-ancestor', sha, 'main')
            archive = Path(work) / 'source.tar'
            run('git', '-C', repo, 'archive', '-o', archive.resolve(), sha,
                '.dockerignore', 'Dockerfile', 'package.json', 'package-lock.json', 'migrations', 'public', 'src')
            run('tar', '-xf', archive, '-C', files)
            shutil.copyfile(UI, files / 'ui-legacy.json')
            shutil.copyfile(AGENT_UI, files / 'ui.json')
            # Tar respects the operator's private umask. COPY must still allow the
            # unprivileged container user to read these public application files.
            run('chmod', '-R', 'a+rX', files)
            files.rename(target)
    # A retry can reuse a context created by an earlier operator.
    for name, expected in [('ui-legacy.json', UI_SHA), ('ui.json', AGENT_UI_SHA)]:
        if hashlib.sha256((target / name).read_bytes()).hexdigest() != expected:
            raise RuntimeError(f'Unexpected staged {name} in {target}')
    # No Compose secrets or environment files in the Docker build context.
    run('docker', 'build', '--target', 'managed', '--build-arg', 'CONNECT_REVISION=' + sha,
        '-t', IMAGE + ':' + sha, target, timeout=360)


def start():
    run('docker', 'compose', 'config', '-q')
    run('docker', 'compose', 'up', '--no-deps', '--no-build', '-d', '--wait',
        '--wait-timeout', '75', 'edge', timeout=100)


def rollback():
    if not PREVIOUS.is_file():
        raise RuntimeError('No rollback configuration')
    write(PAUSE, 'Review the failed or rolled-back release before resuming.\n')
    write(CONFIG, PREVIOUS.read_text())
    start()
    PENDING.unlink(missing_ok=True)
    print('Restored', image(CONFIG.read_text()), 'and paused automation')


def healthy(sha):
    for attempt in range(4):
        try:
            data = fetch(SITE + '/healthz')
            if data.get('ready') is True and data.get('revision') == sha:
                with urlopen(SITE + '/account', timeout=10) as page:
                    if page.status == 200 and b'/account.js' in page.read():
                        return True
        except (OSError, ValueError):
            pass
        if attempt < 3:
            time.sleep(5)
    return False


def activate(tag, sha):
    current = CONFIG.read_text()
    updated = candidate(current, sha)
    older = image(PREVIOUS.read_text()) if PREVIOUS.exists() else ''
    write(PREVIOUS, current)
    write(PENDING, sha)
    try:
        write(CONFIG, updated)
        start()
        if not healthy(sha):
            raise RuntimeError('Public readiness check failed')
        write(LIVE, f'{tag} {sha}\n')
        PENDING.unlink()
    except BaseException:
        rollback()
        raise
    print('Deployed', tag, sha)
    # Retain the running release and its immediate predecessor, never prune shared Docker data.
    if re.fullmatch('[0-9a-f]{40}', older) and older not in (sha, image(current)):
        run('docker', 'image', 'rm', IMAGE + ':' + older)
        shutil.rmtree('release-' + older, ignore_errors=True)


def main():
    os.umask(0o077)
    lock = Path('.deploy.lock').open('a')
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return
    if PENDING.exists() or sys.argv[1:] == ['rollback']:
        rollback()
        return
    if PAUSE.exists():
        return
    release = latest()
    if not release:
        return
    tag, sha = release
    if LIVE.exists():
        deployed, commit = LIVE.read_text().split()
        if version(tag) <= version(deployed) or sha == commit:
            return
    if not re.fullmatch('[a-f0-9]{40}', sha) or not approved(tag, sha):
        return
    print('Staging', tag, sha, flush=True)
    stage(sha)
    if not PAUSE.exists() and latest() == release and approved(tag, sha):
        activate(tag, sha)


if __name__ == '__main__':
    main()
