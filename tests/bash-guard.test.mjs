// guards for bash writes to source files: extensions/xiegent-guard/reads/bash-guard.ts
// Runs the real exported functions (node's built-in TS type stripping).
//
// The corpus differential test lives in tests/bash-guard-diff.test.mjs: it
// compares the guard against a FROZEN oracle
// (tests/fixtures/bash-guard-7c5a3dd.ts, the pre-refactor implementation
// saved verbatim from commit 7c5a3dd). This file keeps the legacy floor
// pinning test below. The fixture must not be updated to newer code: a moving
// ref (e.g. `git show main:...`) would compare the guard against itself
// and silently stop testing the floor.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
	__legacyRawViolationForTest,
	bashWriteViolation,
	GUARDED_EXT,
} from "../extensions/xiegent-guard/reads/bash-guard.ts";
import { bashWriteViolation as baselineViolation } from "./fixtures/bash-guard-7c5a3dd.ts";

const REASON_PREFIX = "Do not modify source files through bash (";

/** [command, expectedFirstPath | null] — null means "no violation". */
const CASES = [
	// --- (a) sed -i in any form + guarded target ---
	["sed -i '' 's/a/b/' lib/x.dart", "lib/x.dart"],
	["sed -i.bak 's/a/b/' lib/x.dart", "lib/x.dart"],
	["sed --in-place 's/a/b/' lib/x.dart", "lib/x.dart"],
	["sed -i '' 's/a/b/' pubspec.yaml", "pubspec.yaml"],
	["sed -n '1,5p' lib/x.dart", null],
	["sed 's/a/b/' lib/x.arb", null],
	["sed -i 's/a/b/' /tmp/x.dart", null],
	["sed -i 's/a/b/' docs/x.md", null],

	// --- (b) perl -i / -pi / -pie + guarded target ---
	["perl -pi -e 's/a/b/' lib/x.arb", "lib/x.arb"],
	["perl -i -e 's/a/b/' lib/x.dart", "lib/x.dart"],
	["perl -pie 's/a/b/' lib/x.dart", "lib/x.dart"],
	["perl -ne 'print' lib/x.arb", null],
	["perl -pi -e 's/a/b/' /tmp/x.arb", null],

	// --- (c) > / >> redirect to a guarded target ---
	["echo 'x' > lib/a.dart", "lib/a.dart"],
	["echo 'x' >> pubspec.yaml", "pubspec.yaml"],
	["echo 'x' > lib/a.ts", "lib/a.ts"],
	["echo 'x' > /tmp/a.dart", null],
	["echo 'x' 2>/dev/null", null],
	["echo 'x' >&2", null],
	["echo 'x' &> /dev/null", null],
	["echo 'x' > lib/a.md", null],

	// --- (c2) numeric-fd redirects: only fd exactly 2 to /dev/null is exempt ---
	["echo 'x' 20> lib/a.ts", "lib/a.ts"],
	["echo 'x' 21> lib/a.ts", "lib/a.ts"],
	["echo 'x' 20>> lib/a.ts", "lib/a.ts"],
	["echo 'x' 3> lib/a.ts", "lib/a.ts"],
	["echo 'x' 1> lib/a.ts", "lib/a.ts"],
	["echo 'x' 2> lib/a.ts", "lib/a.ts"],
	["echo 'x' 2>> lib/a.ts", "lib/a.ts"],
	["echo 'x' 2>| lib/a.ts", "lib/a.ts"],
	["echo 'x' &> lib/a.ts", "lib/a.ts"],
	["echo 'x' &>> lib/a.ts", "lib/a.ts"],
	["echo 'x' 2>>/dev/null", null],
	["echo 'x' 20>/dev/null", null],
	["echo 'x' 2>&1", null],
	["echo 'x' 1>&2", null],
	["echo 'x' 2> /tmp/err.ts", null],

	// --- (d) tee [-a] guarded target ---
	["tee lib/a.dart", "lib/a.dart"],
	["tee -a lib/a.dart", "lib/a.dart"],
	["cat lib/a.dart | tee /tmp/out.txt", null],
	["tee /tmp/a.dart", null],

	// --- (e) inline code with a guarded path AND a write call ---
	["python3 -c \"open('lib/a.dart','w').write('x')\"", "lib/a.dart"],
	["python3 - <<'PY'\nopen('lib/a.dart','w').write('x')\nPY", "lib/a.dart"],
	["python3 -c \"print(open('lib/a.dart').read())\"", null],
	["node -e \"require('fs').writeFileSync('lib/a.ts','x')\"", "lib/a.ts"],
	["node --eval \"fs.writeFile('lib/a.ts','x',()=>{})\"", "lib/a.ts"],
	["node -e \"console.log('lib/a.ts')\"", null],
	["ruby -e \"File.write('lib/a.ts','x')\"", "lib/a.ts"],
	["bun -e \"await Bun.write('lib/a.ts','x')\"", "lib/a.ts"],
	// a write-mode open() after a read-mode one must still be seen
	["python3 -c \"open('lib/a.ts','r'); open('lib/b.ts','w')\"", "lib/a.ts"],

	// --- (e2) a path containing `=` inside inline code is judged whole, as
	// the baseline judged it: splitting `lib/k=build/a.ts` on `=` would leave the
	// excluded fragment `build/a.ts` and let the write through (reviewer
	// regression, 18 of 11,430 generated commands) ---
	["python3 -c \"open('lib/k=build/a.ts','w')\"", "lib/k=build/a.ts"],
	["node -e \"require('fs').writeFileSync('lib/k=build/a.ts','x')\"", "lib/k=build/a.ts"],
	["ruby -e \"File.write('lib/k=build/a.ts','x')\"", "lib/k=build/a.ts"],
	["python3 -c \"open('lib/a=b.ts','w')\"", "lib/a=b.ts"],
	["node -e \"fs.writeFileSync('src/x=dist/y.dart','x')\"", "src/x=dist/y.dart"],
	["ruby -e \"File.write('a=lib/a.ts','x')\"", "a=lib/a.ts"],
	// the same writes re-parsed through a shell (the legacy floor's ground)
	["eval \"python3 -c \\\"open('lib/k=build/a.ts','w')\\\"\"", "lib/k=build/a.ts"],
	["bash -c \"node -e \\\"fs.writeFileSync('lib/k=build/a.ts','x')\\\"\"", "lib/k=build/a.ts"],

	// --- (f) cp/mv/install/rsync whose last path argument is guarded ---
	["cp /tmp/x.dart lib/x.dart", "lib/x.dart"],
	["cp lib/x.dart /tmp/x.dart", null],
	["mv a.txt b.txt", null],
	["mv /tmp/x.dart lib/x.dart", "lib/x.dart"],
	// A recursive copy into a source directory writes names only the
	// copied tree knows: fails closed (see f6 recursive-copy cases).
	["rsync -a /tmp/ lib/", "rsync write target cannot be checked"],

	// --- (f2) writer table: dd/truncate/touch/shred operands ---
	["dd if=/dev/zero of=lib/x.ts bs=1 count=1", "lib/x.ts"],
	["dd if=/dev/zero bs=1 count=1", null],
	["dd if=/dev/zero of=/tmp/x.ts", null],
	["truncate -s 0 lib/x.ts", "lib/x.ts"],
	["truncate -s0 lib/x.ts", "lib/x.ts"],
	["touch lib/x.ts", "lib/x.ts"],
	["touch /tmp/x.ts", null],
	["shred -u lib/x.ts", "lib/x.ts"],
	["mkdir -p lib/x.ts", "lib/x.ts"],
	["mkdir -p lib/newdir", null],
	// deletion/metadata are not source writes in the baseline: stays allowed
	["rm lib/x.ts", null],
	["chmod 644 lib/x.ts", null],

	// --- (f3) writer table: cp/mv/install/ln destinations ---
	["cp -t lib /tmp/x.ts", "lib/x.ts"],
	["cp -tlib /tmp/x.ts", "lib/x.ts"],
	["cp --target-directory=lib /tmp/x.ts", "lib/x.ts"],
	["cp --target-directory lib /tmp/x.ts", "lib/x.ts"],
	["mv -t lib /tmp/a.ts", "lib/a.ts"],
	["install -t lib /tmp/a.ts", "lib/a.ts"],
	["ln -t lib /tmp/x.ts", "lib/x.ts"],
	["cp /tmp/x.ts lib", "lib/x.ts"],
	["cp /tmp/x.ts lib/", "lib/x.ts"],
	["cp -T /tmp/x.ts lib/x.ts", "lib/x.ts"],
	["cp -T /tmp/x.ts /tmp/x.ts", null],
	["cp lib/a.ts /tmp/", null],
	["mv lib/a.ts /tmp/a.ts", "lib/a.ts"],
	["mv lib/a.ts lib/b.ts", "lib/b.ts"],
	["ln -sf /tmp/x lib/x.ts", "lib/x.ts"],
	["ln /tmp/x.ts", "./x.ts"],
	["ln -s /tmp/x /tmp/x.ts", null],
	["install -m 644 /tmp/a.ts lib/", "lib/a.ts"],

	// --- (f4) writer table: patch/tar/unzip/zip ---
	["patch lib/a.ts < /tmp/fix.patch", "lib/a.ts"],
	["patch -o lib/out.ts lib/a.ts", "lib/out.ts"],
	["patch --output=lib/out.ts -p1", "lib/out.ts"],
	["patch -o /tmp/out.ts lib/a.ts", null],
	["patch -d lib a.ts < /tmp/fix.patch", "lib/a.ts"],
	["patch -p1 < /tmp/fix.patch", "patch target cannot be checked"],
	["patch --dry-run -p1 < x", null],
	["patch -C -p1 < x", null],
	["patch --check lib/a.ts", null],
	["tar -xf /tmp/s.tar lib/a.ts", "lib/a.ts"],
	["tar xf /tmp/s.tar lib/a.ts", "lib/a.ts"],
	["tar xzf /tmp/s.tar.gz lib/a.ts", "lib/a.ts"],
	["tar --extract --file=/tmp/s.tar lib/a.ts", "lib/a.ts"],
	["tar -C lib -xf /tmp/s.tar a.ts", "lib/a.ts"],
	["tar -xf /tmp/s.tar", "tar target cannot be checked"],
	["tar -tf /tmp/s.tar", null],
	["tar -xOf a.tar x", null],
	["tar --extract --to-stdout -f /tmp/s.tar lib/a.ts", null],
	["tar -df /tmp/s.tar lib/a.ts", null],
	["unzip -o /tmp/s.zip lib/a.ts", "lib/a.ts"],
	["unzip -d lib /tmp/s.zip a.ts", "lib/a.ts"],
	["unzip -dlib /tmp/s.zip a.ts", "lib/a.ts"],
	["unzip -o /tmp/s.zip", "unzip target cannot be checked"],
	["unzip -l /tmp/s.zip", null],
	["unzip -p /tmp/s.zip lib/a.ts", null],
	["unzip -t /tmp/s.zip", null],
	["unzip -o /tmp/s.zip docs/x.md", null],
	// Info-ZIP accepts options after the zipfile: `-d` is read anywhere,
	// the member list is still checked as DIR/member, and no member list
	// fails closed unless the extract directory is scratch.
	["unzip a.zip -d lib", "unzip target cannot be checked"],
	["unzip -o a.zip -d lib", "unzip target cannot be checked"],
	["unzip a.zip -dlib", "unzip target cannot be checked"],
	["unzip a.zip -x x.ts -d lib", "unzip target cannot be checked"],
	["unzip a.zip x.ts -d lib", "lib/x.ts"],
	["unzip a.zip -d /tmp/x", null],
	["unzip -d /tmp/x a.zip", null],
	["unzip a.zip -d dist", null],
	["unzip a.zip docs/x.md -d lib", null],
	["zip lib/a.ts src.txt", "lib/a.ts"],
	["zip /tmp/a.zip lib/a.ts", null],

	// --- (f5) writer table: awk redirections and in-place mode ---
	["awk 'BEGIN { print \"x\" > \"lib/x.ts\" }'", "lib/x.ts"],
	["awk '{printf \"%s\", $0 >> \"lib/x.ts\"}' f", "lib/x.ts"],
	["awk '{print ($1 > 3) > \"lib/x.ts\"}' f", "lib/x.ts"],
	["awk '{print $1}' f", null],
	["awk '$1 > 3 {print}' f", null],
	["awk '{print ($1 > 3)}' f", null],
	["awk '{print $1 > out}' f", "awk write target cannot be checked"],
	["awk '{print | \"sort\"}' f", "awk write target cannot be checked"],
	["gawk '{print $0 |& \"cmd\"}' f", "gawk write target cannot be checked"],
	["awk 'BEGIN{system(\"touch x\")}'", "awk write target cannot be checked"],
	["gawk -i inplace '{print}' lib/a.ts", "lib/a.ts"],
	["gawk --include=inplace '{print}' lib/a.ts", "lib/a.ts"],
	["awk '{print > \"/tmp/x.ts\"}'", null],
	["awk -F, '{print $2}' lib/a.ts", null],
	// Programs supplied via -e/--source are collected (all of them) and
	// judged like a positional program; a program file cannot be checked.
	["gawk -e 'BEGIN { print 1 > \"lib/x.ts\" }'", "lib/x.ts"],
	["gawk -e '{print}' -e 'BEGIN { print 1 > \"lib/x.ts\" }'", "lib/x.ts"],
	["gawk --source='BEGIN { print 1 > \"lib/x.ts\" }'", "lib/x.ts"],
	["gawk --source 'BEGIN { print 1 > \"lib/x.ts\" }'", "lib/x.ts"],
	["awk -e '{print $1}' f", null],
	["gawk --source '{print $1}' f", null],
	["mawk -f prog.awk f", "mawk write target cannot be checked"],

	// --- (f6) writer table: output options and miscellaneous tools ---
	["sort -o lib/a.ts f", "lib/a.ts"],
	["sort -olib/a.ts f", "lib/a.ts"],
	["sort --output=lib/a.ts f", "lib/a.ts"],
	["sort -o /tmp/out f", null],
	["uniq in.txt lib/a.ts", "lib/a.ts"],
	["uniq lib/a.ts", null],
	["split -b 1k data.bin lib/a.ts", "lib/a.ts"],
	["split -b 1k data.bin /tmp/chunk", null],
	["split --additional-suffix=.ts data.bin", "xaa.ts"],
	["split -d --additional-suffix=.ts in lib/x", "lib/x00.ts"],
	["split -a 3 --additional-suffix=.ts in lib/x", "lib/xaaa.ts"],
	["split --numeric-suffixes --additional-suffix=.ts f lib/new", "lib/new00.ts"],
	["split --hex-suffixes --additional-suffix=.ts f lib/new", "lib/new00.ts"],
	["split --numeric-suffixes=5 --additional-suffix=.ts f lib/new", "lib/new00.ts"],
	["split --numeric-suffixes -l 10 f /tmp/p", null],
	["csplit -f lib/a.ts data.txt /x/", "lib/a.ts"],
	["csplit -f lib/x -b '%02d.ts' in /SEP/", "lib/x0.ts"],
	["csplit --prefix=lib/x --suffix-format=%d.ts in /SEP/", "lib/x0.ts"],
	["csplit -f lib/x in /SEP/", null],
	["csplit -f /tmp/x -b '%02d.ts' in /SEP/", null],
	["sed -n 'w lib/a.ts' f", "lib/a.ts"],
	["sed 's/a/b/w lib/a.ts' f", "lib/a.ts"],
	["sed 's/a/b/' lib/a.ts", null],
	// sed blocks: commands are tokenised across { } ; and newlines, and
	// across several -e parts; s/y bodies are never read as commands.
	["sed -n '1{w lib/x.ts\n}' f", "lib/x.ts"],
	["sed '/a/{s/x/y/w lib/x.ts\n}' f", "lib/x.ts"],
	["sed -e '1{' -e 'w lib/x.ts' -e '}' f", "lib/x.ts"],
	["sed -n '{s/a/b/;w lib/x.ts}' f", "lib/x.ts"],
	["sed -n '1{W lib/x.ts\n}' f", "lib/x.ts"],
	["sed 's|a|b|w lib/x.ts' f", "lib/x.ts"],
	["sed -n '1{w /tmp/x.ts\n}' f", null],
	["sed 'y/w/x/' lib/a.ts", null],
	["sed 's/{w lib/x.ts}/b/' f", null],
	["sponge lib/a.ts", "lib/a.ts"],
	["xxd -r in.hex lib/a.ts", "lib/a.ts"],
	["xxd lib/a.ts", null],
	["curl -o lib/a.ts https://example.invalid/x", "lib/a.ts"],
	["curl --output lib/a.ts https://example.invalid/x", "lib/a.ts"],
	["curl -so lib/a.ts https://example.invalid/x", "lib/a.ts"],
	["curl -o /tmp/a.ts https://example.invalid/x", null],
	["wget -O lib/a.ts https://example.invalid/x", "lib/a.ts"],
	["wget -Olib/a.ts https://example.invalid/x", "lib/a.ts"],
	["openssl enc -aes-256-cbc -in in.bin -out lib/a.ts", "lib/a.ts"],
	["gzip lib/a.ts", "lib/a.ts"],
	["gunzip lib/a.ts.gz", "lib/a.ts"],
	["gzip -c f > /tmp/f.gz", null],
	["gzip -t lib/a.ts.gz", null],
	["xz -l lib/a.ts.xz", null],
	["bzip2 docs/x.md", null],
	["rsync -a /tmp/x.ts lib/", "lib/x.ts"],
	["rsync --remove-source-files lib/a.ts /tmp/", "lib/a.ts"],
	["rsync -n -a /tmp/x.ts lib/", null],
	// The frozen baseline's last-argument scan ignores `--dry-run`, so a
	// literal guarded destination stays blocked (never block less).
	["rsync --dry-run /tmp/x.ts lib/a.ts", "lib/a.ts"],
	// Recursive copies (cp -r/-R/-a, rsync -r/-a) write whatever names the
	// copied tree holds, so a destination inside the working tree fails
	// closed; scratch/output directories and paths outside it stay allowed.
	["cp -r /tmp/foo lib", "cp write target cannot be checked"],
	["cp -r foo lib/sub", "cp write target cannot be checked"],
	["cp -R foo ./lib", "cp write target cannot be checked"],
	["cp --recursive foo extensions", "cp write target cannot be checked"],
	["cp -a foo src", "cp write target cannot be checked"],
	["cp -rt lib foo", "cp write target cannot be checked"],
	["cp -r foo docs/assets", "cp write target cannot be checked"],
	["rsync -r /tmp/foo lib", "rsync write target cannot be checked"],
	["cp -r lib /tmp/backup", null],
	["rsync -av lib/ /tmp/backup/", null],
	["cp -r node_modules/x /tmp/", null],
	["cp -r foo ../backup", null],
	["cp -r assets dist/", null],
	["cp -r lib ./build/pkg", null],
	["rsync -a lib/ user@host:/srv/", null],
	["cp foo lib", null],

	// --- (f7) run-time write targets: xargs and find -exec ---
	["echo lib/a.ts | xargs tee", "write target decided at run time cannot be checked"],
	["ls | xargs cp -t lib", "write target decided at run time cannot be checked"],
	["xargs -I{} cp x {}", "write target decided at run time cannot be checked"],
	["xargs -I% cp /tmp/x %", "write target decided at run time cannot be checked"],
	["xargs -I{} mv {} /tmp/", "write target decided at run time cannot be checked"],
	["xargs sed -i 's/a/b/'", "write target decided at run time cannot be checked"],
	["xargs -I{} cp {} /tmp/", null],
	["git ls-files | xargs grep foo", null],
	["find . -name '*.ts' | xargs wc -l", null],
	["xargs -I{} cat {}", null],
	["ls | xargs rm", null],
	["find . -exec cp x {} \\;", "write target decided at run time cannot be checked"],
	["find . -exec sed -i 's/a/b/' {} \\;", "write target decided at run time cannot be checked"],
	["find . -exec cp {} /tmp/ \\;", null],

	// --- chained segments ---
	["cd lib && sed -i '' 's/a/b/' x.dart", "x.dart"],
	["cd lib && cat x.dart", null],
	["true || echo x > lib/a.dart", "lib/a.dart"],
	["echo x ; echo y > lib/a.dart", "lib/a.dart"],
	["echo x\necho y > lib/a.dart", "lib/a.dart"],

	// --- excluded paths ---
	["echo x > .dart_tool/x.dart", null],
	["echo x > build/x.dart", null],
	["sed -i '' 's/a/b/' build/x.dart", null],
	["echo x > $TMPDIR/a.dart", null],
	["echo x > /private/tmp/a.dart", null],
	["echo x > /var/folders/ab/cd/T/a.dart", null],

	// --- allowlisted command prefixes (never violations) ---
	["dart format lib/a.dart", null],
	["dart fix --apply lib/a.dart", null],
	["dart run build_runner build", null],
	["FOO=1 flutter gen-l10n", null],
	["flutter pub get", null],
	["git add lib/a.dart", null],
	["npm run build", null],
	["npx tsc", null],
	["pnpm install", null],
	["yarn build", null],
	["pod install", null],
	["gradle build", null],
	["./gradlew build", null],
	["xcodebuild -project Foo.xcodeproj build", null],

	// --- allowlisted/generator commands are still judged on their own redirects ---
	['(git status > "lib/a.ts")', "lib/a.ts"],
	['(npm --version > "lib/a.ts")', "lib/a.ts"],
	["(git status) > lib/a.ts", "lib/a.ts"],
	["git status > lib/a.ts", "lib/a.ts"],
	["npm --version > lib/a.ts", "lib/a.ts"],
	["flutter test > lib/a.ts", "lib/a.ts"],
	["FOO=1 git status > lib/a.ts", "lib/a.ts"],
	["git status 2>/dev/null > lib/a.ts", "lib/a.ts"],
	["git status > lib/a.ts 2>/dev/null", "lib/a.ts"],
	["echo $(git status > lib/a.ts)", "lib/a.ts"],
	["git log | tee lib/a.ts", "lib/a.ts"],
	["dart format lib/a.dart > lib/a.ts", "lib/a.ts"],
	["dart run build_runner build > lib/a.ts", "lib/a.ts"],
	["git status > /tmp/a.ts", null],
	["git status 2>/dev/null", null],

	// --- the effective command is judged, not only the first word ---
	["sudo sed -i 's/a/b/' lib/x.dart", "lib/x.dart"],
	["sudo -u root sed -i 's/a/b/' lib/x.dart", "lib/x.dart"],
	["env FOO=1 sed -i 's/a/b/' lib/x.dart", "lib/x.dart"],
	["command sed -i 's/a/b/' lib/x.dart", "lib/x.dart"],
	["timeout 10 sed -i 's/a/b/' lib/x.dart", "lib/x.dart"],
	["nice -n 10 cp /tmp/x.dart lib/x.dart", "lib/x.dart"],
	["! sed -i 's/a/b/' lib/x.dart", "lib/x.dart"],
	["{ sed -i 's/a/b/' lib/x.dart; }", "lib/x.dart"],
	["if sed -i 's/a/b/' lib/x.dart; then true; fi", "lib/x.dart"],
	["time git status", null],
	["command -v git", null],
	["env FOO=1 flutter gen-l10n", null],
	["sudo git status", null],

	// --- reading commands without a redirect ---
	["cat lib/a.dart", null],
	["grep -n foo lib/a.dart", null],
	["rg foo lib/", null],
	["head -5 lib/a.dart", null],
	["tail -5 lib/a.dart", null],
	["wc -l lib/a.dart", null],
	["diff lib/a.dart lib/b.dart", null],

	// --- plain commands with no guarded target ---
	["echo hello", null],
	["ls lib/", null],
	["mkdir -p lib", null],

	// --- parseBash gaps the old lexer missed ---
	["echo $(echo x > lib/a.dart)", "lib/a.dart"],
	["true & sed -i '' 's/a/b/' lib/x.dart", "lib/x.dart"],
	["echo x |& tee lib/a.dart", "lib/a.dart"],
	["echo x > lib/a\\\"b.dart", "lib/a\"b.dart"],
	["cp /tmp/x.dart \\\nlib/x.dart", "lib/x.dart"],

	// --- shell re-interpretation: eval joins its arguments and re-parses them ---
	["eval echo x \\>lib/a.ts", "lib/a.ts"],
	["eval echo x \\>\\> lib/a.ts", "lib/a.ts"],
	["eval echo x \\> lib/a.ts", "lib/a.ts"],
	["eval 'echo x > lib/a.ts'", "lib/a.ts"],
	["eval \"echo x >> lib/a.ts\"", "lib/a.ts"],
	["eval 'tee lib/a.ts'", "lib/a.ts"],
	["eval \"sed -i 's/a/b/' lib/x.dart\"", "lib/x.dart"],
	["eval eval echo\\ x\\ \\>lib/a.ts", "lib/a.ts"],

	// --- shell re-interpretation: sh/bash/zsh/dash/ksh -c code ---
	["bash -c echo\\ x\\ \\>lib/a.ts", "lib/a.ts"],
	["bash -c echo\\ x\\ \\>\\>lib/a.ts", "lib/a.ts"],
	["bash -c 'echo x > lib/a.ts'", "lib/a.ts"],
	["bash -c 'echo x >> lib/a.ts'", "lib/a.ts"],
	["sh -c \"tee lib/a.ts\"", "lib/a.ts"],
	["bash -lc 'echo x > lib/a.ts'", "lib/a.ts"],
	["bash -ec 'cp /tmp/src.txt lib/a.ts'", "lib/a.ts"],
	["zsh -c 'echo x > lib/a.ts'", "lib/a.ts"],
	["dash -c 'echo x > lib/a.ts'", "lib/a.ts"],
	["ksh -c 'echo x > lib/a.ts'", "lib/a.ts"],
	["bash -c 'python3 -c \"open('lib/a.ts','w').write('x')\"'", "lib/a.ts"],
	["env bash -c 'echo x > lib/a.ts'", "lib/a.ts"],
	["sudo bash -c 'echo x > lib/a.ts'", "lib/a.ts"],
	["command bash -c 'echo x > lib/a.ts'", "lib/a.ts"],
	["exec bash -c 'echo x > lib/a.ts'", "lib/a.ts"],
	["nohup bash -c 'echo x > lib/a.ts'", "lib/a.ts"],
	["nice -n 5 bash -c 'echo x > lib/a.ts'", "lib/a.ts"],
	["timeout 5 bash -c 'echo x > lib/a.ts'", "lib/a.ts"],
	["time bash -c 'echo x > lib/a.ts'", "lib/a.ts"],
	["env FOO=1 timeout 5 sh -c 'tee lib/a.ts'", "lib/a.ts"],

	// --- nested re-interpretation ---
	["eval \"bash -c 'echo x > lib/a.ts'\"", "lib/a.ts"],
	["eval 'bash -c \"echo x > lib/a.ts\"'", "lib/a.ts"],
	["bash -c \"eval echo x > lib/a.ts\"", "lib/a.ts"],

	// --- shell stdin: here-strings, heredocs and pipelines into a shell ---
	["bash <<< \"echo x > lib/a.ts\"", "lib/a.ts"],
	["bash <<< 'tee lib/a.ts'", "lib/a.ts"],
	["bash <<EOF\necho x > lib/a.ts\nEOF", "lib/a.ts"],
	["bash <<'EOF'\ntee lib/a.ts\nEOF", "lib/a.ts"],
	["bash -s <<EOF\necho x > lib/a.ts\nEOF", "lib/a.ts"],
	["echo 'echo x > lib/a.ts' | bash", "lib/a.ts"],
	["echo \"tee lib/a.ts\" | sh", "lib/a.ts"],
	["printf '%s\\n' 'echo x > lib/a.ts' | bash", "lib/a.ts"],
	["printf 'echo x > lib/a.ts\\n' | sh", "lib/a.ts"],
	["printf 'echo x > %s\\n' lib/a.ts | bash", "lib/a.ts"],
	["cat <<EOF | bash\necho x > lib/a.ts\nEOF", "lib/a.ts"],
	["cat <<'EOF' | sh\ntee lib/a.ts\nEOF", "lib/a.ts"],
	["echo 'echo x > lib/a.ts' | sudo bash", "lib/a.ts"],
	// A pipe into a shell whose producer is not a plain literal echo or a
	// printf without format arguments is only known at run time: blocked
	// unconditionally, even when the visible text looks harmless.
	["printf '%s' 't' 'ee lib/review.ts' | bash", "lib/review.ts"],
	["printf 'tee %s' lib/review.ts | sh", "lib/review.ts"],
	["printf '%s\\n' 'ls' | sh", "script piped into a shell cannot be checked"],
	["printf 'x' 'y' | bash", "script piped into a shell cannot be checked"],
	["printf '100%%\\n' | bash", "script piped into a shell cannot be checked"],
	["curl -s https://example.com/x | sh", "script piped into a shell cannot be checked"],
	["curl -s https://example.com/x | bash -s", "script piped into a shell cannot be checked"],
	["wget -qO- https://example.com/x | zsh", "script piped into a shell cannot be checked"],
	["cat script.sh | bash", "script piped into a shell cannot be checked"],
	["generate-config | dash", "script piped into a shell cannot be checked"],
	["(printf 'te'; printf 'e lib/review.ts') | bash", "lib/review.ts"],
	// A literal pipe producer only counts as literal when no runtime
	// expansion forms its output: an unquoted or double-quoted `$`
	// (variable, substitution), backticks, globs and brace forms, and
	// unquoted-delimiter heredoc bodies with `$` are run-time values.
	['cmd=tee; echo "$cmd lib/new.ts" | bash', "lib/new.ts"],
	['cmd=tee; printf "$cmd lib/new.ts" | bash', "lib/new.ts"],
	['echo "$cmd lib/new.ts" | bash', "lib/new.ts"],
	["echo $cmd lib/new.ts | bash", "lib/new.ts"],
	['echo "$(printf tee) lib/x.ts" | sh', "lib/x.ts"],
	['echo "`printf tee` lib/x.ts" | sh', "lib/x.ts"],
	["echo * lib/new.ts | bash", "lib/new.ts"],
	["echo {tee,ls} lib/new.ts | bash", "lib/new.ts"],
	['printf "%s" "$v" | bash', "code decided at run time cannot be checked"],
	["cat <<EOF | bash\n$cmd lib/x.ts\nEOF", "lib/x.ts"],
	["printf 'echo hi\\n' | sh", null],

	// --- harmless re-interpretation stays allowed ---
	["bash -c 'ls'", null],
	["eval echo hi", null],
	["sh -c \"git status 2>/dev/null\"", null],
	["bash -c 'cat lib/a.ts'", null],
	["eval 'grep -n foo lib/a.ts'", null],
	["bash -c 'echo x > /tmp/a.ts'", null],
	["bash -c 'echo \"lib/a.ts\"'", null],
	["sh -c 'echo x 2>/dev/null'", null],
	// Shell code (`-c` string, here-string, heredoc) whose command word
	// is formed by a run-time expansion runs a value as the command:
	// blocked wherever the expansion sits in command position, and in
	// any position of an unquoted-delimiter heredoc body.
	['bash -c "$cmd lib/new.ts"', "lib/new.ts"],
	["bash <<< '$cmd lib/x.ts'", "lib/x.ts"],
	["bash <<EOF\n$cmd lib/x.ts\nEOF", "lib/x.ts"],
	["bash <<'EOF'\n$cmd lib/x.ts\nEOF", "lib/x.ts"],
	["bash <<EOF\ntee $file\nEOF", "code decided at run time cannot be checked"],
	["bash <<< 'ls'", null],
	["bash <<EOF\nls\nEOF", null],
	["echo 'ls' | bash", null],
	["printf 'ls\\n' | sh", null],
	["echo hi | grep h", null],
	["cat <<EOF | bash\nls\nEOF", null],
	["bash script.sh <<EOF\necho x > lib/a.ts\nEOF", null],

	// --- ANSI-C quoting: $'...' escapes are decoded wherever a word becomes
	// code again (-c, eval, here-string, producer output), while the decoded
	// text stays a literal word in the current command ---
	["bash -c $'echo x \\x3e lib/a.ts'", "lib/a.ts"],
	["bash -c $'echo x \\076 lib/a.ts'", "lib/a.ts"],
	["bash -c $'echo x \\76 lib/a.ts'", "lib/a.ts"],
	["bash -c $'echo x \\u003e lib/a.ts'", "lib/a.ts"],
	["bash -c $'echo x \\U0000003e lib/a.ts'", "lib/a.ts"],
	["sh -c $'tee\\x20lib/a.ts'", "lib/a.ts"],
	["sh -c $'tee\\tlib/a.ts'", "lib/a.ts"],
	["sh -c $'tee\\cIlib/a.ts'", "lib/a.ts"],
	["eval $'echo x \\x3e lib/a.ts'", "lib/a.ts"],
	["bash -c $'echo x \\x3e \"lib/a.ts\"'", "lib/a.ts"],
	["bash -c $'echo x \\x3e /work/lib/a.ts'", "/work/lib/a.ts"],
	["$'t\\x65e' lib/a.ts", "lib/a.ts"],
	["tee $'lib/a\\x2ets'", "lib/a.ts"],
	["bash <<< $'echo x \\x3e lib/a.ts'", "lib/a.ts"],
	["printf $'echo x \\x3e lib/a.ts' | bash", "lib/a.ts"],
	["echo -e 'echo x \\x3e lib/a.ts' | bash", "lib/a.ts"],
	["echo $(bash -c $'echo x \\x3e lib/a.ts')", "lib/a.ts"],
	["bash -c \"bash -c $'echo x \\x3e lib/a.ts'\"", "lib/a.ts"],
	["eval \"bash -c $'echo x \\x3e lib/a.ts'\"", "lib/a.ts"],
	["echo $'x\\x3e lib/a.ts'", null],
	["printf 'x\\x3ey'", null],
	["printf $'x\\x3ey'", null],
	["bash -c $'cat lib/a.ts'", null],
	["echo x $'\\x3e' lib/a.ts", null],

	// --- source/. and shells whose script is a process substitution or a
	// runtime fd: the code is only known at run time, so it is blocked
	// unconditionally instead of simulating the producer ---
	["source <(printf 'tee lib/a.ts')", "lib/a.ts"],
	[". <(echo 'echo x > lib/a.ts')", "lib/a.ts"],
	["bash <(printf 'echo x > lib/a.ts')", "lib/a.ts"],
	["sh <(echo 'tee lib/a.ts')", "lib/a.ts"],
	["source <(printf \"%s\" 'echo x > lib/a.ts')", "lib/a.ts"],
	["source <(cat <<< 'tee lib/a.ts')", "lib/a.ts"],
	["source <(cat <<'EOF'\ntee lib/a.ts\nEOF\n)", "lib/a.ts"],
	["bash <(printf 'tee %s' lib/a.ts)", "lib/a.ts"],
	[". <(printf 'echo x > \"lib/a.ts\"')", "lib/a.ts"],
	["source <(echo tee /work/lib/a.ts)", "/work/lib/a.ts"],
	["command source <(printf 'tee lib/a.ts')", "lib/a.ts"],
	["bash -e <(printf 'tee lib/a.ts')", "lib/a.ts"],
	["bash < <(printf 'tee lib/a.ts')", "lib/a.ts"],
	["bash -c 'source <(printf \"tee lib/a.ts\")'", "lib/a.ts"],
	["source <(printf '%s' 't' 'ee lib/review.ts')", "lib/review.ts"],
	["bash <(printf '%s' 't' 'ee lib/review.ts')", "lib/review.ts"],
	["source <(printf 'te'; printf 'e lib/review.ts')", "lib/review.ts"],
	[". <(printf '%s' 't' 'ee lib/review.ts')", "lib/review.ts"],
	["zsh <(printf 'ls')", "script from process substitution cannot be checked"],
	["dash <(printf 'ls')", "script from process substitution cannot be checked"],
	["ksh <(printf 'ls')", "script from process substitution cannot be checked"],
	["bash -s < <(printf 'ls')", "script from process substitution cannot be checked"],
	["bash /dev/stdin", "/dev/stdin"],
	["bash /dev/fd/3", "/dev/fd/3"],
	["sh /dev/fd/0", "/dev/fd/0"],
	["source /dev/stdin", "/dev/stdin"],
	[". /dev/stdin", "/dev/stdin"],
	["source /proc/self/fd/3", "/proc/self/fd/3"],
	["zsh /proc/self/fd/3", "/proc/self/fd/3"],
	["bash -s < /dev/fd/3", "/dev/fd/3"],
	["bash /dev/fd/$fd", "/dev/fd/$fd"],
	["source /proc/self/fd/$fd", "/proc/self/fd/$fd"],
	["source ./env.sh", null],
	[". ./env.sh", null],
	["source <(printf 'ls')", "script from process substitution cannot be checked"],
	["bash <(printf 'cat lib/a.ts')", "lib/a.ts"],
	["cat <(printf 'tee lib/a.ts')", null],
	["source <(generate-config)", "script from process substitution cannot be checked"],
	// Process substitution as a read argument of a non-shell command
	// stays allowed, including a body with its own `;` list.
	["cat <(git log)", null],
	["cat <(printf 'te'; printf 'e lib/review.ts')", null],
	["diff <(sort a) <(sort b)", null],
	["grep -r foo .", null],

	// --- find exec primaries: the argv after the primary, up to `;` or
	// `{} +`, is checked like a top-level command ---
	["find . -exec sh -c 'tee lib/a.ts' \\;", "lib/a.ts"],
	["find . -execdir sh -c 'echo x > lib/a.ts' \\;", "lib/a.ts"],
	["find . -ok sh -c 'tee lib/a.ts' \\;", "lib/a.ts"],
	["find . -okdir tee lib/a.ts \\;", "lib/a.ts"],
	["find . -exec tee lib/a.ts ';'", "lib/a.ts"],
	["find . -exec tee lib/a.ts \";\"", "lib/a.ts"],
	["find . -exec sh -c 'tee lib/a.ts' sh {} +", "lib/a.ts"],
	["find . -exec cp /tmp/x lib/a.ts \\;", "lib/a.ts"],
	["find . -exec sed -i 's/a/b/' lib/a.ts \\;", "lib/a.ts"],
	["find . -exec tee \"lib/a.ts\" \\;", "lib/a.ts"],
	["find . -exec tee /work/lib/a.ts \\;", "/work/lib/a.ts"],
	["/usr/bin/find . -exec sh -c 'echo x > lib/a.ts' sh {} \\;", "lib/a.ts"],
	["find . -name x -exec ls {} \\; -exec tee lib/a.ts \\;", "lib/a.ts"],
	["find . -exec env -S 'tee lib/a.ts' \\;", "lib/a.ts"],
	["find . -name '*.ts' -exec grep -l foo {} +", null],
	["find . -exec grep -l foo {} +", null],
	["find . -exec grep -l x {} +", null],
	["find . -exec ls {} \\;", null],
	["find lib -name '*.ts'", null],
	["find . -exec grep '>' lib/a.ts {} +", null],

	// --- GNU env -S / --split-string: the split argv is the command ---
	["env -S 'sh -c \"tee lib/a.ts\"'", "lib/a.ts"],
	["env -S'tee lib/a.ts'", "lib/a.ts"],
	["env --split-string 'tee lib/a.ts'", "lib/a.ts"],
	["env --split-string='tee lib/a.ts'", "lib/a.ts"],
	["env -iS 'tee lib/a.ts'", "lib/a.ts"],
	["env FOO=1 -S 'tee lib/a.ts'", "lib/a.ts"],
	["env -S 'FOO=1 tee lib/a.ts'", "lib/a.ts"],
	["env -S '-i tee lib/a.ts'", "lib/a.ts"],
	["env -S 'tee\\_lib/a.ts'", "lib/a.ts"],
	["env -S 'tee' lib/a.ts", "lib/a.ts"],
	["env -S '\"tee\" \"lib/a.ts\"'", "lib/a.ts"],
	["env -S 'tee /work/lib/a.ts'", "/work/lib/a.ts"],
	["env -S 'env -S \"tee lib/a.ts\"'", "lib/a.ts"],
	["sudo env -S 'tee lib/a.ts'", "lib/a.ts"],
	["env -S $'tee\\x20lib/a.ts'", "lib/a.ts"],
	["bash -c \"env -S 'sh -c \\\"tee lib/a.ts\\\"'\"", "lib/a.ts"],
	["env -S 'grep foo' lib/a.ts", null],
	["env -S 'grep -S foo' lib/a.ts", null],
	["env -S 'grep foo\\ctee lib/a.ts'", null],
	["env -S '${FOO} lib/a.ts'", "lib/a.ts"],
	["env -S 'ls lib/a.ts'", null],

	// --- command-string runners: their string is re-parsed like sh -c ---
	["script -c 'tee lib/a.ts' /dev/null", "lib/a.ts"],
	["script --command='tee lib/a.ts' /dev/null", "lib/a.ts"],
	["script -qc 'tee lib/a.ts' /dev/null", "lib/a.ts"],
	["script -c'tee lib/a.ts' /dev/null", "lib/a.ts"],
	["script -c 'tee \"/work/lib/a.ts\"' /dev/null", "/work/lib/a.ts"],
	["script -c 'ls lib/a.ts' /dev/null", null],
	["su -c 'tee lib/a.ts'", "lib/a.ts"],
	["su root -c 'tee lib/a.ts'", "lib/a.ts"],
	["su - root -c 'echo x > lib/a.ts'", "lib/a.ts"],
	["su --command='tee lib/a.ts' root", "lib/a.ts"],
	["su -s /bin/bash -c 'tee lib/a.ts' root", "lib/a.ts"],
	["su -c 'ls lib/a.ts' root", null],
	["flock /tmp/x.lock -c 'tee lib/a.ts'", "lib/a.ts"],
	["flock -c 'tee lib/a.ts' /tmp/x.lock", "lib/a.ts"],
	["flock --command 'tee lib/a.ts' /tmp/x.lock", "lib/a.ts"],
	["flock /tmp/x.lock --command='echo x > lib/a.ts'", "lib/a.ts"],
	["flock /tmp/x.lock -c 'ls'", null],
	["watch 'echo x > lib/a.ts'", "lib/a.ts"],
	["watch tee lib/a.ts", "lib/a.ts"],
	["watch -n 5 'echo x > lib/a.ts'", "lib/a.ts"],
	["watch --interval=5 'tee lib/a.ts'", "lib/a.ts"],
	["watch -x tee lib/a.ts", "lib/a.ts"],
	["watch --exec sh -c 'tee lib/a.ts'", "lib/a.ts"],
	["watch -n1 ls", null],
	["watch -x ls lib/a.ts", null],
	["watch -n1 'ls lib/a.ts'", null],
	["sudo -s 'tee lib/a.ts'", "lib/a.ts"],
	["sudo -i 'echo x > lib/a.ts'", "lib/a.ts"],
	["sudo --login 'tee lib/a.ts'", "lib/a.ts"],
	["sudo -u root -i tee lib/a.ts", "lib/a.ts"],
	["sudo -s ls", null],
	["sudo -i", null],
	["parallel 'echo x > lib/a.ts'", "lib/a.ts"],
	["parallel -j 2 'tee lib/a.ts'", "lib/a.ts"],
	["parallel -j2 'tee /work/lib/a.ts'", "/work/lib/a.ts"],
	["parallel tee lib/a.ts ::: a b", "lib/a.ts"],
	["parallel ::: 'tee lib/a.ts'", "lib/a.ts"],
	// GNU parallel substitutes run-time inputs into its command template,
	// so every invocation that runs anything is blocked, checked or not.
	["parallel echo ::: lib/a.ts", "lib/a.ts"],
	["parallel grep foo ::: lib/a.ts", "lib/a.ts"],
	["parallel {} ::: 'tee lib/review.ts'", "lib/review.ts"],
	["parallel '{} lib/review.ts' ::: tee", "lib/review.ts"],
	["parallel tee ::: lib/review.ts", "lib/review.ts"],
	["parallel echo ::: a b", "parallel command cannot be checked"],
	["parallel echo :::: inputs.txt", "parallel command cannot be checked"],
	["parallel :::: inputs.txt", "parallel command cannot be checked"],
	["printf 'echo hi\\n' | parallel", "parallel command cannot be checked"],
	["parallel --version", null],
	["parallel --help", null],

	// --- argv runners unwrap to the command they run ---
	["nohup tee lib/a.ts", "lib/a.ts"],
	["setsid tee lib/a.ts", "lib/a.ts"],
	["setsid -w sh -c 'tee lib/a.ts'", "lib/a.ts"],
	["stdbuf -o0 tee lib/a.ts", "lib/a.ts"],
	["stdbuf --output=0 tee lib/a.ts", "lib/a.ts"],
	["timeout 5 tee lib/a.ts", "lib/a.ts"],
	["timeout -k 5 10 tee lib/a.ts", "lib/a.ts"],
	["chroot /rootfs tee lib/a.ts", "lib/a.ts"],
	["chroot --userspec=root /rootfs tee lib/a.ts", "lib/a.ts"],
	["chroot /rootfs /bin/sh -c 'tee lib/a.ts'", "lib/a.ts"],
	["chroot /rootfs ls lib/a.ts", null],
	["xargs tee lib/a.ts", "lib/a.ts"],
	["xargs -0 sh -c 'tee lib/a.ts'", "lib/a.ts"],

	// --- xargs with any code runner as its command (I3): xargs builds
	// that command's argv from run-time stdin, so the code it will
	// reinterpret cannot be known statically, whatever the placeholder
	// options are. Plain argv commands (grep/wc/cat/...) stay judged
	// as argv: stdin only supplies their operands. ---
	["printf tee | xargs -I{} sh -c '{} lib/new.ts'", "lib/new.ts"],
	["printf tee | xargs -i sh -c '{} lib/new.ts'", "lib/new.ts"],
	["printf tee | xargs --replace=X sh -c 'X lib/new.ts'", "lib/new.ts"],
	["printf tee | xargs --replace X sh -c 'X lib/new.ts'", "lib/new.ts"],
	["printf tee | xargs -I{} bash -c '{} lib/new.ts'", "lib/new.ts"],
	["printf tee | xargs -I{} flock /tmp/l -c '{} lib/new.ts'", "lib/new.ts"],
	["printf 'tee lib/a.ts' | xargs sh -c", "xargs command cannot be checked"],
	["printf 'tee lib/a.ts' | xargs eval", "xargs command cannot be checked"],
	["xargs sudo -s lib/new.ts", "lib/new.ts"],
	["xargs watch 'tee lib/new.ts'", "lib/new.ts"],
	["xargs env -S", "xargs command cannot be checked"],
	["xargs sh -c 'tee \"$1\"' _", "xargs command cannot be checked"],
	["xargs -0 sh -c 'ls lib/a.ts'", "lib/a.ts"],
	["xargs -I{} sh -c 'ls -l'", "xargs command cannot be checked"],
	["git ls-files | xargs grep foo", null],
	["find . -name '*.ts' | xargs wc -l", null],
	["xargs -I{} cat {}", null],

	// --- double-nested runners ---
	["bash -c \"script -c 'tee lib/a.ts' /dev/null\"", "lib/a.ts"],
	["watch 'env -S \"tee lib/a.ts\"'", "lib/a.ts"],
	["sudo -s 'find . -exec tee lib/a.ts \\;'", "lib/a.ts"],

	// --- I1: the effective command word must be static, at the top
	// level and inside reinterpreted code alike. Expansions in operand
	// position of a static command stay allowed. ---
	["cmd=tee; ${cmd} lib/x.ts", "lib/x.ts"],
	["$(printf tee) lib/x.ts", "lib/x.ts"],
	['"$c" lib/x.ts', "lib/x.ts"],
	['"${a[@]}" lib/x.ts', "lib/x.ts"],
	["`printf tee` lib/x.ts", "lib/x.ts"],
	["te$(printf e) lib/x.ts", "lib/x.ts"],
	["sudo $cmd lib/x.ts", "lib/x.ts"],
	["env FOO=1 ${cmd} lib/x.ts", "lib/x.ts"],
	["command $cmd lib/x.ts", "lib/x.ts"],
	["timeout 5 $cmd lib/x.ts", "lib/x.ts"],
	["*/tee lib/x.ts", "lib/x.ts"],
	["{tee,ls} lib/x.ts", "lib/x.ts"],
	['""{t,l}ee lib/x.ts', "lib/x.ts"],
	['""[tl]ee lib/x.ts', "lib/x.ts"],
	["find . -exec $cmd lib/x.ts \\;", "lib/x.ts"],
	// Dynamic tool names are blocked by I1 even with no guarded path:
	// the command that will run cannot be checked (documented choice).
	['"$EDITOR" --version', "command name decided at run time cannot be checked"],
	["$PYTHON -m pytest", "command name decided at run time cannot be checked"],
	['for f in *.ts; do wc -l "$f"; done', null],
	["x=$(git rev-parse HEAD); echo $x", null],
	['echo "$HOME"', null],
	["cat <<EOF\n$HOME\nEOF", null],
	["npm test", null],
	["node --test tests/*.test.mjs", null],
	["awk '$1 > 5' lib/a.ts", null],
	["[[ -f lib/a.ts ]] && echo ok", null],
	["[ -f lib/a.ts ] && echo ok", null],
	["a=(*.ts); echo ${#a[@]}", null],
	["if [[ $x == y* ]]; then echo hi; fi", null],

	// --- I2: code strings handed to a re-interpreter must be static.
	// Positional refs inside the code stay allowed as arguments, but
	// not in command-word position. ---
	['bash -ec "$(printf \'tee lib/x.ts\')"', "lib/x.ts"],
	['bash -c "$code"', "code decided at run time cannot be checked"],
	['eval "$code"', "cannot be checked"],
	["bash -c 'echo $HOME'", "code decided at run time cannot be checked"],
	["bash -c '\"$1\" lib/x.ts'", "lib/x.ts"],
	['flock /tmp/l -c "$cmd lib/x.ts"', "lib/x.ts"],
	['su -c "$(printf \'tee lib/x.ts\')"', "lib/x.ts"],
	['script -c "$cmd" /dev/null', "code decided at run time cannot be checked"],
	['watch "$cmd"', "code decided at run time cannot be checked"],
	['find . -exec sh -c "$cmd lib/x.ts" \\;', "lib/x.ts"],
	["bash -c 'tee \"$1\"' _ lib/a.ts", null],
	["bash -c 'wc -l \"$@\"' _ lib/a.ts", null],
	["bash -c 'echo \"$0\"' name", null],

	// --- I3 reviewer repros and variants: xargs running any code
	// runner, however its placeholder/option spelling looks. ---
	["printf 'tee\\0' | xargs -0 -I@ sh -c '@ lib/x.ts'", "lib/x.ts"],
	["printf tee | xargs --replace sh -c '{} lib/x.ts'", "lib/x.ts"],
	["printf tee | xargs -I@ env --split-string='@ lib/x.ts'", "lib/x.ts"],
	["xargs bash -c 'ls'", "xargs command cannot be checked"],
	["xargs eval ls", "xargs command cannot be checked"],
	["xargs sudo -s ls", "xargs command cannot be checked"],
	["xargs flock /tmp/l -c ls", "xargs command cannot be checked"],
	["xargs env sh -c 'ls'", "xargs command cannot be checked"],
	["xargs -0 wc -l", null],
	["printf x | xargs ls", null],

	// --- I4: alias definitions fail closed (queries stay allowed);
	// coproc and function bodies are analysed as code. `source` of a
	// plain file keeps its baseline treatment (allowed). ---
	["shopt -s expand_aliases; alias t=tee\nt lib/x.ts", "lib/x.ts"],
	["alias t=tee", "alias definition cannot be checked"],
	["alias", null],
	["alias t", null],
	["coproc WRITER { tee lib/x.ts; }", "lib/x.ts"],
	["coproc { tee lib/x.ts; }", "lib/x.ts"],
	["coproc tee lib/x.ts", "lib/x.ts"],
	["coproc WRITER { $cmd lib/x.ts; }", "lib/x.ts"],
	["coproc W { ls; }", null],
	["f(){ tee lib/x.ts; }; f", "lib/x.ts"],
	["function f { tee lib/x.ts; }", "lib/x.ts"],
	["f() ( tee lib/x.ts )", "lib/x.ts"],
	["f(){ wc -l lib/x.ts; }; f", null],
	["source scripts/setup", null],

	// --- deferred code: trap actions are stored code ---
	["trap 'tee lib/x.ts' EXIT", "lib/x.ts"],
	["trap 'echo x > lib/x.ts' ERR", "lib/x.ts"],
	['trap "$cmd lib/x.ts" EXIT', "lib/x.ts"],
	["trap -p EXIT", null],
	["trap 'ls' EXIT", null],
	["trap - EXIT", null],

	// --- deferred code: assignment values a shell later evaluates are
	// analysed as code (static) or blocked (dynamic / runtime fd) ---
	["PROMPT_COMMAND='tee lib/x.ts'", "lib/x.ts"],
	["PROMPT_COMMAND='echo x > lib/x.ts'", "lib/x.ts"],
	['PROMPT_COMMAND="$code"', "deferred code cannot be checked"],
	["PROMPT_COMMAND=ls", null],
	["PROMPT_COMMAND='wc -l lib/x.ts'", null],
	["local PROMPT_COMMAND='tee lib/x.ts'", "lib/x.ts"],
	["BASH_ENV=<(printf 'tee lib/x.ts') bash /dev/null", "lib/x.ts"],
	["BASH_ENV=/dev/fd/3 bash script.sh", "deferred code cannot be checked"],
	["BASH_ENV=/dev/stdin bash -i", "deferred code cannot be checked"],
	["BASH_ENV=startup.sh bash script.sh", null],
	["ENV=/dev/fd/3 sh", "deferred code cannot be checked"],
	["PS1='$(tee lib/x.ts)'", "lib/x.ts"],
	["PS0='$(echo x > lib/x.ts)'", "lib/x.ts"],
	["PS1='[$(whoami)] '", null],
	["PS1='\\u@\\h '", null],
	["export BASH_FUNC_foo%%='() { tee lib/x.ts; }'", "lib/x.ts"],
	["export FOO=bar", null],

	// --- deferred code via env-setting wrappers: NAME=value operands
	// of env/sudo (incl. after options, --, and inside env -S text,
	// and at the end of nice/timeout/nohup/setsid/stdbuf chains) are
	// inherited by the child shell like leading assignments ---
	["env BASH_ENV=<(printf 'tee lib/x.ts') bash /dev/null", "lib/x.ts"],
	["env PROMPT_COMMAND='tee lib/x.ts' bash -i", "lib/x.ts"],
	["env -i ENV=/dev/fd/3 sh", "deferred code cannot be checked"],
	["sudo BASH_ENV=<(printf x) bash x", "deferred code cannot be checked"],
	["sudo -u root PROMPT_COMMAND='tee lib/x.ts' bash -i", "lib/x.ts"],
	["env -u PATH -C /tmp -- ENV=/dev/stdin sh", "deferred code cannot be checked"],
	["env -S 'BASH_ENV=/dev/fd/3 sh'", "deferred code cannot be checked"],
	["env BASH_ENV=/dev/fd/3 -S 'sh -i'", "deferred code cannot be checked"],
	["nice env BASH_ENV=/dev/fd/3 bash x", "deferred code cannot be checked"],
	["timeout 5 env PROMPT_COMMAND='tee lib/x.ts' bash -i", "lib/x.ts"],
	["nohup setsid env PS1='$(tee lib/x.ts)' bash -i", "lib/x.ts"],
	["stdbuf -oL env BASH_FUNC_foo%%='() { tee lib/x.ts; }' bash -c foo", "lib/x.ts"],
	["env FOO=1 node --test", null],
	["env -i PATH=/usr/bin ls", null],
	["env NODE_ENV=test npm test", null],
	["env BASH_ENV=startup.sh bash script.sh", null],
	["env PROMPT_COMMAND=ls bash -i", null],
	["sudo FOO=1 ls", null],

	// --- alias words formed at run time can carry a hidden definition ---
	["a='t=tee'; alias \"$a\"", "alias definition cannot be checked"],
	['alias "$a"', "alias definition cannot be checked"],

	// --- case: patterns are glob text, arm bodies are code ---
	["case x in x) t''ee lib/x.ts;; esac", "lib/x.ts"],
	['case $x in *.ts) wc -l "$x";; *) echo skip;; esac', null],
	["case $x in (*.ts) tee lib/x.ts ;; esac", "lib/x.ts"],
	["case $x in a) echo a ;& b) tee lib/x.ts ;;& esac", "lib/x.ts"],
	["case $x in tee) echo foo;; esac", null],
	["case $x in a|b) echo ok;; esac", null],

	// --- xargs: the unified code-runner set, plus a command word that
	// would itself come from input (no command, or bare wrappers) ---
	["printf 'require(\"fs\").writeFileSync(\"lib/x.ts\",\"x\")' | xargs -0 node -e", "xargs command cannot be checked"],
	["printf 'tee\\0lib/x.ts\\0' | xargs -0 env", "xargs command cannot be checked"],
	["printf 'x' | xargs -0 python3 -c", "xargs command cannot be checked"],
	["xargs ruby -e", "xargs command cannot be checked"],
	["xargs perl -e", "xargs command cannot be checked"],
	["xargs php -r", "xargs command cannot be checked"],
	["xargs osascript -e", "xargs command cannot be checked"],
	["xargs fish -c", "xargs command cannot be checked"],
	["xargs awk '{print > \"lib/x.ts\"}'", "lib/x.ts"],
	["xargs awk '{print $1}'", "xargs command cannot be checked"],
	["xargs node -e 'console.log(1)'", "xargs command cannot be checked"],
	["xargs", "xargs command cannot be checked"],
	["xargs -0", "xargs command cannot be checked"],
	["xargs env", "xargs command cannot be checked"],
	["xargs sudo", "xargs command cannot be checked"],
	["xargs nice", "xargs command cannot be checked"],
	["xargs node script.js", null],
];

test("GUARDED_EXT is the contracted list", () => {
	assert.deepEqual(GUARDED_EXT, [
		".dart",
		".arb",
		".yaml",
		".yml",
		".ts",
		".tsx",
		".js",
		".mjs",
		".cjs",
		".kt",
		".kts",
		".swift",
		".gradle",
		".plist",
	]);
});

for (const [command, expected] of CASES) {
	const label = JSON.stringify(command);
	if (expected === null) {
		test(`allows ${label}`, () => {
			assert.equal(bashWriteViolation(command), undefined);
		});
	} else {
		test(`blocks ${label} (${expected})`, () => {
			const reason = bashWriteViolation(command);
			assert.equal(typeof reason, "string", `expected a violation reason for ${label}`);
			assert.ok(reason.startsWith(REASON_PREFIX), `reason must start with ${JSON.stringify(REASON_PREFIX)}: ${reason}`);
			assert.ok(reason.includes(expected), `reason must contain ${JSON.stringify(expected)}: ${reason}`);
			assert.ok(reason.includes("Use the edit tool"), `reason must mention the edit tool: ${reason}`);
		});
	}
}

test("accepted false positive: sed -f / awk -f program files fail closed (program text cannot be checked)", () => {
	for (const cmd of ["sed -f script.sed f", "sed --file=script.sed f", "gawk -f prog.awk in.txt", "gawk --file prog.awk in.txt", "gawk -E prog.awk in.txt"]) {
		const reason = bashWriteViolation(cmd);
		assert.equal(typeof reason, "string", `expected ${JSON.stringify(cmd)} to fail closed`);
		assert.ok(reason.includes("write target cannot be checked"), reason);
	}
});

test("env -S expansion that hits its pass limit fails closed", () => {
	const wrap = (n, inner) => {
		let s = inner;
		for (let i = 0; i < n; i++) s = `env -S '${s.replace(/'/g, "'\\''")}'`;
		return s;
	};
	// A split that stays within the pass bound is judged on content.
	assert.equal(bashWriteViolation(wrap(1, "wc -l lib/x.ts")), undefined);
	assert.ok(bashWriteViolation(wrap(1, "tee lib/x.ts"))?.includes("lib/x.ts"));
	// Deep nesting leaves unexpanded `-S` text when the pass bound runs
	// out (and cannot be seen whole again), so it blocks even when the
	// visible command inside looks harmless — never allow on limit.
	assert.ok(bashWriteViolation(wrap(9, "tee lib/x.ts"))?.includes("lib/x.ts"));
	assert.equal(typeof bashWriteViolation(wrap(9, "wc -l lib/x.ts")), "string");
});

test("blocks substitutions nested past the depth limit (fail closed)", () => {
	const nest = (n, inner) => {
		let s = inner;
		for (let i = 0; i < n; i++) s = `echo $(${s})`;
		return s;
	};
	// Eight levels are still parsed and judged normally.
	assert.ok(bashWriteViolation(nest(8, 'echo x > "lib/a.ts"'))?.includes("lib/a.ts"));
	// Nine levels exceed the limit: must block, not allow, whatever is inside.
	const deep = bashWriteViolation(nest(9, 'echo x > "lib/a.ts"'));
	assert.equal(typeof deep, "string", "nine nested substitutions around a guarded redirect must block");
	assert.ok(deep.includes("lib/a.ts"), `reason must contain the guarded path: ${deep}`);
	assert.ok(bashWriteViolation(nest(9, "sed -i 's/a/b/' lib/x.dart"))?.includes("lib/x.dart"));
	assert.ok(bashWriteViolation(nest(9, "tee lib/a.ts"))?.includes("lib/a.ts"));
	// Unverifiable depth is blocked even when no guarded path is visible.
	assert.equal(typeof bashWriteViolation(nest(9, "echo hello")), "string");
});

test("shell re-interpretation shares the depth budget with substitutions (fail closed)", () => {
	const nestEval = (n, inner) => {
		let s = inner;
		for (let i = 0; i < n; i++) s = `eval ${s.replace(/([\\ \t><|;&'"])/g, "\\$1")}`;
		return s;
	};
	// Eight eval layers are still parsed and judged normally.
	assert.ok(bashWriteViolation(nestEval(8, 'echo x > "lib/a.ts"'))?.includes("lib/a.ts"));
	// Nine layers exceed the shared limit and must block, not allow.
	const deep = bashWriteViolation(nestEval(9, 'echo x > "lib/a.ts"'));
	assert.equal(typeof deep, "string", "nine nested eval layers around a guarded redirect must block");
	assert.ok(deep.includes("lib/a.ts"), `reason must contain the guarded path: ${deep}`);
	assert.equal(typeof bashWriteViolation(nestEval(9, "echo hello")), "string");
	// Substitutions and eval hops draw from the same budget: 5 + 4 layers
	// around a harmless command is already past the limit.
	let mixed = nestEval(4, "echo hello");
	for (let i = 0; i < 5; i++) mixed = `echo $(${mixed})`;
	assert.equal(typeof bashWriteViolation(mixed), "string");
});

// The belt floor is a verbatim copy of the baseline scan and must stay one: over
// every CASES command, wherever the baseline blocks, the floor blocks with the
// very same reason plus the read-only analysis hint suffix (and, being verbatim, it also passes wherever the baseline
// passes). A shared, later-modified helper once let `lib/k=build/a.ts`
// slip past both layers at once; this pins the floor to the baseline 7c5a3dd.
test("legacy floor agrees with baseline 7c5a3dd's bashWriteViolation over CASES", () => {
	assert.equal(typeof __legacyRawViolationForTest, "function");
	const corpus = [
		...CASES.map(([c]) => c),
		"python3 -c \"open('lib/k=build/a.ts','w')\"",
		"node -e \"require('fs').writeFileSync('lib/k=build/a.ts','x')\"",
		"ruby -e \"File.write('lib/k=build/a.ts','x')\"",
		"sed -i 's/a/b/' 'lib/k=build/a.ts'",
		"tee 'src/x=dist/y.dart'",
		"echo x > 'lib/a=b.ts'",
		"cp /tmp/src.txt 'a=lib/a.ts'",
	];
	let blocked = 0;
	// The one intended textual delta: the floor's fail() now appends the
	// read-only-analysis alternative the incident showed was missing. The
	// comparison stays exact — baseline reason + this suffix, nothing looser.
	const READ_ONLY_SUFFIX =
		" For read-only data analysis, use read/grep/find, or ctx_execute (language javascript) when available, instead of a bash script.";
	for (const cmd of corpus) {
		const o = baselineViolation(cmd);
		if (o !== undefined) blocked++;
		assert.equal(
			__legacyRawViolationForTest(cmd),
			o === undefined ? undefined : o + READ_ONLY_SUFFIX,
			`legacy floor disagrees with baseline 7c5a3dd on ${JSON.stringify(cmd)}`,
		);
	}
	assert.ok(blocked > 0, "corpus must contain commands the baseline blocks");
});
