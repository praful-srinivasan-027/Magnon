#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
profile=$(mktemp -d)
mkdir "$profile/test-project"
code_bin=${CODE_BIN:-"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"}
"$code_bin" --user-data-dir="$profile/data" --extensions-dir="$profile/extensions" --disable-extensions --disable-workspace-trust --skip-welcome --skip-release-notes --extensionDevelopmentPath="$PWD" --extensionTestsPath="$PWD/checks/extensionHost.cjs" "$profile/test-project"
attempt=0
while [ ! -f "$profile/test-project/recovery-passed" ]; do
    attempt=$((attempt+1))
    if [ "$attempt" -gt 60 ]; then echo "VS Code test timed out. Inspect $profile/data/logs."; exit 1; fi
    sleep 1
done
echo "PASS: isolated VS Code host activation, sidebar commands and project recovery."
