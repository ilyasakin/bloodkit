using System.Text;
using BloodKit;
using Xunit;

namespace BloodKit.Tests;

public class BloodKitSessionTests
{
    [Fact]
    public void EchoAndPipesWork()
    {
        using var session = new BloodKitSession();

        var echo = session.Exec("echo 'hello bloodkit dotnet'");
        Assert.Equal(0, echo.ExitCode);
        Assert.Equal("hello bloodkit dotnet\n", echo.Stdout);
        Assert.Equal(string.Empty, echo.Stderr);

        var pipe = session.Exec("printf 'beta\\nalpha\\nbeta\\ngamma\\n' | sort | uniq -c | awk '{print $2 \":\" $1}'");
        Assert.Equal(0, pipe.ExitCode);
        Assert.Equal("alpha:1\nbeta:2\ngamma:1\n", pipe.Stdout);
    }

    [Fact]
    public void AwkSedJqPipelineWorks()
    {
        using var session = new BloodKitSession();

        session.WriteFile("metrics.json", "{\"values\":[10,20,30,40]}\n");
        var res = session.Exec("jq '.values[]' metrics.json | awk '{sum+=$1} END {print sum}' | sed 's/^/total=/'");
        Assert.Equal(0, res.ExitCode);
        Assert.Equal("total=100\n", res.Stdout);
    }

    [Fact]
    public void VfsWriteReadAndSedInPlaceWork()
    {
        var initialBinary = new byte[] { 0x00, 0x01, 0x02, 0xff, 0x41, 0x42 };
        using var session = new BloodKitSession(
            files: new Dictionary<string, byte[]> { ["seed.bin"] = initialBinary },
            env: new Dictionary<string, string> { ["APP"] = "bloodkit" });

        // Initial binary file is preserved losslessly
        Assert.Equal(initialBinary, session.ReadFile("seed.bin"));

        // WriteFile creates parent directories and writes UTF-8 text
        var payload = Encoding.UTF8.GetBytes("name=old\ncity=İstanbul\n");
        session.WriteFile("nested/config.txt", payload);
        Assert.Equal(payload, session.ReadFile("nested/config.txt"));

        // Mutate via sed -i and verify ReadFile + Changes
        var mut = session.Exec("sed -i 's/old/new/' nested/config.txt && echo \"$APP\"");
        Assert.Equal(0, mut.ExitCode);
        Assert.Equal("bloodkit\n", mut.Stdout);
        Assert.Equal("name=new\ncity=İstanbul\n", session.ReadFileText("nested/config.txt"));
        Assert.Contains(mut.Changes, c => c.Path == "nested/config.txt" && !c.Deleted);

        // Missing file throws FileNotFoundException
        Assert.Throws<FileNotFoundException>(() => session.ReadFile("does/not/exist.txt"));
    }

    [Fact]
    public void PersistentStateAndResetWork()
    {
        using var session = new BloodKitSession(
            files: new Dictionary<string, byte[]> { ["orig.txt"] = Encoding.UTF8.GetBytes("keep\n") });

        var r1 = session.Exec("mkdir -p sub && cd sub && export FLAG=enabled && echo 1 > created.txt");
        Assert.Equal(0, r1.ExitCode);
        Assert.Equal("/work/sub", r1.Cwd);

        var r2 = session.Exec("pwd && echo $FLAG && cat created.txt");
        Assert.Equal("/work/sub\nenabled\n1\n", r2.Stdout);

        session.Reset();

        var r3 = session.Exec("pwd && echo \"[$FLAG]\" && cat orig.txt");
        Assert.Equal(0, r3.ExitCode);
        Assert.Equal("/work\n[]\nkeep\n", r3.Stdout);
        Assert.Throws<FileNotFoundException>(() => session.ReadFile("sub/created.txt"));
    }

    [Fact]
    public void LargeOutputGrowsScratchBufferCleanly()
    {
        using var session = new BloodKitSession();

        var res = session.Exec("seq 1 40000");
        Assert.Equal(0, res.ExitCode);
        Assert.True(res.Stdout.Length > 200_000);
        Assert.EndsWith("40000\n", res.Stdout);
    }

    [Fact]
    public void StaticRunAndDisposeGuardWork()
    {
        var oneShot = BloodKitSession.Run("echo quick");
        Assert.Equal(0, oneShot.ExitCode);
        Assert.Equal("quick\n", oneShot.Stdout);

        var session = new BloodKitSession();
        session.Dispose();
        session.Dispose(); // idempotent
        Assert.Throws<ObjectDisposedException>(() => session.Exec("echo nope"));
    }
}
