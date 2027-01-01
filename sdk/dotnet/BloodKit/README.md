# BloodKit (.NET SDK)

Pure-Blood (`caps: []`, zero `unsafe`) sandboxed virtual Bash interpreter and in-memory VFS embedded as a zero-import WebAssembly module via `Wasmtime`.

## Install

```sh
dotnet add package BloodKit
```

## Quick Start

```csharp
using System.Text;
using BloodKit;

using var session = new BloodKitSession();

session.WriteFile("data.json", Encoding.UTF8.GetBytes("{\"items\":[10,20,30]}\n"));

var res = session.Exec("jq '.items[]' data.json | awk '{s+=$1} END {print s}'");
Console.WriteLine($"exit={res.ExitCode} out={res.Stdout.Trim()}"); // exit=0 out=60

session.Exec("sed 's/10/100/' data.json > updated.json");
var updated = Encoding.UTF8.GetString(session.ReadFile("updated.json"));

session.Reset();
```
