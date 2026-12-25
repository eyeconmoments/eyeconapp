// The better speech engine (whisper.cpp, installed by install-speech.ps1). It runs as a small server on this
// PC only, so its model stays loaded between phrases, and closes with us even if we crash.
using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading;

namespace EyeconVoice
{
    public sealed class Whisper : IDisposable
    {
        static readonly string Folder = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"EyeconVoice\whisper");

        readonly Process server;
        readonly IntPtr job;
        readonly HttpClient http = new HttpClient(new HttpClientHandler { UseProxy = false }) { Timeout = TimeSpan.FromSeconds(8) };
        readonly string address;
        readonly string prompt;

        // Null if the engine isn't installed or won't start; Windows' own recognition is used alone then.
        public static Whisper Start(string prompt)
        {
            string exe = Path.Combine(Folder, "whisper-server.exe"), model = Path.Combine(Folder, "model.bin");
            if (!File.Exists(exe) || !File.Exists(model)) { return null; }
            Whisper whisper = null;
            try
            {
                whisper = new Whisper(exe, model, prompt);
                if (whisper.WaitUntilReady()) { return whisper; }
            }
            catch (System.ComponentModel.Win32Exception) { }
            if (whisper != null) { whisper.Dispose(); }
            return null;
        }

        Whisper(string exe, string model, string prompt)
        {
            this.prompt = prompt;
            var probe = new TcpListener(IPAddress.Loopback, 0);
            probe.Start();
            int port = ((IPEndPoint)probe.LocalEndpoint).Port;
            probe.Stop();
            address = "http://127.0.0.1:" + port;
            // -ac 512 looks at 10 seconds instead of 30, which makes a phrase about three times quicker.
            server = Process.Start(new ProcessStartInfo(exe, string.Format(
                "-m \"{0}\" --host 127.0.0.1 --port {1} -nt -sns -nf -ac 512 -t {2}", model, port, Math.Min(4, Environment.ProcessorCount)))
                { UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Folder });
            job = CreateJobObject(IntPtr.Zero, null);
            var limits = new JobLimits { Flags = 0x2000 };   // end the server when our handle to the job closes
            SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(JobLimits)));
            AssignProcessToJobObject(job, server.Handle);
        }

        bool WaitUntilReady()
        {
            int port = new Uri(address).Port;
            for (int i = 0; i < 80 && !server.HasExited; i++)
            {
                try { using (new TcpClient("127.0.0.1", port)) { return true; } }
                catch (SocketException) { Thread.Sleep(250); }
            }
            return false;
        }

        // What was said, or null if the engine didn't answer.
        public string Hear(byte[] wav)
        {
            using (var form = new MultipartFormDataContent())
            {
                form.Add(new ByteArrayContent(wav), "file", "speech.wav");
                form.Add(new StringContent("text"), "response_format");
                form.Add(new StringContent("0"), "temperature");
                form.Add(new StringContent(prompt), "prompt");
                try
                {
                    var reply = http.PostAsync(address + "/inference", form).Result;
                    if (!reply.IsSuccessStatusCode) { return null; }
                    string text = reply.Content.ReadAsStringAsync().Result;
                    // Sounds that aren't speech come back as "[MUSIC]" or "(coughing)".
                    return Regex.Replace(Regex.Replace(text, @"\[[^\]]*\]|\([^)]*\)", " "), @"\s+", " ").Trim();
                }
                catch (AggregateException) { return null; }
            }
        }

        public void Dispose()
        {
            CloseHandle(job);
            http.Dispose();
        }

        [StructLayout(LayoutKind.Sequential)]
        struct JobLimits
        {
            public long ProcessTime, JobTime;
            public uint Flags;
            public UIntPtr MinWorkingSet, MaxWorkingSet;
            public uint ActiveProcesses;
            public UIntPtr Affinity;
            public uint Priority, Scheduling;
            public ulong Io1, Io2, Io3, Io4, Io5, Io6;
            public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr security, string name);
        [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JobLimits info, int size);
        [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    }
}
