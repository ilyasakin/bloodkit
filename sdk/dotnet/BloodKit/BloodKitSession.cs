using System.Buffers.Binary;
using System.Reflection;
using System.Text;
using System.Text.Json;
using Wasmtime;

namespace BloodKit;

/// <summary>
/// Represents a single virtual filesystem change produced by a command.
/// </summary>
public sealed class FileChange
{
    public string Path { get; init; } = string.Empty;
    public bool Deleted { get; init; }
    public string Content { get; init; } = string.Empty;
}

/// <summary>
/// Result of executing a Bash command inside a <see cref="BloodKitSession"/>.
/// </summary>
public sealed class ExecResult
{
    public int ExitCode { get; init; }
    public string Stdout { get; init; } = string.Empty;
    public string Stderr { get; init; } = string.Empty;
    public string Cwd { get; init; } = "/work";
    public bool StdoutTruncated { get; init; }
    public bool StderrTruncated { get; init; }
    public IReadOnlyList<FileChange> Changes { get; init; } = Array.Empty<FileChange>();
}

/// <summary>
/// Persistent, sandboxed virtual Bash session backed by zero-import <c>bloodkit.wasm</c>.
/// </summary>
public sealed class BloodKitSession : IDisposable
{
    private const int DefaultPrewarmBytes = 4 * 1024 * 1024;
    private const int DefaultInScratchBytes = 64 * 1024;
    private const int DefaultOutScratchBytes = 256 * 1024;
    private const int BinaryHeaderSize = 24;
    private const int ChangeHeaderSize = 10;
    private const uint FlagStdoutTruncated = 1;
    private const uint FlagStderrTruncated = 2;
    private const uint FlagError = 4;

    private static readonly UTF8Encoding StrictUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);
    private static readonly UTF8Encoding LossyUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: false);

    private static readonly Engine SharedEngine = new();
    private static readonly Lazy<Wasmtime.Module> EmbeddedModule = new(() =>
    {
        var bytes = LoadEmbeddedWasmBytes();
        return CompileVerifiedModule(SharedEngine, bytes);
    });

    private readonly Engine? _ownedEngine;
    private readonly Wasmtime.Module? _ownedModule;
    private readonly Store _store;
    private readonly Memory _memory;
    private readonly Func<int, int, int> _bloodAlloc;
    private readonly Action<int, int> _bloodFree;
    private readonly Func<int, int, int, int, int, int> _execRaw32;
    private readonly Func<int, int, int, int> _readRawOutput32;
    private readonly Func<int, int, int, int> _snapshot32;
    private readonly Func<int, int, int, int> _readOutput32;
    private readonly Func<int, int> _reset32;
    private readonly Func<int, int> _destroy32;

    private readonly string _initialCwd;
    private int _handle32;
    private int _inPtr;
    private int _inCap;
    private int _outPtr;
    private int _outCap;
    private bool _disposed;

    /// <summary>
    /// Creates a new isolated virtual Bash session.
    /// </summary>
    /// <param name="cwd">Initial working directory (defaults to <c>/work</c>).</param>
    /// <param name="files">Optional initial virtual filesystem files (raw bytes, binary-safe).</param>
    /// <param name="env">Optional initial environment variables.</param>
    /// <param name="wasmBytes">Optional override bytes for <c>bloodkit.wasm</c>; defaults to the embedded module.</param>
    public BloodKitSession(
        string cwd = "/work",
        IDictionary<string, byte[]>? files = null,
        IDictionary<string, string>? env = null,
        byte[]? wasmBytes = null)
    {
        _initialCwd = string.IsNullOrWhiteSpace(cwd) ? "/work" : cwd;

        Engine engine;
        Wasmtime.Module module;
        if (wasmBytes is not null)
        {
            _ownedEngine = new Engine();
            _ownedModule = CompileVerifiedModule(_ownedEngine, wasmBytes);
            engine = _ownedEngine;
            module = _ownedModule;
        }
        else
        {
            engine = SharedEngine;
            module = EmbeddedModule.Value;
        }

        _store = new Store(engine);
        using var linker = new Linker(engine);
        var instance = linker.Instantiate(_store, module);

        _memory = instance.GetMemory("memory")
            ?? throw new InvalidOperationException("bloodkit.wasm missing exported 'memory'.");

        var ctors = instance.GetAction("__wasm_call_ctors");
        ctors?.Invoke();

        var prewarm = instance.GetFunction<int, int>("bloodkit_prewarm_mem");
        prewarm?.Invoke(DefaultPrewarmBytes);

        _bloodAlloc = instance.GetFunction<int, int, int>("blood_alloc")
            ?? throw new InvalidOperationException("bloodkit.wasm missing export 'blood_alloc'.");
        _bloodFree = instance.GetAction<int, int>("blood_free")
            ?? throw new InvalidOperationException("bloodkit.wasm missing export 'blood_free'.");

        var create32 = instance.GetFunction<int, int, int>("bloodkit_session_create32")
            ?? throw new InvalidOperationException("bloodkit.wasm missing export 'bloodkit_session_create32'.");
        _execRaw32 = instance.GetFunction<int, int, int, int, int, int>("bloodkit_session_exec_raw32")
            ?? throw new InvalidOperationException("bloodkit.wasm missing export 'bloodkit_session_exec_raw32'.");
        _readRawOutput32 = instance.GetFunction<int, int, int, int>("bloodkit_session_read_raw_output32")
            ?? throw new InvalidOperationException("bloodkit.wasm missing export 'bloodkit_session_read_raw_output32'.");
        _snapshot32 = instance.GetFunction<int, int, int, int>("bloodkit_session_snapshot32")
            ?? throw new InvalidOperationException("bloodkit.wasm missing export 'bloodkit_session_snapshot32'.");
        _readOutput32 = instance.GetFunction<int, int, int, int>("bloodkit_session_read_output32")
            ?? throw new InvalidOperationException("bloodkit.wasm missing export 'bloodkit_session_read_output32'.");
        _reset32 = instance.GetFunction<int, int>("bloodkit_session_reset32")
            ?? throw new InvalidOperationException("bloodkit.wasm missing export 'bloodkit_session_reset32'.");
        _destroy32 = instance.GetFunction<int, int>("bloodkit_session_destroy32")
            ?? throw new InvalidOperationException("bloodkit.wasm missing export 'bloodkit_session_destroy32'.");

        var cfgBytes = SerializeSessionConfig(_initialCwd, files, env);
        var cfgAllocLen = Math.Max(1, cfgBytes.Length);
        var cfgPtr = _bloodAlloc(cfgAllocLen, 16);
        if (cfgPtr == 0)
        {
            _store.Dispose();
            throw new OutOfMemoryException("blood_alloc failed for session config.");
        }

        try
        {
            CopyToMemory(cfgPtr, cfgBytes);
            _handle32 = create32(cfgPtr, cfgBytes.Length);
        }
        finally
        {
            _bloodFree(cfgPtr, cfgAllocLen);
        }

        if (_handle32 == 0)
        {
            _store.Dispose();
            throw new InvalidOperationException("bloodkit_session_create32 failed.");
        }

        _inCap = DefaultInScratchBytes;
        _inPtr = _bloodAlloc(_inCap, 16);
        _outCap = DefaultOutScratchBytes;
        _outPtr = _bloodAlloc(_outCap, 16);
        if (_inPtr == 0 || _outPtr == 0)
        {
            if (_inPtr != 0) _bloodFree(_inPtr, _inCap);
            if (_outPtr != 0) _bloodFree(_outPtr, _outCap);
            _destroy32(_handle32);
            _handle32 = 0;
            _store.Dispose();
            throw new OutOfMemoryException("blood_alloc failed for session scratch buffers.");
        }
    }

    /// <summary>
    /// Executes a one-shot command in a fresh temporary session.
    /// </summary>
    public static ExecResult Run(string command, string? stdin = null)
    {
        using var session = new BloodKitSession();
        return session.Exec(command, stdin);
    }

    /// <summary>
    /// Executes a Bash command inside this persistent session.
    /// </summary>
    public ExecResult Exec(string command, string? stdin = null)
    {
        ThrowIfDisposed();
        ArgumentNullException.ThrowIfNull(command);

        var scriptBytes = LossyUtf8.GetBytes(command);
        var stdinBytes = string.IsNullOrEmpty(stdin) ? Array.Empty<byte>() : LossyUtf8.GetBytes(stdin);
        var totalIn = 8 + scriptBytes.Length + stdinBytes.Length;

        EnsureInCap(totalIn);

        var frame = new byte[totalIn];
        BinaryPrimitives.WriteUInt32LittleEndian(frame.AsSpan(0, 4), (uint)scriptBytes.Length);
        BinaryPrimitives.WriteUInt32LittleEndian(frame.AsSpan(4, 4), (uint)stdinBytes.Length);
        scriptBytes.CopyTo(frame, 8);
        stdinBytes.CopyTo(frame, 8 + scriptBytes.Length);
        CopyToMemory(_inPtr, frame);

        int n = _execRaw32(_handle32, _inPtr, totalIn, _outPtr, _outCap);
        if (n < 0)
        {
            EnsureOutCap(-n);
            n = _readRawOutput32(_handle32, _outPtr, _outCap);
        }

        if (n < 0)
        {
            throw new InvalidOperationException($"bloodkit_session_read_raw_output32 failed (code {n}).");
        }

        var responseBytes = ReadFromMemory(_outPtr, n);
        return DecodeRawExecResponse(responseBytes, _initialCwd);
    }

    /// <summary>
    /// Writes bytes to a file in the session's virtual filesystem, creating parent directories as needed.
    /// </summary>
    public void WriteFile(string path, byte[] data)
    {
        ThrowIfDisposed();
        if (string.IsNullOrWhiteSpace(path))
            throw new ArgumentException("File path must not be empty.", nameof(path));
        ArgumentNullException.ThrowIfNull(data);

        var quotedPath = ShellQuote(path);
        var parentDir = GetParentDirectory(path);
        var mkdirPrefix = string.IsNullOrEmpty(parentDir)
            ? string.Empty
            : $"mkdir -p {ShellQuote(parentDir)} && ";

        string? utf8Text = null;
        try
        {
            utf8Text = StrictUtf8.GetString(data);
        }
        catch (DecoderFallbackException)
        {
            // Non-UTF-8 binary payload: fall back to base64 decoding.
        }

        ExecResult res;
        if (utf8Text is not null)
        {
            res = Exec($"{mkdirPrefix}cat > {quotedPath}", utf8Text);
        }
        else
        {
            var b64 = Convert.ToBase64String(data);
            res = Exec($"{mkdirPrefix}base64 -d > {quotedPath}", b64);
        }

        if (res.ExitCode != 0)
        {
            throw new IOException($"Failed to write VFS file '{path}': {res.Stderr.Trim()}");
        }
    }

    /// <summary>
    /// Writes a UTF-8 string to a file in the session's virtual filesystem.
    /// </summary>
    public void WriteFile(string path, string utf8Content)
    {
        ArgumentNullException.ThrowIfNull(utf8Content);
        WriteFile(path, LossyUtf8.GetBytes(utf8Content));
    }

    /// <summary>
    /// Reads the raw bytes of a file from the session's virtual filesystem.
    /// </summary>
    public byte[] ReadFile(string path)
    {
        ThrowIfDisposed();
        if (string.IsNullOrWhiteSpace(path))
            throw new ArgumentException("File path must not be empty.", nameof(path));

        var snapshotJson = ReadSnapshotJson();
        using var doc = JsonDocument.Parse(snapshotJson);
        var root = doc.RootElement;
        if (root.TryGetProperty("ok", out var okProp) && !okProp.GetBoolean())
        {
            var err = root.TryGetProperty("error", out var errProp) ? errProp.GetString() : "snapshot failed";
            throw new InvalidOperationException($"bloodkit snapshot failed: {err}");
        }

        var currentCwd = root.TryGetProperty("cwd", out var cwdProp)
            ? cwdProp.GetString() ?? _initialCwd
            : _initialCwd;

        var targetCandidates = BuildPathCandidates(path, currentCwd, _initialCwd);

        if (root.TryGetProperty("files", out var filesEl) && filesEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var fileEl in filesEl.EnumerateArray())
            {
                var entryPath = fileEl.TryGetProperty("path", out var pEl) ? pEl.GetString() ?? string.Empty : string.Empty;
                var normalizedEntry = NormalizeRelative(entryPath);
                if (!targetCandidates.Contains(entryPath) && !targetCandidates.Contains(normalizedEntry))
                {
                    continue;
                }

                var content = fileEl.TryGetProperty("content", out var cEl) ? cEl.GetString() ?? string.Empty : string.Empty;
                var encoding = fileEl.TryGetProperty("encoding", out var eEl) ? eEl.GetString() ?? "utf8" : "utf8";
                return encoding switch
                {
                    "base64" => Convert.FromBase64String(content),
                    "hex" => Convert.FromHexString(content),
                    _ => LossyUtf8.GetBytes(content),
                };
            }
        }

        throw new FileNotFoundException($"File not found in bloodkit VFS: {path}", path);
    }

    /// <summary>
    /// Reads a file from the session's virtual filesystem as UTF-8 text.
    /// </summary>
    public string ReadFileText(string path) => LossyUtf8.GetString(ReadFile(path));

    /// <summary>
    /// Resets the session's VFS, working directory, variables, and shell state to its initial configuration.
    /// </summary>
    public void Reset()
    {
        ThrowIfDisposed();
        int ok = _reset32(_handle32);
        if (ok != 1)
        {
            throw new InvalidOperationException("bloodkit_session_reset32 failed.");
        }
    }

    /// <summary>
    /// Releases all Wasm session and Wasmtime resources.
    /// </summary>
    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;

        try
        {
            if (_inPtr != 0)
            {
                _bloodFree(_inPtr, _inCap);
                _inPtr = 0;
            }
            if (_outPtr != 0)
            {
                _bloodFree(_outPtr, _outCap);
                _outPtr = 0;
            }
            if (_handle32 != 0)
            {
                _destroy32(_handle32);
                _handle32 = 0;
            }
        }
        finally
        {
            _store.Dispose();
            _ownedModule?.Dispose();
            _ownedEngine?.Dispose();
        }
    }

    private string ReadSnapshotJson()
    {
        int n = _snapshot32(_handle32, _outPtr, _outCap);
        if (n < 0)
        {
            EnsureOutCap(-n);
            n = _readOutput32(_handle32, _outPtr, _outCap);
        }

        if (n < 0)
        {
            throw new InvalidOperationException($"bloodkit_session_snapshot32 failed (code {n}).");
        }

        var bytes = ReadFromMemory(_outPtr, n);
        return LossyUtf8.GetString(bytes);
    }

    private void EnsureInCap(int needed)
    {
        if (needed <= _inCap) return;
        var nextCap = Math.Max(needed, _inCap * 2);
        var nextPtr = _bloodAlloc(nextCap, 16);
        if (nextPtr == 0)
            throw new OutOfMemoryException($"blood_alloc({nextCap}) failed for input scratch.");
        _bloodFree(_inPtr, _inCap);
        _inPtr = nextPtr;
        _inCap = nextCap;
    }

    private void EnsureOutCap(int needed)
    {
        if (needed <= _outCap) return;
        var nextCap = Math.Max(needed + 1024, _outCap * 2);
        var nextPtr = _bloodAlloc(nextCap, 16);
        if (nextPtr == 0)
            throw new OutOfMemoryException($"blood_alloc({nextCap}) failed for output scratch.");
        _bloodFree(_outPtr, _outCap);
        _outPtr = nextPtr;
        _outCap = nextCap;
    }

    private void CopyToMemory(int ptr, ReadOnlySpan<byte> data)
    {
        if (data.IsEmpty) return;
        var mem = _memory.GetSpan(ptr, data.Length);
        data.CopyTo(mem);
    }

    private byte[] ReadFromMemory(int ptr, int length)
    {
        if (length == 0) return Array.Empty<byte>();
        return _memory.GetSpan(ptr, length).ToArray();
    }

    private void ThrowIfDisposed()
    {
        if (_disposed)
        {
            throw new ObjectDisposedException(nameof(BloodKitSession));
        }
    }

    private static byte[] LoadEmbeddedWasmBytes()
    {
        var assembly = typeof(BloodKitSession).Assembly;
        using var stream = assembly.GetManifestResourceStream("BloodKit.bloodkit.wasm")
            ?? throw new InvalidOperationException(
                "Embedded resource 'BloodKit.bloodkit.wasm' was not found. Build web/bloodkit.wasm before compiling BloodKit.");
        using var ms = new MemoryStream();
        stream.CopyTo(ms);
        return ms.ToArray();
    }

    private static Wasmtime.Module CompileVerifiedModule(Engine engine, byte[] wasmBytes)
    {
        var module = Wasmtime.Module.FromBytes(engine, "bloodkit.wasm", wasmBytes);
        if (module.Imports.Count != 0)
        {
            module.Dispose();
            throw new InvalidOperationException(
                $"bloodkit.wasm security invariant violated: expected 0 imports, got {module.Imports.Count}.");
        }
        return module;
    }

    private static byte[] SerializeSessionConfig(
        string cwd,
        IDictionary<string, byte[]>? files,
        IDictionary<string, string>? env)
    {
        using var ms = new MemoryStream();
        using (var writer = new Utf8JsonWriter(ms))
        {
            writer.WriteStartObject();
            writer.WriteString("cwd", cwd);

            writer.WritePropertyName("files");
            writer.WriteStartArray();
            if (files is not null)
            {
                foreach (var kv in files.OrderBy(k => k.Key, StringComparer.Ordinal))
                {
                    writer.WriteStartObject();
                    writer.WriteString("path", kv.Key);
                    writer.WriteString("content", Convert.ToBase64String(kv.Value));
                    writer.WriteString("encoding", "base64");
                    writer.WriteEndObject();
                }
            }
            writer.WriteEndArray();

            writer.WritePropertyName("env");
            writer.WriteStartArray();
            if (env is not null)
            {
                foreach (var kv in env.OrderBy(k => k.Key, StringComparer.Ordinal))
                {
                    writer.WriteStartObject();
                    writer.WriteString("key", kv.Key);
                    writer.WriteString("value", kv.Value);
                    writer.WriteEndObject();
                }
            }
            writer.WriteEndArray();

            writer.WriteEndObject();
        }
        return ms.ToArray();
    }

    private static ExecResult DecodeRawExecResponse(ReadOnlySpan<byte> buf, string fallbackCwd)
    {
        if (buf.Length < BinaryHeaderSize)
        {
            throw new InvalidDataException($"bloodkit binary response truncated ({buf.Length} < {BinaryHeaderSize} bytes).");
        }

        int exitCode = BinaryPrimitives.ReadInt32LittleEndian(buf.Slice(0, 4));
        uint flags = BinaryPrimitives.ReadUInt32LittleEndian(buf.Slice(4, 4));
        int stdoutLen = checked((int)BinaryPrimitives.ReadUInt32LittleEndian(buf.Slice(8, 4)));
        int stderrLen = checked((int)BinaryPrimitives.ReadUInt32LittleEndian(buf.Slice(12, 4)));
        int cwdLen = checked((int)BinaryPrimitives.ReadUInt32LittleEndian(buf.Slice(16, 4)));
        int changesCount = checked((int)BinaryPrimitives.ReadUInt32LittleEndian(buf.Slice(20, 4)));

        int pos = BinaryHeaderSize;
        if (pos + stdoutLen + stderrLen + cwdLen > buf.Length)
        {
            throw new InvalidDataException("bloodkit binary response body truncated.");
        }

        string stdout = stdoutLen == 0 ? string.Empty : LossyUtf8.GetString(buf.Slice(pos, stdoutLen));
        pos += stdoutLen;
        string stderr = stderrLen == 0 ? string.Empty : LossyUtf8.GetString(buf.Slice(pos, stderrLen));
        pos += stderrLen;
        string cwd = cwdLen == 0 ? fallbackCwd : LossyUtf8.GetString(buf.Slice(pos, cwdLen));
        pos += cwdLen;

        if ((flags & FlagError) != 0)
        {
            throw new InvalidOperationException(string.IsNullOrWhiteSpace(stderr)
                ? "bloodkit session exec failed."
                : stderr.Trim());
        }

        var changes = changesCount == 0 ? Array.Empty<FileChange>() : new FileChange[changesCount];
        for (int i = 0; i < changesCount; i++)
        {
            if (pos + ChangeHeaderSize > buf.Length)
            {
                throw new InvalidDataException("bloodkit binary response change header truncated.");
            }

            int pathLen = checked((int)BinaryPrimitives.ReadUInt32LittleEndian(buf.Slice(pos, 4)));
            bool deleted = buf[pos + 4] != 0;
            byte encoding = buf[pos + 5];
            int contentLen = checked((int)BinaryPrimitives.ReadUInt32LittleEndian(buf.Slice(pos + 6, 4)));
            pos += ChangeHeaderSize;

            if (pos + pathLen + contentLen > buf.Length)
            {
                throw new InvalidDataException("bloodkit binary response change payload truncated.");
            }

            string path = pathLen == 0 ? string.Empty : LossyUtf8.GetString(buf.Slice(pos, pathLen));
            pos += pathLen;

            string content = string.Empty;
            if (!deleted && contentLen > 0)
            {
                string rawContent = LossyUtf8.GetString(buf.Slice(pos, contentLen));
                content = encoding switch
                {
                    1 => $"base64:{rawContent}",
                    2 => $"hex:{rawContent}",
                    _ => rawContent,
                };
            }
            pos += contentLen;

            changes[i] = new FileChange
            {
                Path = path,
                Deleted = deleted,
                Content = content,
            };
        }

        return new ExecResult
        {
            ExitCode = exitCode,
            Stdout = stdout,
            Stderr = stderr,
            Cwd = cwd,
            StdoutTruncated = (flags & FlagStdoutTruncated) != 0,
            StderrTruncated = (flags & FlagStderrTruncated) != 0,
            Changes = changes,
        };
    }

    private static string ShellQuote(string value) => "'" + value.Replace("'", "'\\''") + "'";

    private static string GetParentDirectory(string path)
    {
        var normalized = path.Replace('\\', '/');
        var idx = normalized.LastIndexOf('/');
        if (idx <= 0) return string.Empty;
        return normalized[..idx];
    }

    private static string NormalizeRelative(string path)
    {
        var p = path.Replace('\\', '/').Trim();
        while (p.StartsWith("./", StringComparison.Ordinal))
        {
            p = p[2..];
        }
        return p.TrimStart('/');
    }

    private static HashSet<string> BuildPathCandidates(string requested, string currentCwd, string initialCwd)
    {
        var set = new HashSet<string>(StringComparer.Ordinal);
        var p = requested.Replace('\\', '/').Trim();
        set.Add(p);
        set.Add(NormalizeRelative(p));

        var trimmedInit = initialCwd.TrimEnd('/');
        if (!string.IsNullOrEmpty(trimmedInit) && p.StartsWith(trimmedInit + "/", StringComparison.Ordinal))
        {
            set.Add(p[(trimmedInit.Length + 1)..]);
        }

        var trimmedCur = currentCwd.TrimEnd('/');
        if (!p.StartsWith("/", StringComparison.Ordinal))
        {
            var rel = NormalizeRelative(p);
            if (!string.IsNullOrEmpty(trimmedCur) && trimmedCur.StartsWith(trimmedInit + "/", StringComparison.Ordinal))
            {
                var sub = trimmedCur[(trimmedInit.Length + 1)..];
                set.Add($"{sub}/{rel}");
            }
        }

        return set;
    }
}
