using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

public class FastCardReader {
    [DllImport("winscard.dll")]
    private static extern int SCardEstablishContext(uint dwScope, IntPtr pvReserved1, IntPtr pvReserved2, out IntPtr phContext);

    [DllImport("winscard.dll")]
    private static extern int SCardReleaseContext(IntPtr hContext);

    [DllImport("winscard.dll", EntryPoint = "SCardListReadersW", CharSet = CharSet.Unicode)]
    private static extern int SCardListReaders(IntPtr hContext, string mszGroups, byte[] mszReaders, ref int pcchReaders);

    [DllImport("winscard.dll", EntryPoint = "SCardConnectW", CharSet = CharSet.Unicode)]
    private static extern int SCardConnect(IntPtr hContext, string szReader, uint dwShareMode, uint dwPreferredProtocols, out IntPtr phCard, out uint pdwActiveProtocol);

    [DllImport("winscard.dll")]
    private static extern int SCardDisconnect(IntPtr hCard, uint dwDisposition);

    [DllImport("winscard.dll")]
    private static extern int SCardStatusW(IntPtr hCard, byte[] mszReaderNames, ref int pcchReaderLen, out uint pdwState, out uint pdwProtocol, byte[] pbAtr, ref int pcbAtrLen);

    [DllImport("winscard.dll")]
    private static extern int SCardTransmit(IntPtr hCard, IntPtr pioSendPci, byte[] pbSendBuffer, int cbSendLength, IntPtr pioRecvPci, byte[] pbRecvBuffer, ref int pcbRecvLength);

    private static string Esc(string s) {
        if (s == null) return "";
        return s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "").Replace("\n", "");
    }

    private static byte[] ReadBinaryBytes(IntPtr hCard, IntPtr pci, int totalBytes) {
        var all = new List<byte>();
        for (int off = 0; off < totalBytes; off += 32) {
            byte len = (byte)Math.Min(32, totalBytes - off);
            byte[] cmd = new byte[] { 0x00, 0xB0, (byte)(off >> 8), (byte)(off & 0xFF), len };
            byte[] recv = new byte[258];
            int recvLen = 258;
            int tx = SCardTransmit(hCard, pci, cmd, 5, IntPtr.Zero, recv, ref recvLen);
            if (tx == 0 && recvLen >= 2 && recv[recvLen - 2] == 0x90 && recv[recvLen - 1] == 0x00) {
                for (int i = 0; i < recvLen - 2; i++) all.Add(recv[i]);
            } else {
                break;
            }
        }
        return all.ToArray();
    }

    private static string ComputeSha256(string input) {
        using (var sha = SHA256.Create()) {
            byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(input));
            var sb = new StringBuilder();
            for (int i = 0; i < 16 && i < hash.Length; i++) sb.Append(hash[i].ToString("X2"));
            return sb.ToString();
        }
    }

    private static string ExtractAscii(byte[] data, int offset, int len) {
        if (data == null || data.Length < offset + len) return "";
        var sb = new StringBuilder();
        for (int i = 0; i < len; i++) {
            byte b = data[offset + i];
            if (b >= 32 && b < 127) sb.Append((char)b);
        }
        return sb.ToString().Trim();
    }

    private static string DecodeBcdOrByteDate(byte[] data, int offset) {
        if (data == null || data.Length < offset + 3) return "";
        int y = data[offset];
        int m = data[offset + 1];
        int d = data[offset + 2];
        if (y >= 15 && y <= 50 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
            return string.Format("{0:D4}-{1:D2}-{2:D2}", 2000 + y, m, d);
        }
        return "";
    }

    public static void Main(string[] args) {
        Console.OutputEncoding = Encoding.UTF8;
        IntPtr hContext = IntPtr.Zero;
        int res = SCardEstablishContext(2, IntPtr.Zero, IntPtr.Zero, out hContext);
        if (res != 0) {
            Console.WriteLine("{\"success\":false,\"error\":\"SCardEstablishContext failed: " + res + "\"}");
            return;
        }

        int pcchReaders = 2048;
        byte[] readersBuf = new byte[pcchReaders * 2];
        int resList = SCardListReaders(hContext, null, readersBuf, ref pcchReaders);
        if (resList != 0 || pcchReaders <= 1) {
            SCardReleaseContext(hContext);
            Console.WriteLine("{\"success\":true,\"readers\":[],\"cardPresent\":false,\"message\":\"No readers detected\"}");
            return;
        }

        string readersStr = Encoding.Unicode.GetString(readersBuf, 0, Math.Max(0, (pcchReaders - 1) * 2));
        string[] rawReaders = readersStr.Split(new char[] { '\0' }, StringSplitOptions.RemoveEmptyEntries);
        var readers = new List<string>();
        foreach (var r in rawReaders) {
            if (!string.IsNullOrWhiteSpace(r)) readers.Add(r.Trim());
        }

        if (readers.Count == 0) {
            SCardReleaseContext(hContext);
            Console.WriteLine("{\"success\":true,\"readers\":[],\"cardPresent\":false,\"message\":\"No readers detected\"}");
            return;
        }

        var readersJson = new StringBuilder("[");
        for (int i = 0; i < readers.Count; i++) {
            if (i > 0) readersJson.Append(",");
            readersJson.Append("\"" + Esc(readers[i]) + "\"");
        }
        readersJson.Append("]");

        foreach (var r in readers) {
            IntPtr hCard = IntPtr.Zero;
            uint activeProtocol = 0;
            int rc = SCardConnect(hContext, r, 2, 3, out hCard, out activeProtocol);
            if (rc == 0) {
                byte[] atr = new byte[36];
                int atrLen = 36;
                uint state = 0, proto = 0;
                byte[] nameBuf = new byte[256];
                int nameLen = 128;
                int rs = SCardStatusW(hCard, nameBuf, ref nameLen, out state, out proto, atr, ref atrLen);
                string atrHex = "";
                if (rs == 0 && atrLen > 0) {
                    var atrParts = new string[atrLen];
                    for (int i = 0; i < atrLen; i++) atrParts[i] = atr[i].ToString("X2");
                    atrHex = string.Join(" ", atrParts);
                }

                IntPtr pci = Marshal.AllocHGlobal(8);
                Marshal.WriteInt32(pci, 0, (int)activeProtocol);
                Marshal.WriteInt32(pci, 4, 8);

                string uidHex = "";
                if (r.IndexOf("CL", StringComparison.OrdinalIgnoreCase) >= 0 || r.IndexOf("Contactless", StringComparison.OrdinalIgnoreCase) >= 0) {
                    byte[] apduGetUid = new byte[] { 0xFF, 0xCA, 0x00, 0x00, 0x00 };
                    byte[] recvBuf = new byte[258];
                    int recvLen = 258;
                    int txUid = SCardTransmit(hCard, pci, apduGetUid, apduGetUid.Length, IntPtr.Zero, recvBuf, ref recvLen);
                    if (txUid == 0 && recvLen >= 2 && recvBuf[recvLen - 2] == 0x90 && recvBuf[recvLen - 1] == 0x00 && recvLen > 2) {
                        var ub = new StringBuilder();
                        for (int i = 0; i < recvLen - 2; i++) ub.Append(recvBuf[i].ToString("X2"));
                        uidHex = ub.ToString();
                    }
                }

                byte[] headerBytes = ReadBinaryBytes(hCard, pci, 128);
                bool hasData = false;
                for (int i = 0; i < headerBytes.Length; i++) {
                    if (headerBytes[i] != 0x00 && headerBytes[i] != 0xFF) {
                        hasData = true;
                        break;
                    }
                }

                string headerHex = BitConverter.ToString(headerBytes).Replace("-", "");
                string staticSlice = headerHex.Length >= 160 ? headerHex.Substring(0, 160) : headerHex;
                string fingerprint = ComputeSha256(atrHex + "|" + uidHex + "|" + staticSlice);
                string chipSerial = ExtractAscii(headerBytes, 22, 14);
                string opCodeStr = ExtractAscii(headerBytes, 38, 1);
                string subAdminCode = ExtractAscii(headerBytes, 42, 4);
                string rawDate1 = DecodeBcdOrByteDate(headerBytes, 0x62);
                string rawDate2 = DecodeBcdOrByteDate(headerBytes, 0x65);

                Marshal.FreeHGlobal(pci);
                SCardDisconnect(hCard, 0);
                SCardReleaseContext(hContext);

                Console.WriteLine(
                    "{\"success\":true,\"readers\":" + readersJson + ",\"cardPresent\":true,\"card\":{" +
                    "\"cardPresent\":true,\"reader\":\"" + Esc(r) + "\",\"atr\":\"" + Esc(atrHex) + "\"," +
                    "\"uid\":\"" + Esc(uidHex) + "\",\"protocol\":" + activeProtocol + "," +
                    "\"hasData\":" + (hasData ? "true" : "false") + "," +
                    "\"chipFingerprint\":\"" + fingerprint + "\"," +
                    "\"chipSerial\":\"" + Esc(chipSerial) + "\"," +
                    "\"opCode\":\"" + Esc(opCodeStr) + "\"," +
                    "\"subAdminCode\":\"" + Esc(subAdminCode) + "\"," +
                    "\"rawDate1\":\"" + Esc(rawDate1) + "\"," +
                    "\"rawDate2\":\"" + Esc(rawDate2) + "\"" +
                    "}}"
                );
                return;
            }
        }

        SCardReleaseContext(hContext);
        Console.WriteLine("{\"success\":true,\"readers\":" + readersJson + ",\"cardPresent\":false,\"message\":\"Readers found but no card inserted\"}");
    }
}
