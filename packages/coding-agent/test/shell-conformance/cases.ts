export type ConformanceLeg = "oracle" | "git-free";
export type CaseTransport = "argv" | "stdin" | "file";
export type ConformanceCase = {
	id: string;
	script: string;
	transport: CaseTransport;
	expect: { stdout: string; exit: number };
	/** What the bundled shell prints where it spells the same location differently. */
	exeExpect?: { stdout: string; reason: string };
	legs: readonly ConformanceLeg[];
	oracle: boolean;
	platform?: "win32";
	/** Leaves work that writes `out` only once `go` exists, which it does after the command was answered. */
	background?: true;
};

const both = ["oracle", "git-free"] as const;
const win = ["git-free"] as const;
const row = (
	id: string,
	script: string,
	stdout: string,
	legs: readonly ConformanceLeg[] = both,
	oracle = true,
): ConformanceCase => ({
	id,
	script,
	transport: "argv",
	expect: { stdout, exit: 0 },
	legs,
	oracle,
});

const windows = (id: string, script: string, stdout: string, compare = false): ConformanceCase => ({
	...row(id, script, stdout, compare ? both : win, compare),
	platform: "win32",
});
// What a command leaves with `&` runs on after it (senpi#10133). Loops, `cat` and `sleep` run inside omp's shell itself.
const background = (id: string, script: string, out: string): ConformanceCase => ({
	...row(id, `${script}\necho up; exit 7`, `up\n${out}`),
	expect: { stdout: `up\n${out}`, exit: 7 },
	background: true,
});
// Frozen from the first artifact run: https://github.com/code-yeongyu/senpi/actions/runs/51016543858
const nativePwd = "cd resolves a drive path to its native Windows spelling, which pwd prints";
const exchange = "echo ready; read l; echo got:$l";
export const conformanceCases: readonly ConformanceCase[] = [
	row("C01", "false; echo $?; (exit 7); echo $?", "1\n7\n"),
	{ ...row("C02", "echo stdin-$((1+2))", "stdin-3\n"), transport: "stdin" },
	row("C03", "printf 'b\\na\\n' > input; sort < input 2>/dev/null | head -1", "a\n"),
	row("C04", 'v=$(cat <<EOF\nhello $((2+3))\nEOF\n); echo "$v"', "hello 5\n"),
	row(
		"C05",
		`a=(zero one); declare -A m=([x]=ok); declare -n ref=a; [[ name42 =~ ([0-9]+) ]] && echo "\${ref[1]}-\${m[x]}-\${BASH_REMATCH[1]}"`,
		"one-ok-42\n",
	),
	row("C06", "trap 'echo exit-trap' EXIT; f(){ echo function; }; f", "function\nexit-trap\n"),
	row("C07", "(while :; do :; done) & p=$!; kill $p; wait $p; echo $?", "143\n"),
	{
		...row("C08", "set -o pipefail; false | true; echo pipe=$?; set -e; false; echo survived", "pipe=1\n"),
		expect: { stdout: "pipe=1\n", exit: 1 },
	},
	row(
		"C09",
		`set -eo pipefail
printf 'b:2\\na:1\\na:1\\n' > data
sort data | uniq | cut -d: -f1 | tr a-z A-Z | sed s/B/C/ | awk '{print NR,$1}' | grep '^2 '
find . -name data | xargs cat | head -2 | tail -1
wc -l < data`,
		"2 C\na:1\n3\n",
	),
	{ ...row("C10", "printf 'crlf\\n' # CRLF", "crlf\n"), transport: "file" },
	row("C11", "from_env", "sourced\n"),
	row("C12", "printf 'héllo Ω\\n' > 한글.txt; cat 한글.txt", "héllo Ω\n"),
	row("C13", "seq 1 200000 | wc -l", "200000\n"),
	row("C14", `set -- 'a b' "c'd" 'e"f' '$g'; printf '%s\\n' "$@"`, `a b\nc'd\ne"f\n$g\n`),
	{ ...windows("W01", `echo "\${BASH_VERSINFO[0]}.\${BASH_VERSINFO[1]}"`, "5.3\n"), legs: both },
	windows(
		"W02",
		"type cat ls grep sed awk find xargs env sort head tail wc tr cut jq rg fd tar perl rsync sleep mkdir rm mv cp touch date uname basename dirname tee diff >/dev/null && perl -e 'print 6*7' && echo && printf x > f.txt && tar -cf a.tar f.txt && tar -tf a.tar && printf '{\"a\":\"b\"}' | jq -r .a",
		"42\nf.txt\nb\n",
	),
	// The line holding quotes tells a lost or doubled "" argument from an empty one. How many lines find.exe sees in the
	// LF copy is its own behavior, so that count is compared with find.exe started directly on the same file.
	windows(
		"W03",
		`set -eo pipefail
printf 'b\\na\\n' | sort | head -1
touch x.txt; find . -maxdepth 1 -name x.txt
find /c /v "" < crlf.txt; echo "lf:$(find /c /v "" < lf.txt)"`,
		"a\n./x.txt\n3\nlf:as find.exe\n",
	),
	// The batch file hands %* to a program that prints its arguments. `echo %~2` shows cmd's own quoting instead: a""b
	// from the engine (crates/shell/src/sys/cmdline.rs append_bat_arg), a\"b from Git Bash (MSYS2 linebuf::fromargv).
	windows("W04", `cmd.exe /c echo hi && ./args.cmd 'two words' 'a"b'`, 'hi\ntwo words\na"b\n', true),
	{
		...windows(
			"W05",
			`set -e; cd "C:/Program Files" && pwd; cd ~ && pwd; echo x > /dev/null; cmd.exe /c dir 'C:\\Windows' > /dev/null`,
			"C:/Program Files\nC:/Windows\n",
		),
		exeExpect: { stdout: "C:\\Program Files\nC:\\Windows\n", reason: nativePwd },
	},
	windows("W06", "echo x >nul 2>nul; ls", "", true),
	{
		...windows("W07", `set -e; FOO=1 cmd.exe /c echo %FOO%; cd ~ && pwd; mktemp`, "1\nC:/Windows\n"),
		exeExpect: { stdout: "1\nC:\\Windows\n", reason: nativePwd },
	},
	windows("W08", "cmd.exe /c ping -n 300 127.0.0.1 > NUL & cmd.exe /c ping -n 300 127.0.0.1 > NUL & wait", ""),
	windows("W09", exchange, "ready\ngot:x\n"),
	windows("W10", "ping -n 300 127.0.0.1", ""),
	windows("W11", `${exchange}; read again`, "ready\ngot:x\n"),
	windows("W12", "echo $$", ""),
	// `timeout /?` is the Windows program's own text, straight and from a batch file: its usage or its refusal of a piped
	// stdin. Todo 10 freezes which one from the first artifact run.
	windows(
		"W13",
		`timeout 1 ping -n 30 127.0.0.1 >/dev/null; echo $?
timeout 5 cmd /c echo x; echo $?
timeout 5 sleep 0; echo $?
timeout 5 no-such-program; echo $?
windows=$(timeout '/?' 2>&1); batch=$(cmd.exe /c help.cmd 2>&1)
case "$windows" in *'TIMEOUT [/T]'*|*'Input redirection is not supported'*) echo windows-text;; *) echo "other text: $windows";; esac
[ "$windows" = "$batch" ] && echo same-text || echo "batch text: $batch"
nohup echo x; echo $?
setsid echo x; echo $?`,
		"124\nx\n0\n0\n127\nwindows-text\nsame-text\n127\n127\n",
	),
	windows(
		"W14",
		`set -eo pipefail; printf 'needle\\n' > hit.txt; echo other > miss.txt
rg -n --glob '*.txt' needle .; rg -l needle .; fd -t f -e txt | sort`,
		"./hit.txt:1:needle\n./hit.txt\nhit.txt\nmiss.txt\n",
	),
	// A script found only on PATH gets the resolved path as $0, where bash keeps the bare name, so there is no oracle.
	windows(
		"W15",
		`set -e; bash s.sh; bash "$ABS_SCRIPT"; bash via-path.sh a b; bash +x via-path.sh a
bash no-such-script.sh 2>/dev/null || echo $?; ./x.sh; mv crlf.sh x.sh; ./x.sh`,
		"script\nscript\n<cwd>/bin/via-path.sh:a b\n<cwd>/bin/via-path.sh:a\n127\nlf\ncrlf\n",
	),
	windows(
		"W16",
		`set -eo pipefail; bash -c "echo a"; sh -c "echo b"; env bash -c "echo c"; echo d | xargs sh -c "echo e"; sh -c "set -o | grep posix" | awk '{print $1,$2}'`,
		"a\nb\nc\ne\nposix on\n",
	),
	windows("W17", "cmd.exe /c wait.cmd", "rc=0\n"),
	row(
		"D01",
		"head -c 2 /dev/zero | od -An -tx1; head -c 4 </dev/zero | wc -c | tr -d ' '; dd if=/dev/zero of=z bs=1M count=3 2>/dev/null; wc -c <z | tr -d ' '",
		" 00 00\n4\n3145728\n",
	),
	row(
		"D02",
		`for s in urandom random; do head -c 32 /dev/$s | wc -c | tr -d ' '; done; LC_ALL=C tr -dc a-z </dev/urandom | head -c 8 | wc -c | tr -d ' '
a=$(head -c 16 /dev/urandom | od -An -tx1); b=$(head -c 16 /dev/urandom | od -An -tx1); [ -n "$a" ] && [ "$a" != "$b" ] && echo differ`,
		"32\n32\n8\ndiffer\n",
	),
	row(
		"D03",
		"echo old >f; cp /dev/null f; wc -c <f | tr -d ' '; cat /dev/null f && cat /dev/zero | head -c 9 | wc -c | tr -d ' '; for n in null zero urandom full; do [ -c /dev/$n ] && echo $n; done",
		"0\n9\nnull\nzero\nurandom\nfull\n",
	),
	row(
		"D05",
		"echo b >f; tail -n 1 /dev/null f | tail -n 1; sort -o /dev/null f && timeout 1 tail -f /dev/null; echo $?; timeout 1 grep -c zzz /dev/zero; echo $?",
		"b\n124\n124\n",
	),
	row("D06", "echo x 2>/dev/null >/dev/full; echo $?; yes 2>/dev/null >/dev/full; echo $?", "1\n1\n"),
	// No oracle: in Git Bash this command did not end within 15 s, on x64 and arm64.
	row(
		"D04",
		`"$NODE" -e 'const b=Buffer.alloc(8,1);let n=0;while(n<8)n+=require("fs").readSync(0,b,n,8-n,null);console.log(b.toString("hex"))' </dev/zero`,
		"0000000000000000\n",
		both,
		false,
	),
	background("B01", '"$NODE" late.cjs >out 2>&1 &', "late\n"),
	background("B02", 'f() { "$NODE" -e 1 && "$NODE" late.cjs; }; (f) >out 2>&1 &', "late\n"),
	background("B03", '"$NODE" late.cjs 2>/dev/null | cat >out &', "late\n"),
	background("B04", '"$NODE" late.cjs 2>/dev/null | "$NODE" copy.cjs >out &', "late\n"),
	background("B05", "{ until [ -e go ]; do sleep 0.05; done; echo late; } >out 2>&1 &", "late\n"),
	background("B06", `"$NODE" copy.cjs >out 2>/dev/null <<EOF &\n$("$NODE" lines.cjs)\nEOF`, "line\n".repeat(20_000)),
];
