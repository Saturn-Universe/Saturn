"""Select the smallest safe suite for the checked-out merge result."""
import json
import os
import re
import subprocess


DOC = re.compile(r'(?:docs/.+|README(?:\.en)?|CONTRIBUTING|SECURITY)\.md')
TUI = re.compile(
    r'apps/cli/src/(?:choice-menu|composer|markdown|renderer|terminal-(?:input|keys|selection|text)|'
    r'theme-(?:library|session)|tui(?:-provider-wizard|-reflow|-theme)?)(?:\.test)?\.ts'
)


def classify(paths):
    scope = 'docs'
    for path in paths:
        if DOC.fullmatch(path):
            continue
        if TUI.fullmatch(path) or path in {
            'apps/cli/src/__snapshots__/tui.test.ts.snap', 'theme.example.toml',
        }:
            scope = 'tui'
        else:
            return 'full'
    return scope if paths else 'full'


def output(*args):
    return subprocess.check_output(args, timeout=30, text=True).strip()


def verified_merge(base):
    # Only reuse a successful PR for the same parents and an identical, clean merge tree.
    parents = output('git', 'show', '-s', '--format=%P', 'HEAD').split()
    if len(parents) != 2 or parents[0] != base:
        return False
    head = parents[1]
    if output('git', 'merge-tree', '--write-tree', base, head) != output('git', 'rev-parse', 'HEAD^{tree}'):
        return False
    endpoint = (f"repos/{os.environ['GITHUB_REPOSITORY']}/actions/workflows/verify.yml/runs"
                f"?event=pull_request&status=success&head_sha={head}&per_page=10")
    for run in json.loads(output('gh', 'api', endpoint))['workflow_runs']:
        for pr in run['pull_requests']:
            if pr['base']['ref'] == 'main' and pr['base']['sha'] == base and pr['head']['sha'] == head:
                print(f"Already verified by {run['html_url']}")
                return True
    return False


def plan(event, base):
    if event not in ('pull_request', 'push') or not base:
        return 'full'
    if event == 'push' and verified_merge(base):
        return 'verified'
    # Include both sides of renames. PR checkout is the merge commit, not the fork head.
    files = subprocess.check_output(['git', 'diff', '--no-renames', '--name-only', '-z', base, 'HEAD'])
    return classify(files.decode().rstrip('\0').split('\0'))


if __name__ == '__main__':
    try:
        scope = plan(os.environ['GITHUB_EVENT_NAME'], os.environ.get('BASE_SHA'))
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError) as error:
        print(f'Cannot confirm change scope ({error}). Running all checks.')
        scope = 'full'
    print(f'Verification scope: {scope}')
    with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf-8') as stream:
        print(f'scope={scope}', file=stream)
