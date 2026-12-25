import { expect, test } from "bun:test";
import { mayLosePipedData } from "../t3-pipe-loss";

// Each of these gave a wrong result in omp 19.8.14's embedded bash on macOS (test/shell-pipe-shapes.ts).
const LOSES = [
	"git show A:f | diff - <(git show A:f)",
	"cat big | cmp - <(/bin/cat big); echo $?",
	"sort a | comm -3 - <(/usr/bin/sort b) | wc -l",
	"cat big \\\n  | paste - <(gzip -dc c.gz)",
	"git show A:f | # compare the two versions\n  diff - <(git show A:f)",
	'echo "$(cat big | cmp - <(/bin/cat big))"',
	"cat big | diff - <(git grep '</dev/null')",
	'cat l | \\\n  while read -r x; do prog "$x" & done',
	'cat l |\n  while read -r x; do prog "$x" & done',
	"cat big | { read -r first; cmp - <(/bin/cat big); }",
	"cat big | (cd d && cmp - <(/bin/cat big))",
	"cat big | tee >(md5sum >sum) | wc -c",
	"tee >(wc -c >n) <big | wc -c",
	"{ tee >(wc -c >n) <big; } | wc -c",
	"tee >(wc -c >n) <big >/dev/null &",
	'cat l | while read -r x; do prog "$x" & done; wait',
	'cat l | while read -r x; do if [ -n "$x" ]; then prog "$x" & fi; echo $x; done | wc -l',
	"cat big | { prog & cat; }",
	"cat l | while read -r x; do\n  case $x in\n    a) prog a & ;;\n  esac\ndone",
	"cat <<'EOF' | diff - <(git show A:f)\nit's one\nEOF",
];

const KEEPS = [
	"git show A:f | diff - <(git show A:f </dev/null)",
	'cat l | while read -r x; do prog "$x" </dev/null & done; wait',
	'cat l | while read -r x; do prog "$x"; done',
	'for x in a b; do prog "$x" | cat & done; wait',
	'while read -r x; do prog "$x" & done < l; wait',
	"cat l | xargs prog & wait",
	"cat l | while read -r x; do prog >out 2>&1; done && echo ok",
	'cat l | while read -r n; do echo "$((n & 1))"; done',
	'cat l | while read -r n; do ((n & 1)) && echo odd; done',
	'echo "$(echo ok) | diff - <(b)"',
	"echo if while do | cat; prog & wait",
	"case $x in a) b | c ;; *) d & ;; esac; diff <(c) <(d)",
	"cat l | wc -l; server >log 2>&1 &",
	"diff <(git show A:f) <(git show B:f)",
	"paste <(cut -f1 a) <(cut -f2 b) | head",
	"comm -3 <(sort a) <(sort b)",
	"diff <(git show A:f | tr a b) <(sort b | uniq)",
	"tee >(wc -c >n) <big >/dev/null",
	"a | b && diff <(c) <(d)",
	"a | b; diff <(c) <(d)",
	"a || diff <(c) <(d)",
	"make 2>&1 | tail; diff <(c) <(d) &>out",
	"echo 'a | diff - <(b)'",
	'echo "a | diff - <(b)"',
	"# a | diff - <(b)\ndiff <(c) <(d)",
	"cat >x.sh <<EOF\na | diff - <(b)\nEOF\ndiff <(c) <(d)",
	"cat big | cmp - other",
	"while read -r l; do echo $l; done < <(sort a)",
	"awk '{ print $1 | \"sort\" }' f; wc -c <(cat f)",
];

test.each(LOSES)("noticed: %s", command => expect(mayLosePipedData(command)).toBe(true));
test.each(KEEPS)("quiet: %s", command => expect(mayLosePipedData(command)).toBe(false));
