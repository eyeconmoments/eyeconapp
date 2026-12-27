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
        static readonly string Home = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "EyeconVoice");

        // What the last engine that failed to start had to say, for the installer to show.
        public static string Trouble = "";
        readonly System.Collections.Generic.Queue<string> said = new System.Collections.Generic.Queue<string>();

        // The much better model, which only a good graphics card can run quickly enough.
        public readonly bool OnGraphicsCard;
        readonly Process server;
        readonly IntPtr job;
        readonly HttpClient http = new HttpClient(new HttpClientHandler { UseProxy = false }) { Timeout = Timeout.InfiniteTimeSpan };
        readonly string address;
        readonly string prompt;

        // Null if the engine isn't installed or won't start.
        public static Whisper Quick(string prompt) { return Start("whisper", prompt, false); }
        public static Whisper Careful(string prompt) { return Start("whisper-gpu", prompt, true); }

        static Whisper Start(string folder, string prompt, bool graphicsCard)
        {
            folder = Path.Combine(Home, folder);
            string exe = Path.Combine(folder, "whisper-server.exe"), model = Path.Combine(folder, "model.bin");
            if (!File.Exists(exe) || !File.Exists(model)) { return null; }
            Whisper whisper = null;
            try
            {
                whisper = new Whisper(exe, model, prompt, graphicsCard);
                // The first phrase is slow while everything loads, so get that over with on a second of silence.
                if (whisper.WaitUntilReady() && whisper.Ask(Wave(new byte[32000]), "", 60) != null) { return whisper; }
            }
            catch (System.ComponentModel.Win32Exception e) { Trouble = e.Message; }
            if (whisper != null)
            {
                lock (whisper.said) { Trouble = string.Format("{0}. {1}", whisper.server.HasExited ? "It closed with 0x" + whisper.server.ExitCode.ToString("X8") : "It never answered", string.Join(" / ", whisper.said)); }
                whisper.Dispose();
            }
            return null;
        }

        Whisper(string exe, string model, string prompt, bool graphicsCard)
        {
            OnGraphicsCard = graphicsCard;
            this.prompt = prompt;
            var probe = new TcpListener(IPAddress.Loopback, 0);
            probe.Start();
            int port = ((IPEndPoint)probe.LocalEndpoint).Port;
            probe.Stop();
            address = "http://127.0.0.1:" + port;
            // -ac 512 looks at 10 seconds instead of 30, which makes a phrase about three times quicker. The big model
            // repeats itself with that, so it gets -fa, which halves its time on a graphics card instead.
            int cores = Environment.ProcessorCount / 2;
            string speed = graphicsCard ? "-fa " : "-ac 512 ";
            server = Process.Start(new ProcessStartInfo(exe, string.Format(
                "-m \"{0}\" --host 127.0.0.1 --port {1} -nt -sns -nf {2}-t {3}", model, port, speed, Math.Max(Math.Min(4, Environment.ProcessorCount), Math.Min(8, cores))))
                { UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true, RedirectStandardOutput = true, WorkingDirectory = Path.GetDirectoryName(exe) });
            // Both have to be read, or the engine stops when they fill up.
            server.OutputDataReceived += (s, e) => { };
            server.ErrorDataReceived += (s, e) => { lock (said) { said.Enqueue(e.Data ?? ""); if (said.Count > 12) { said.Dequeue(); } } };
            server.BeginOutputReadLine();
            server.BeginErrorReadLine();
            job = CreateJobObject(IntPtr.Zero, null);
            var limits = new JobLimits { Flags = 0x2000 };   // end the server when our handle to the job closes
            SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(JobLimits)));
            AssignProcessToJobObject(job, server.Handle);
        }

        bool WaitUntilReady()
        {
            int port = new Uri(address).Port;
            for (int i = 0; i < 240 && !server.HasExited; i++)
            {
                try { using (new TcpClient("127.0.0.1", port)) { return true; } }
                catch (SocketException) { Thread.Sleep(250); }
            }
            return false;
        }

        // 16 kHz, 16 bit, mono sound as a .wav.
        public static byte[] Wave(byte[] sound)
        {
            using (var stream = new MemoryStream())
            using (var writer = new BinaryWriter(stream))
            {
                writer.Write("RIFF".ToCharArray()); writer.Write(36 + sound.Length); writer.Write("WAVEfmt ".ToCharArray()); writer.Write(16);
                writer.Write((short)1); writer.Write((short)1); writer.Write(16000); writer.Write(32000); writer.Write((short)2); writer.Write((short)16);
                writer.Write("data".ToCharArray()); writer.Write(sound.Length); writer.Write(sound);
                return stream.ToArray();
            }
        }

        // What was said, or null if the engine didn't answer.
        public string Hear(byte[] wav, int seconds) { return Ask(wav, prompt, seconds); }

        string Ask(byte[] wav, string hints, int seconds)
        {
            using (var limit = new CancellationTokenSource(TimeSpan.FromSeconds(seconds)))
            using (var form = new MultipartFormDataContent())
            {
                form.Add(new ByteArrayContent(wav), "file", "speech.wav");
                form.Add(new StringContent("text"), "response_format");
                form.Add(new StringContent("0"), "temperature");
                form.Add(new StringContent(hints), "prompt");
                try
                {
                    var reply = http.PostAsync(address + "/inference", form, limit.Token).Result;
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
