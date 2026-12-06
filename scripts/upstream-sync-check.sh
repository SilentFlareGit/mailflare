#!/usr/bin/env bash
# Checks a merge of upstream into this fork before it is deployed (used by
# .github/workflows/upstream-sync.yml; runnable locally after `npm ci`).
#
#   scripts/upstream-sync-check.sh <upstream-ref>
#
# Upstream does not always pass its own lint, type check or tests, and holding back
# every update until it does would defeat following it. So the merged tree must
# build, and must not add a lint error, type error or failing test that upstream at
# <upstream-ref> does not already have. Line numbers are ignored when comparing, so
# moved code is not a new problem; a test that fails only in the merged tree is run
# again once before it counts, to ride out timing-sensitive tests.
set -euo pipefail

upstream_ref="${1:?usage: upstream-sync-check.sh <upstream-ref>}"
root="$(git rev-parse --show-toplevel)"
work="$(mktemp -d)"
trap 'git -C "${root}" worktree remove --force "${work}/upstream" >/dev/null 2>&1 || true; rm -rf "${work}"' EXIT

collect() {
	local dir="$1" out="$2"
	mkdir -p "${out}"
	(
		cd "${dir}"
		npm run db:bundle >/dev/null
		{ npm run lint 2>&1 || true; } | grep -E " error " | sed -E 's/:[0-9]+:[0-9]+:/:/' | sort -u > "${out}/lint.txt" || true
		{ npx tsc --noEmit 2>&1 || true; } | grep "error TS" | sed -E 's/\([0-9]+,[0-9]+\)//' | sort -u > "${out}/tsc.txt" || true
		{ node --test --test-reporter=tap tests/*.test.mjs 2>&1 || true; } | grep -E "^ *not ok " | sed -E 's/^ *not ok [0-9]+ - //; s/ # .*$//' | sort -u > "${out}/tests.txt" || true
	)
}

echo "::group::Checks on upstream ${upstream_ref}"
git -C "${root}" worktree add --detach "${work}/upstream" "${upstream_ref}" >/dev/null
ln -s "${root}/node_modules" "${work}/upstream/node_modules"
collect "${work}/upstream" "${work}/before"
echo "upstream: $(wc -l < "${work}/before/lint.txt") lint errors, $(wc -l < "${work}/before/tsc.txt") type errors, $(wc -l < "${work}/before/tests.txt") failing tests"
echo "::endgroup::"

echo "::group::Checks on the merged tree"
collect "${root}" "${work}/after"
echo "merged: $(wc -l < "${work}/after/lint.txt") lint errors, $(wc -l < "${work}/after/tsc.txt") type errors, $(wc -l < "${work}/after/tests.txt") failing tests"
echo "::endgroup::"

new_tests="$(comm -13 "${work}/before/tests.txt" "${work}/after/tests.txt")"
if [ -n "${new_tests}" ]; then
	echo "Tests failing only after the merge; running the suite once more:"
	echo "${new_tests}" | sed 's/^/  /'
	collect "${root}" "${work}/again"
	new_tests="$(comm -12 <(echo "${new_tests}") "${work}/again/tests.txt")"
fi

failed=0
report() {
	local label="$1" items="$2"
	if [ -n "${items}" ]; then
		echo "::error::The merge adds ${label}:"
		echo "${items}" | sed 's/^/  /'
		failed=1
	fi
}
report "lint errors" "$(comm -13 "${work}/before/lint.txt" "${work}/after/lint.txt")"
report "type errors" "$(comm -13 "${work}/before/tsc.txt" "${work}/after/tsc.txt")"
report "failing tests" "${new_tests}"

echo "::group::Build"
(cd "${root}" && npm run build)
echo "::endgroup::"

if [ "${failed}" -ne 0 ]; then
	exit 1
fi
echo "The merged tree builds and adds no lint, type or test failures."
