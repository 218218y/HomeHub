using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;

internal static class PortOwners
{
    private const uint InsufficientBuffer = 122;
    private const int TcpListenerWithOwner = 3;
    private const int UdpWithOwner = 1;

    [DllImport("iphlpapi.dll", ExactSpelling = true)]
    private static extern uint GetExtendedTcpTable(IntPtr table, ref int size, int sort,
        AddressFamily family, int tableClass, int reserved);

    [DllImport("iphlpapi.dll", ExactSpelling = true)]
    private static extern uint GetExtendedUdpTable(IntPtr table, ref int size, int sort,
        AddressFamily family, int tableClass, int reserved);

    private delegate uint TableReader(IntPtr table, ref int size, int sort,
        AddressFamily family, int tableClass, int reserved);

    // Each request reads the current OS tables. Block on the private stdin pipe
    // between requests and exit on EOF (including when the supervisor dies).
    internal static int Serve()
    {
        string request;
        while ((request = Console.ReadLine()) != null)
        {
            Guid id;
            if (request.Length != 38 || !request.StartsWith("ports ", StringComparison.Ordinal) ||
                !Guid.TryParseExact(request.Substring(6), "N", out id)) return 2;
            Write(id.ToString("N") + " ");
        }
        return 0;
    }

    internal static void Write(string prefix = "")
    {
        var rows = new List<object>();
        // The owner PID rows consist of DWORDs and, for IPv6, inline 16-byte addresses.
        // The row size and local port offset below follow the four IP Helper table layouts.
        Read(rows, "TCP", GetExtendedTcpTable, TcpListenerWithOwner, AddressFamily.InterNetwork, 24, 8);
        Read(rows, "TCP", GetExtendedTcpTable, TcpListenerWithOwner, AddressFamily.InterNetworkV6, 56, 20);
        Read(rows, "UDP", GetExtendedUdpTable, UdpWithOwner, AddressFamily.InterNetwork, 12, 4);
        Read(rows, "UDP", GetExtendedUdpTable, UdpWithOwner, AddressFamily.InterNetworkV6, 28, 20);
        Console.WriteLine(prefix + new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024 }.Serialize(rows));
        Console.Out.Flush();
    }

    private static void Read(List<object> rows, string protocol, TableReader read, int tableClass,
        AddressFamily family, int rowSize, int portOffset)
    {
        int size = 0;
        uint status = read(IntPtr.Zero, ref size, 0, family, tableClass, 0);
        for (var attempt = 0; status == InsufficientBuffer && attempt < 4; attempt++)
        {
            int capacity = size;
            if (capacity < sizeof(int) || capacity > 16 * 1024 * 1024)
                throw new InvalidOperationException("Invalid IP Helper table size.");
            var table = Marshal.AllocHGlobal(capacity);
            try
            {
                status = read(table, ref size, 0, family, tableClass, 0);
                if (status != 0) continue;
                int count = Marshal.ReadInt32(table);
                if (count < 0 || count > (capacity - sizeof(int)) / rowSize)
                    throw new InvalidOperationException("Invalid IP Helper row count.");
                for (int index = 0; index < count; index++)
                {
                    var row = IntPtr.Add(table, sizeof(int) + index * rowSize);
                    int port = unchecked((ushort)IPAddress.NetworkToHostOrder(Marshal.ReadInt16(row, portOffset)));
                    uint pid = unchecked((uint)Marshal.ReadInt32(row, rowSize - sizeof(int)));
                    // Managed services bind to the exact IPv4 loopback address 127.0.0.1.
                    bool loopback = family == AddressFamily.InterNetwork && Marshal.ReadInt32(row, portOffset - 4) == 0x0100007f;
                    rows.Add(new { protocol, port, pid, loopback });
                }
                return;
            }
            finally { Marshal.FreeHGlobal(table); }
        }
        throw new Win32Exception(unchecked((int)status));
    }
}
