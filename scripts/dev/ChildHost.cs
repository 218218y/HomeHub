using System;
using System.Diagnostics;
using System.Linq;
using System.Threading;

// This host is launched with an anonymous stdin pipe from one DEV manager.
// The Job Object owns descendants even if the child fails to handle EOF.
internal static class ChildHost
{
    private static int Main(string[] args)
    {
        if (args.Length < 1 || !System.IO.Path.IsPathRooted(args[0])) return 2;
        try
        {
            WindowsProcess.Contain();
            var info = new ProcessStartInfo(args[0], string.Join(" ", args.Skip(1).Select(WindowsProcess.Quote)))
            {
                UseShellExecute = false,
                RedirectStandardInput = true,
                CreateNoWindow = true,
            };
            using (var child = Process.Start(info))
            {
                // Not an event object: the thread below can outlive this block.
                var stopping = 0;
                var watchParent = new Thread(() =>
                {
                    try { using (var input = Console.OpenStandardInput()) input.ReadByte(); }
                    catch (System.IO.IOException) {}
                    Interlocked.Exchange(ref stopping, 1);
                }) { IsBackground = true };
                watchParent.Start();
                while (!child.WaitForExit(100))
                {
                    if (Volatile.Read(ref stopping) == 0) continue;
                    try { child.StandardInput.Close(); }
                    catch (System.IO.IOException) {}
                    return child.WaitForExit(6000) ? child.ExitCode : 124;
                }
                return child.ExitCode;
            }
        }
        catch (System.ComponentModel.Win32Exception error)
        {
            Console.Error.WriteLine("DEV child host Windows error " + error.NativeErrorCode);
            return 1;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("DEV child host " + error.GetType().Name);
            return 1;
        }
    }
}
