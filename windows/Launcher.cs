// Framework 4.x console shim. Keep cwd, inherited handles and the original CLI arguments.
using System;
using System.Diagnostics;
using System.IO;
using System.Text.RegularExpressions;

static class Launcher
{
    static int Main()
    {
        try
        {
            var bin = AppDomain.CurrentDomain.BaseDirectory;
            var version = File.ReadAllText(Path.Combine(bin, "current.txt")).Trim();
            if (!Regex.IsMatch(version, @"^[0-9]+\.[0-9]+\.[0-9]+$"))
                throw new InvalidDataException("Invalid cmux-win installation version.");
            var dir = Path.GetFullPath(Path.Combine(bin, "..", version));
            var cli = String.Equals(Path.GetFileName(typeof(Launcher).Assembly.Location), "cmux.exe",
                                    StringComparison.OrdinalIgnoreCase);
            var desktop = String.Equals(Path.GetFileName(typeof(Launcher).Assembly.Location), "cmux-desktop.exe",
                                        StringComparison.OrdinalIgnoreCase);
            var script = Path.Combine(dir, cli ? "cli.py" : "launch.py");
            var arguments = Regex.Replace(Environment.CommandLine, @"^(?:""[^""]*""|\S+)\s*", "");
            var start = new ProcessStartInfo(Path.Combine(dir, desktop ? "pythonw.exe" : "python.exe"),
                "-B -X utf8 \"" + script + "\" " + arguments) { UseShellExecute = false };
            using (var child = Process.Start(start))
            {
                if (desktop) return 0;
                child.WaitForExit();
                return child.ExitCode;
            }
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }
}
