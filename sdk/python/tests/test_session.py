import sys
import unittest
from pathlib import Path

_SRC = str(Path(__file__).resolve().parents[1] / "src")
if _SRC not in sys.path:
    sys.path.insert(0, _SRC)

from bloodkit_wasm import Session, run  # noqa: E402


class BloodKitPythonSdkTests(unittest.TestCase):
    def test_top_level_run(self) -> None:
        res = run("echo 'hello bloodkit py'")
        self.assertEqual(res.exit_code, 0)
        self.assertEqual(res.stdout, "hello bloodkit py\n")
        self.assertEqual(res.stderr, "")

    def test_pipes_awk_sed_jq(self) -> None:
        with Session() as s:
            s.write_file("data.json", '{"nums":[5,10,15,20]}\n')
            res = s.exec("jq '.nums[]' data.json | awk '{sum+=$1} END {print sum}' | sed 's/^/sum=/'")
            self.assertEqual(res.exit_code, 0)
            self.assertEqual(res.stdout, "sum=50\n")

    def test_vfs_write_read_binary_and_utf8(self) -> None:
        raw_bin = bytes([0x00, 0x01, 0x02, 0xFF, 0x41, 0x42])
        with Session(files={"seed.bin": raw_bin}, env={"TAG": "py-sdk"}) as s:
            self.assertEqual(s.read_file("seed.bin"), raw_bin)

            s.write_file("sub/notes.txt", "city=İstanbul\nstatus=draft\n")
            self.assertEqual(s.read_file_text("sub/notes.txt"), "city=İstanbul\nstatus=draft\n")

            mut = s.exec("sed -i 's/draft/published/' sub/notes.txt && echo $TAG")
            self.assertEqual(mut.exit_code, 0)
            self.assertEqual(mut.stdout, "py-sdk\n")
            self.assertEqual(s.read_file_text("sub/notes.txt"), "city=İstanbul\nstatus=published\n")
            self.assertTrue(any(c.path == "sub/notes.txt" and not c.deleted for c in mut.changes))

            with self.assertRaises(FileNotFoundError):
                s.read_file("missing/file.txt")

    def test_persistent_state_and_reset(self) -> None:
        with Session(files={"base.txt": b"original\n"}) as s:
            r1 = s.exec("mkdir -p work && cd work && export VAR=42 && echo hi > tmp.txt")
            self.assertEqual(r1.exit_code, 0)
            self.assertEqual(r1.cwd, "/work/work")

            r2 = s.exec("pwd && echo $VAR && cat tmp.txt")
            self.assertEqual(r2.stdout, "/work/work\n42\nhi\n")

            s.reset()
            r3 = s.exec('pwd && echo "[$VAR]" && cat base.txt')
            self.assertEqual(r3.exit_code, 0)
            self.assertEqual(r3.stdout, "/work\n[]\noriginal\n")
            with self.assertRaises(FileNotFoundError):
                s.read_file("work/tmp.txt")

    def test_large_output_and_close_guard(self) -> None:
        s = Session()
        res = s.exec("seq 1 40000")
        self.assertEqual(res.exit_code, 0)
        self.assertGreater(len(res.stdout), 200_000)
        self.assertTrue(res.stdout.endswith("40000\n"))

        s.close()
        s.close()  # idempotent
        with self.assertRaises(RuntimeError):
            s.exec("echo closed")


if __name__ == "__main__":
    unittest.main()
