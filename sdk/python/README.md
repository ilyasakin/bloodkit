# `bloodkit-bash` (Python SDK)

Pure-Blood (`caps: []`, zero `unsafe`) sandboxed virtual Bash interpreter and in-memory VFS bundled as a zero-import WebAssembly module via `wasmtime`.

## Install

```sh
pip install bloodkit-bash
```

## Quick Start

Import from `bloodkit_wasm`:

```python
from bloodkit_wasm import Session, run

# One-shot command
res = run("echo 'hello bloodkit'")
print(res.exit_code, res.stdout)

# Persistent sandboxed session
with Session(env={"APP": "demo"}) as s:
    s.write_file("data.json", b'{"values":[10,20,30]}\n')
    r = s.exec("jq '.values[]' data.json | awk '{sum+=$1} END {print sum}'")
    print(r.stdout.strip())  # 60

    s.exec("sed 's/10/100/' data.json > out.json")
    print(s.read_file("out.json").decode())
    s.reset()
```
